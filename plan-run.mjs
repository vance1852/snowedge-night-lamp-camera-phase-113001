#!/usr/bin/env node
// 一次可用判断：读资料 → 汇总现场读回 → 输出“哪段只能亮、哪段能录、
// 哪个已有预约要改、哪些端点要复验”。
//
// 用法：
//   node plan-run.mjs [资料目录] [--option N] [--exposure C1=4,2] [--zone C1=B]
//                 [--offline L2] [--json]
//
// 资料目录默认 fixtures，需含 manifest.json、program.txt、records.json；
// 若同时含 wire.json，会把里面的读回事件一并采用（不回连任何地址）。

import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readInput } from './input.mjs';
import { readWire, flattenRows } from './wire.mjs';
import { evaluate, optionOverrides, DimmingError, STATUS } from './plan.mjs';

const LABELS = {
  [STATUS.RECORD]: '可录',
  [STATUS.LIGHT_ONLY]: '只能亮',
  [STATUS.PENDING_PHASE]: '等相位复验',
  [STATUS.PENDING_BAND]: '等 band 复测',
  [STATUS.PENDING_METER]: '等照度补测',
  [STATUS.OFFLINE]: '掉线，暂停拍摄',
  [STATUS.BLOCKED]: '不可用',
};

function parseArgs(argv) {
  const args = { folder: 'fixtures', option: null, exposures: {}, zones: {}, offline: [], json: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--option') args.option = Number(argv[++i]);
    else if (a === '--exposure') {
      const pair = argv[++i] ?? '';
      const [id, list] = pair.split('=');
      if (!id || !list) throw new DimmingError('--exposure 需要 预约=曝光序列');
      args.exposures[id] = list.split(',').filter(Boolean).map(Number);
    } else if (a === '--zone') {
      const pair = argv[++i] ?? '';
      const [id, zone] = pair.split('=');
      if (!id || !zone) throw new DimmingError('--zone 需要 预约=区域');
      args.zones[id] = zone;
    } else if (a === '--offline') args.offline.push(argv[++i]);
    else if (a.startsWith('--')) throw new DimmingError('未知参数: ' + a);
    else rest.push(a);
  }
  if (rest.length > 0) args.folder = rest[0];
  return args;
}

function spanLine(span) {
  if (Array.isArray(span)) return `${span[0]}–${span[1]}`;
  return `${span.start}–${span.end}`;
}

function spanReasons(reasons) {
  if (reasons.length <= 1) return reasons.join('；');
  const [lead, ...detail] = reasons;
  return lead.includes('相位读回未覆盖')
    ? '相位读回未覆盖整段，需在灯端读回该轮生效值'
    : [lead, ...detail.map((d, i) => (i === 0 ? d.replace(/[。；]$/, '') : d))].join('；');
}

const VERDICT_LABELS = {
  'pending-recheck': '缺读回，暂缓拍摄',
  partial: '部分可录',
  'pending-phase': '等相位复验',
  'pending-band': '等 band 复测',
  'pending-meter': '等照度补测',
  'blocked-circuit': '电路不允许',
  'light-only': '只能亮',
  recordable: '可录',
  blocked: '不可用',
  'device-offline': '掉线，暂停拍摄',
};

function verdictLabel(v) {
  return VERDICT_LABELS[v] ?? v;
}

