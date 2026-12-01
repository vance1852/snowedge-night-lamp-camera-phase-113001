// 模拟旧相机快门：按每条预约的窗口与允许的曝光，给出一条可行的安排。
//
// 说明：问题要求“若用旧快门没法保证可录，需留出现行照明仍可用、拍摄须暂缓
// 的部分”。这里不替相机保证画面，只把“能录”收窄成“在该曝光序列上两端读回
// 都齐、条纹上界不超限”，其余时段明确列为能亮但须暂缓。
//
// 用法: node schedule.mjs [资料目录] [--json]

import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readInput } from './input.mjs';
import { readWire, flattenRows } from './wire.mjs';
import { evaluate, STATUS, DimmingError } from './plan.mjs';

const HOLD = {
  [STATUS.PENDING_PHASE]: '暂缓（相位未核）',
  [STATUS.PENDING_BAND]: '暂缓（条纹未复测）',
  [STATUS.PENDING_METER]: '暂缓（照度未补测）',
  [STATUS.OFFLINE]: '暂缓（设备掉线）',
  [STATUS.BLOCKED]: '不可拍',
  [STATUS.LIGHT_ONLY]: '只能亮',
  [STATUS.RECORD]: '可录',
};

export function schedule(result) {
  return result.lessons.map(lesson => {
    const segments = lesson.spans.map(span => ({
      start: span.start,
      end: span.end,
      state: HOLD[span.status] ?? span.status,
      recordable: span.status === STATUS.RECORD,
      reasons: span.reasons,
    }));
    const recordable = segments.filter(s => s.recordable);
    const windows = recordable.length
      ? recordable.map(s => `${s.start}–${s.end}`).join('、')
      : '无（保留照明，拍摄暂缓）';
    const holds = segments.filter(s => !s.recordable && s.state.startsWith('暂缓'));
    return {
      lesson: lesson.id,
      zone: lesson.zone,
      canRecord: windows,
      hold: holds.map(h => ({ span: `${h.start}–${h.end}`, why: h.reasons.join('；') })),
      rechecks: lesson.rechecks.map(r => ({
        endpoint: `${r.kind} ${r.device}`,
        span: `${r.span[0]}–${r.span[1]}`,
        why: r.reasons[r.reasons.length - 1],
      })),
    };
  });
}

function render(result) {
  const lines = ['排拍：可录 / 只能亮 / 暂缓'];
  for (const item of schedule(result)) {
    lines.push('');
    lines.push(`${item.lesson}（${item.zone} 区）可录：${item.canRecord}`);
    for (const h of item.hold) lines.push(`  暂缓 ${h.span}：${h.why}`);
    for (const r of item.rechecks) lines.push(`  复验 ${r.endpoint} ${r.span}：${r.why}`);
  }
  if (result.conflicts.length) {
    lines.push('');
    lines.push('需改的既有预约：');
    for (const c of result.conflicts) {
      lines.push(`  ${c.kind === 'shared-lamp'
        ? `${c.lessons.join('/')} 交叠 ${c.span[0]}–${c.span[1]}，${c.change}`
        : `${c.lesson} 在 ${c.span[0]}–${c.span[1]} 受 ${c.lamp} 旧脉冲影响，${c.change}`}`);
    }
  }
  return lines.join('\n');
}

export async function run(argv = process.argv.slice(2), log = console.log) {
  const json = argv.includes('--json');
  const folder = argv.find(a => !a.startsWith('--')) ?? 'fixtures';
  const input = await readInput(folder);
  let wireRows = [];
  try {
    wireRows = await readWire(folder);
  } catch (error) {
    if (error.code !== 'ENOENT') throw new DimmingError('wire.json 读取失败: ' + error.message);
    wireRows = [];
  }
  const result = evaluate(input.records, {
    events: [...flattenRows(wireRows), ...(input.records.events ?? [])],
  });
  if (json) log(JSON.stringify(schedule(result), null, 2));
  else log(render(result));
  return result;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  run().catch(error => {
    console.error('排拍失败：' + error.message);
    process.exitCode = 1;
  });
}