function render(result, meta) {
  const lines = [];
  lines.push('合成调光 / 拍摄联调判断');
  const circuit = result.circuit;
  lines.push(`电路：已用 ${circuit.used} / 上限 ${circuit.ok ? circuit.limit : circuit.limit + '（超限）'}`);
  for (const [zone, z] of Object.entries(result.zones)) {
    lines.push(`区域 ${zone}：完整周期平均实照 ${z.average}，下限 ${z.min}，${z.ok ? '满足' : '不足'}`);
  }
  if (result.devices.offline.length) lines.push(`掉线灯组：${result.devices.offline.join('、')}`);

  for (const lesson of result.lessons) {
    lines.push('');
    lines.push(`${lesson.id}（${lesson.zone} 区，窗口 ${lesson.window[0]}–${lesson.window[1]}，曝光 ${lesson.exposures.join('/')}）`);
    lines.push(`  结论：${verdictLabel(lesson.verdict)}；条纹范围 ${lesson.band.best}..${lesson.band.worst}，允许 ${lesson.bandMax}`);
    for (const span of lesson.spans) {
      const why = span.reasons.length ? '（' + spanReasons(span.reasons) + '）' : '';
      lines.push(`  ${spanLine(span)} ${LABELS[span.status] ?? span.status}${why}`);
    }
    if (lesson.rechecks.length) {
      lines.push('  复验：');
      for (const r of lesson.rechecks) {
        lines.push(`    ${r.kind} ${r.device} ${spanLine(r.span)}：${spanReasons(r.reasons)}`);
      }
    }
  }

  if (result.conflicts.length) {
    lines.push('');
    lines.push('冲突：');
    for (const c of result.conflicts) {
      lines.push(`  ${c.kind === 'shared-lamp'
        ? `相邻预约 ${c.lessons.join(' / ')} 共享 ${c.lamps.join('、')}，交叠 ${spanLine(c.span)}`
        : `灯组 ${c.lamp} 掉线后的旧脉冲与 ${c.lesson} 在 ${spanLine(c.span)} 可能冲突`}`);
      lines.push(`    ${c.note}；${c.change}`);
    }
  }

  if (result.options.length > 1) {
    lines.push('');
    lines.push('灯组配置方案：');
    for (const o of result.options) {
      const okLessons = o.lessons.filter(e => e.ready).map(e => e.lesson);
      lines.push(`  ${o.label}：电路 ${o.circuit.used}/${o.circuit.limit} ${o.circuitOk ? '允许' : '超限'}，` +
        (o.circuitOk
          ? (okLessons.length === o.lessons.length ? '条带与照度均可满足' : '仅满足 ' + (okLessons.length ? okLessons.join('、') : '无'))
          : '同电路的灯不能独立设置，方案作废'));
    }
  }

  lines.push('');
  lines.push('换曝光 / 换区（模拟层，均需在新序列上重测）：');
  for (const alt of result.exposureAlternatives) {
    const good = alt.choices.filter(c => c.bandOk && c.lightOk).map(c => c.exposures.join('/'));
    lines.push(`  ${alt.lesson}：可试曝光 ${good.length ? good.join('、') : '无（允许列表内都不满足）'}`);
  }
  for (const alt of result.zoneAlternatives) {
    if (alt.ready) lines.push(`  换区 ${alt.lesson}：${alt.from}→${alt.to} 模拟可行，需目标区重测`);
    else lines.push(`  换区 ${alt.lesson}：${alt.from}→${alt.to} 仍不满足（条纹 ${alt.band}，允许 ${result.lessons.find(l => l.id === alt.lesson).bandMax}）`);
  }
  return lines.join('\n');
}

export async function run(argv = process.argv.slice(2), log = console.log) {
  const args = parseArgs(argv);
  const input = await readInput(args.folder);
  let wire = [];
  try {
    wire = await readWire(args.folder);
  } catch (error) {
    if (error.code !== 'ENOENT') throw new DimmingError('wire.json 读取失败: ' + error.message);
  }
  const wireEvents = flattenRows(wire);
  const overrides = args.option != null ? optionOverrides(input.records, args.option) : {};
  const devices = {};
  for (const lamp of args.offline) {
    const dev = input.records.devices?.[lamp] ?? {};
    devices[lamp] = { ...dev, online: false };
  }
  const result = evaluate(input.records, {
    events: [...flattenRows(wire), ...(input.records.events ?? [])],
    overrides,
    cameras: args.exposures,
    assignments: args.zones,
    devices,
  });
  result.wire = { connections: wire.length, events: wireEvents.length };
  if (args.json) {
    log(JSON.stringify(result, null, 2));
  } else {
    log(render(result, { wire: result.wire }));
  }
  return result;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  run().catch(error => {
    console.error('判断失败：' + error.message);
    process.exitCode = 1;
  });
}
