// 合成调光 / 拍摄时序联调。
//
// 输入是 fixtures/records.json 那种结构的合成资料，外加现场读回事件。
// 输出一次可用性判断：哪些时段只能亮、哪些时段能录、哪个已有预约需要改、
// 哪些端点必须复验。
//
// 约定（与 README 交换约定一致）：
// - cycles.on 是每周期亮灯的半开段；phase 是相对共同节拍的偏移范围。
// - 区域 min 是完整周期的平均实照下限；周期完整时平均值与相位无关。
// - bandMax 是同一预约曝光序列的每帧平均亮度差上限；每帧按真实曝光时长积分。
// - meter、band、phase 是实测读回；ack 只记录下发确认。
// - 未核实的相位保留声明范围，按最差情况算，不把周期平均当成每帧可见。

import {
  validateCycle, integrateRange, visibleRange, averageLevel, bandRange, frameGrid,
} from './pulse.mjs';

const EPS = 1e-9;

export class DimmingError extends Error {}

export function round(n) {
  if (!Number.isFinite(n)) return n;
  const v = Math.round(n * 1e6) / 1e6;
  return Object.is(v, -0) ? 0 : v;
}

export function range(value, name = '范围') {
  const [lo, hi] = Array.isArray(value) ? value : [value, value];
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) {
    throw new DimmingError(`${name}无效: ` + JSON.stringify(value));
  }
  return [lo, hi];
}

export function sameRange(a, b) {
  const x = range(a);
  const y = range(b);
  return Math.abs(x[0] - y[0]) <= EPS && Math.abs(x[1] - y[1]) <= EPS;
}

export function hull(a, b) {
  const x = range(a);
  const y = range(b);
  return [Math.min(x[0], y[0]), Math.max(x[1], y[1])];
}

export function containsValue(x, p) {
  const [lo, hi] = range(x);
  return lo - EPS <= p && p <= hi + EPS;
}

export function covers(span, start, end) {
  return Array.isArray(span) && span[0] <= start + EPS && span[1] >= end - EPS;
}

export function overlaps(span, start, end) {
  return Array.isArray(span) && span[0] < end - EPS && span[1] > start + EPS;
}

// ---------------------------------------------------------------------------
// 资料整理

// 把 wire.json 那种 {channel, session, record} 外层拍平；也接受普通事件。
export function flattenEvents(events = []) {
  if (!Array.isArray(events)) throw new DimmingError('events 必须是数组');
  const out = [];
  for (const entry of events) {
    if (!entry || typeof entry !== 'object') throw new DimmingError('事件必须是对象');
    if (entry.record && typeof entry.record === 'object') {
      if (typeof entry.channel !== 'string') throw new DimmingError('带 record 的事件缺少 channel');
      out.push({ ...entry.record, _channel: entry.channel, _session: entry.session });
    } else {
      out.push(entry);
    }
  }
  return out;
}

// 电路约束：circuit.limit 之下所有灯（含基础负载和覆盖后的负载）总和不得超过。
// circuit 对象除 limit 外的键是各灯的基础负载；不在 circuit 里的灯基础负载为 0。
export function circuitLoad(records, overrides = {}) {
  const limit = records.circuit?.limit;
  const base = {};
  for (const [lamp, load] of Object.entries(records.circuit ?? {})) {
    if (lamp === 'limit') continue;
    base[lamp] = load;
  }
  const load = {};
  for (const lamp of Object.keys(records.cycles ?? {})) load[lamp] = base[lamp] ?? 0;
  for (const [lamp, choice] of Object.entries(overrides)) {
    if (choice?.load == null) continue;
    if (!(lamp in load)) throw new DimmingError('电路里没有该灯组: ' + lamp);
    load[lamp] = choice.load;
  }
  let used = 0;
  for (const value of Object.values(load)) used += value;
  return {
    limit: limit ?? null,
    used: round(used),
    base,
    load,
    ok: limit == null || used <= limit + EPS,
  };
}

// 灯组配置：声明周期 + 覆盖项。steady 表示整周期常亮，load 取自选项。
export function makeConfig(records, overrides = {}) {
  if (!records || typeof records !== 'object') throw new DimmingError('资料不是对象');
  const lamps = {};
  for (const [lamp, cycle] of Object.entries(records.cycles ?? {})) {
    const over = overrides[lamp] ?? {};
    const steady = over.steady === true;
    const state = {
      ...cycle,
      on: steady ? [0, cycle.period] : cycle.on,
      // 未显式覆盖的相位仍取声明范围；覆盖时才替换成选项给出的值。
      phase: over.phase != null ? range(over.phase, lamp + ' 相位') : range(cycle.phase ?? 0, lamp + ' 相位'),
      level: over.level ?? cycle.level,
      load: over.load ?? records.circuit?.[lamp] ?? 0,
      steady,
      overridden: Object.keys(over).length > 0,
    };
    validateCycle(state, lamp);
    lamps[lamp] = state;
  }
  return { lamps, circuit: circuitLoad(records, overrides) };
}

// 把 fixtures.options 里的第 n 个方案变成 overrides。
export function optionOverrides(records, index) {
  const option = records.options?.[index];
  if (!option) throw new DimmingError('没有该选项: ' + index);
  if (typeof option.lamp !== 'string') throw new DimmingError('选项缺少 lamp');
  return {
    [option.lamp]: {
      phase: option.phase ?? 0,
      steady: option.steady === true,
      load: option.load,
    },
  };
}

// ---------------------------------------------------------------------------
// 读回解析

const PHASE_KINDS = new Set(['phase', 'ack']);

function phaseEvents(events, lamp) {
  return events.filter(e => e.device === lamp && PHASE_KINDS.has(e.kind));
}

function maxRevision(events) {
  let max = 0;
  for (const e of events) {
    if (typeof e.revision === 'number' && e.revision > max) max = e.revision;
  }
  return max;
}

// 某灯组当前配置的修订号。ack/phase 都以修订号标记下发轮次；
// 本次重新下发时视为新修订，旧读回不能沿用。
export function lampRevision(events, lamp, overridden) {
  const rev = maxRevision(phaseEvents(events, lamp));
  return overridden ? rev + 1 : rev;
}

// 只取与当前修订一致的 phase 实测；ack 永远不参与核实。
// 一次下发可能在多段读回（例如换相位后分两段上报），因此逐段看覆盖，
// 而不是要求单条读回横跨整段。
function currentPhaseReadbacks(events, lamp, revision) {
  return phaseEvents(events, lamp).filter(e =>
    e.kind === 'phase' && e.phase != null && e.revision === revision);
}

function coveredByReadbacks(readbacks, start, end) {
  const spans = readbacks
    .filter(e => overlaps(e.span, start, end))
    .map(e => [Math.max(e.span[0], start), Math.min(e.span[1], end)])
    .sort((a, b) => a[0] - b[0]);
  let cursor = start;
  for (const [lo, hi] of spans) {
    if (lo > cursor + EPS) return false;
    cursor = Math.max(cursor, hi);
    if (cursor >= end - EPS) return true;
  }
  return cursor >= end - EPS;
}

function mergeReadbackPhase(readbacks) {
  let rb = null;
  for (const e of readbacks) rb = rb ? hull(rb, e.phase) : range(e.phase);
  return rb;
}

// 某灯组在一段曝光内的适用相位，以及是否精确核到。
// - 覆盖整段的读回才能收窄声明范围；
// - 只有部分覆盖时与声明范围取并集，仍视为未核实；
// - 超出声明范围的读回视为冲突；
// - 掉线时用掉线前最后一次脉冲，保留最差范围。
export function phaseFor(events, lamp, declared, start, end, ctx) {
  const decl = range(declared, lamp + ' 声明相位');
  if (ctx.offline) {
    const last = ctx.lastPhase != null ? range(ctx.lastPhase, '旧脉冲相位') : decl;
    return { phase: hull(decl, last), exact: false, source: 'offline', revision: ctx.revision };
  }
  if (ctx.revision == null) return { phase: decl, exact: false, source: 'unverified', revision: null };
  const usable = currentPhaseReadbacks(events, lamp, ctx.revision);
  const covering = usable.filter(e => overlaps(e.span, start, end));
  if (covering.length > 0 && coveredByReadbacks(usable, start, end)) {
    const rb = mergeReadbackPhase(covering);
    // 读回值必须落在声明范围内才是同一轮生效值；落在范围外说明读到了别的
    // 轮次或别的设备，取并集保留最差范围，不能拿来当作已核实。
    const inside = rb[0] >= decl[0] - EPS && rb[1] <= decl[1] + EPS;
    if (!inside) {
      return {
        phase: hull(decl, rb), exact: false, source: 'conflict',
        revision: ctx.revision, events: covering,
      };
    }
    return {
      phase: rb,
      exact: Math.abs(rb[1] - rb[0]) <= EPS,
      source: 'readback',
      revision: ctx.revision,
      events: covering,
    };
  }
  const partial = usable.filter(e => overlaps(e.span, start, end));
  if (partial.length > 0) {
    const rb = mergeReadbackPhase(partial);
    const inside = rb[0] >= decl[0] - EPS && rb[1] <= decl[1] + EPS;
    return {
      phase: inside ? rb : hull(decl, rb),
      exact: false,
      source: inside ? 'partial' : 'conflict',
      revision: ctx.revision,
      events: partial,
    };
  }
  if (ctx.requiresVerification) {
    return { phase: decl, exact: false, source: 'unverified', revision: ctx.revision };
  }
  return {
    phase: decl,
    exact: Math.abs(decl[1] - decl[0]) <= EPS,
    source: 'declared',
    revision: ctx.revision,
  };
}

// 预约的 band 实测。读回修订必须与当前灯组配置一致：
// 上一轮或相邻课程使用的实测值不能借用；相机换了曝光窗，旧实测同样作废。
export function bandFor(events, lesson, start, end, ctx) {
  if (ctx.cameraChanged) return { variation: null, source: 'camera-changed', revision: ctx.revision };
  const list = events.filter(e => e.device === lesson.id && e.kind === 'band' && covers(e.span, start, end));
  const usable = list.filter(e => e.revision == null || e.revision === ctx.revision);
  if (usable.length === 0) {
    return { variation: null, source: list.length > 0 ? 'stale' : 'missing', revision: ctx.revision, events: list };
  }
  let v = null;
  for (const e of usable) v = v ? hull(v, e.variation) : range(e.variation, 'band 读回');
  return { variation: v, source: 'readback', revision: ctx.revision, events: usable };
}

// 区域照度计实测：必须带同一 zone；不同区域或没有 zone 的读回不能借用。
export function meterFor(events, zone, start, end, ctx) {
  const list = events.filter(e => e.kind === 'meter' && e.zone === zone && covers(e.span, start, end));
  const usable = list.filter(e => e.revision == null || e.revision === ctx.revision);
  if (usable.length === 0) {
    return { level: null, source: list.length > 0 ? 'stale' : 'missing', events: list };
  }
  let v = null;
  for (const e of usable) v = v ? hull(v, e.level) : range(e.level, '照度读回');
  return { level: v, source: 'readback', events: usable };
}

// ---------------------------------------------------------------------------
// 可用性评估

export const STATUS = Object.freeze({
  RECORD: 'recordable',
  LIGHT_ONLY: 'light-only',
  PENDING_PHASE: 'pending-phase',
  PENDING_BAND: 'pending-band',
  PENDING_METER: 'pending-meter',
  OFFLINE: 'device-offline',
  BLOCKED: 'blocked',
});

const PENDING = new Set([STATUS.PENDING_PHASE, STATUS.PENDING_BAND, STATUS.PENDING_METER]);

function lessonOf(records, lesson, assignments, cameras) {
  const zone = assignments?.[lesson.id] ?? lesson.zone;
  const chosen = cameras?.[lesson.id];
  const seq = chosen ? (Array.isArray(chosen) ? chosen : chosen.exposures) : null;
  const exposures = seq ? seq.slice() : lesson.exposures.slice();
  if (!exposures.length) throw new DimmingError('预约缺少曝光序列: ' + lesson.id);
  for (const e of exposures) if (!(e > 0)) throw new DimmingError('曝光必须为正: ' + lesson.id);
  const cameraChanged = seq
    ? !(seq.length === lesson.exposures.length &&
        seq.every((x, i) => Math.abs(x - lesson.exposures[i]) <= EPS))
    : false;
  return { ...lesson, zone, exposures, cameraChanged, originalZone: lesson.zone };
}

function lessonLamps(area) {
  return Object.keys(area.weight ?? {});
}

// 完整周期的平均实照：与相位无关，只由占空比和各灯亮度决定。
function lightCheck(area, lamps) {
  const avg = round(averageLevel(area, lamps));
  const min = area.min ?? 0;
  return { average: avg, min, ok: avg >= min - EPS };
}

function frameStatus(ctx) {
  const { light, lamps, area, lesson, frame, offline, phaseResults, band, meter } = ctx;
  if (!light.ok) return { status: STATUS.BLOCKED, reason: `完整周期平均实照 ${light.average}，低于下限 ${light.min}` };
  for (const lamp of lamps) {
    const dev = offline[lamp];
    if (dev && (!dev.span || frame.start >= dev.span[0] - EPS)) {
      return {
        status: STATUS.OFFLINE,
        reason: `灯组 ${lamp} 掉线，旧脉冲仍可能在该段点亮`,
      };
    }
  }
  if (meter.level && meter.level[0] < (area.min ?? 0) - EPS) {
    return { status: STATUS.BLOCKED, reason: `照度计在 ${lesson.zone} 读回 ${round(meter.level[0])}，低于下限 ${area.min}` };
  }
  if (band.variation && band.variation[1] > lesson.bandMax + EPS) {
    return {
      status: band.source === 'readback' && band.variation[0] > lesson.bandMax + EPS
        ? STATUS.LIGHT_ONLY
        : STATUS.PENDING_BAND,
      reason: `band 实测变化 ${round(band.variation[0])}..${round(band.variation[1])}，` +
        (band.variation[0] > lesson.bandMax + EPS
          ? `即使取最小值仍超过允许 ${lesson.bandMax}`
          : `上界超过允许 ${lesson.bandMax}，需复测收窄`),
    };
  }
  const uncertain = lamps.filter(l => !phaseResults[l].exact);
  if (uncertain.length > 0) {
    return {
      status: STATUS.PENDING_PHASE,
      reason: '相位读回未覆盖该帧两端，不能沿用相邻课程或上一轮生效值: ' + uncertain.join('、'),
    };
  }
  if (band.variation == null) {
    const why = band.source === 'camera-changed'
      ? '相机曝光窗已更换，旧 band 实测不能沿用'
      : band.source === 'stale'
        ? 'band 实测修订号落后于当前灯组配置，需确认这次相位变化被相机端用到'
        : '该曝光序列缺少 band 实测';
    return { status: STATUS.PENDING_BAND, reason: why };
  }
  if (meter.level == null) {
    return {
      status: STATUS.PENDING_METER,
      reason: meter.source === 'stale' ? `${lesson.zone} 区照度计读回修订落后` : `缺少 ${lesson.zone} 区照度计读回`,
    };
  }
  return { status: STATUS.RECORD, reason: null };
}

// 连续、相位精确的帧段按真实曝光叠加后的条纹。
function applyPredictedBand(frames, statuses, reasons, lesson) {
  for (let i = 0; i < frames.length; i++) {
    if (!frames[i].exact) continue;
    let j = i;
    while (j + 1 < frames.length && frames[j + 1].exact &&
           frames[j + 1].start <= frames[j].start + frames[j].exposure + EPS) j++;
    if (j > i) {
      const b = bandRange(frames.slice(i, j + 1).map(f => ({ lo: f.lo, hi: f.hi })));
      if (b.worst > lesson.bandMax + EPS) {
        for (let k = i; k <= j; k++) {
          if (statuses[k] === STATUS.RECORD || PENDING.has(statuses[k])) {
            statuses[k] = STATUS.LIGHT_ONLY;
            reasons[k].push(`按真实曝光叠加后条纹变化 ${round(b.worst)} 超过允许 ${lesson.bandMax}`);
          }
        }
      }
    }
    i = j;
  }
}

function spansOf(lesson, frames, statuses, reasons) {
  const spans = [];
  const push = (start, end, status, why) => {
    const last = spans[spans.length - 1];
    if (last && Math.abs(last.end - start) <= EPS && last.status === status) {
      last.end = round(end);
      for (const r of why) if (!last.reasons.includes(r)) last.reasons.push(r);
      return;
    }
    spans.push({ start: round(start), end: round(end), status, reasons: why.filter(Boolean) });
  };
  let t = lesson.window[0];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (f.start > t + EPS) push(t, f.start, STATUS.LIGHT_ONLY, ['该段放不下完整曝光窗，只能亮']);
    push(f.start, f.start + f.exposure, statuses[i], reasons[i]);
    t = f.start + f.exposure;
  }
  if (lesson.window[1] > t + EPS) {
    push(t, lesson.window[1], STATUS.LIGHT_ONLY, ['该段放不下完整曝光窗，只能亮']);
  }
  return spans;
}

function verdictOf(spans) {
  if (spans.every(s => s.status === STATUS.RECORD)) return STATUS.RECORD;
  if (spans.some(s => s.status === STATUS.RECORD)) return 'partial';
  if (spans.some(s => PENDING.has(s.status))) return 'pending-recheck';
  if (spans.some(s => s.status === STATUS.BLOCKED)) return STATUS.BLOCKED;
  if (spans.some(s => s.status === STATUS.OFFLINE)) return STATUS.OFFLINE;
  return STATUS.LIGHT_ONLY;
}

function mergeRechecks(list) {
  const out = [];
  for (const r of list) {
    const last = out[out.length - 1];
    if (last && last.kind === r.kind && last.device === r.device &&
        last.lesson === r.lesson && r.span[0] <= last.span[1] + EPS) {
      last.span[1] = Math.max(last.span[1], r.span[1]);
      for (const x of r.reasons) if (!last.reasons.includes(x)) last.reasons.push(x);
    } else {
      out.push({ ...r, span: [round(r.span[0]), round(r.span[1])] });
    }
  }
  return out;
}

function recheckFor(status, frame, lesson, lamps, phaseResults, band, meter) {
  const span = [round(frame.start), round(frame.start + frame.exposure)];
  if (status === STATUS.PENDING_PHASE) {
    return lamps.filter(l => !phaseResults[l].exact).map(l => ({
      kind: 'phase', device: l, lesson: lesson.id, span,
      reasons: [`相位读回未覆盖 [${round(span[0])}, ${round(span[1])}]，需在灯端读回该轮生效值`],
    }));
  }
  if (status === STATUS.PENDING_BAND) {
    return [{
      kind: 'camera', device: lesson.id, lesson: lesson.id, span,
      reasons: [band.source === 'stale'
        ? '相机 band 实测与当前灯组修订不同步，需确认这次相位变化被相机端用到'
        : '需在该曝光序列上重测 band'],
    }];
  }
  if (status === STATUS.PENDING_METER) {
    return [{
      kind: 'meter', device: 'M@' + lesson.zone, lesson: lesson.id, span,
      reasons: [`需在该区段补测 ${lesson.zone} 区实照`],
    }];
  }
  return [];
}

export function evaluate(records, options = {}) {
  if (!records || typeof records !== 'object' || !records.cycles) {
    throw new DimmingError('资料缺少 cycles');
  }
  const events = flattenEvents(options.events ?? records.events ?? []);
  const overrides = options.overrides ?? {};
  const assignments = options.assignments ?? {};
  const cameras = options.cameras ?? {};
  const config = makeConfig(records, overrides);
  const devices = { ...(records.devices ?? {}), ...(options.devices ?? {}) };
  const areas = records.areas ?? {};
  const lessons = (records.lessons ?? []).map(l => lessonOf(records, l, assignments, cameras));

  const lampCtx = {};
  for (const [lamp, state] of Object.entries(config.lamps)) {
    const dev = devices[lamp] ?? {};
    const revision = lampRevision(events, lamp, state.overridden);
    const hasReadbacks = phaseEvents(events, lamp).length > 0;
    lampCtx[lamp] = {
      revision,
      offline: dev.online === false,
      lastPhase: dev.phase ?? null,
      requiresVerification: state.overridden || hasReadbacks,
    };
  }

  // 相邻区域共享回路：同一电路上的灯只能一起改，不能为了某个区域单改一盏。
  const zones = {};
  for (const [name, area] of Object.entries(areas)) {
    zones[name] = {
      ...lightCheck(area, config.lamps),
      sharedCircuit: Object.keys(area.weight ?? {}).filter(lamp => lamp in (records.circuit ?? {})),
    };
  }

  const reportLessons = [];
  const globalRechecks = [];

  for (const lesson of lessons) {
    const area = areas[lesson.zone];
    if (!area) throw new DimmingError('预约指向未知区域: ' + lesson.zone);
    const lamps = lessonLamps(area);
    const light = lightCheck(area, config.lamps);
    // 只采用本区灯组自己的读回：相邻课程或上一轮的值不能借来用。
    const zoneEvents = events;
    const offline = {};
    for (const lamp of lamps) if (lampCtx[lamp]?.offline) offline[lamp] = devices[lamp] ?? {};
    const grid = frameGrid(lesson, lesson.window[0], lesson.window, lesson.exposures);
    const frames = [];
    const statuses = [];
    const reasons = [];

    for (const frame of grid) {
      const phaseResults = {};
      for (const lamp of lamps) {
        phaseResults[lamp] = phaseFor(
          zoneEvents, lamp, config.lamps[lamp].phase, frame.start, frame.start + frame.exposure, lampCtx[lamp],
        );
      }
      // 条纹与照度只认与本区灯组当前修订一致的读回。
      const revision = Math.max(0, ...lamps.map(l => lampCtx[l]?.revision ?? 0));
      const band = bandFor(zoneEvents, lesson, frame.start, frame.start + frame.exposure, {
        revision, cameraChanged: lesson.cameraChanged,
      });
      const meter = meterFor(zoneEvents, lesson.zone, frame.start, frame.start + frame.exposure, { revision });
      // 多组灯照进同一区域：各自按真实曝光时长积分后再叠加，逐帧保留范围。
      const [lo, hi] = visibleRange(area, config.lamps, frame.start, frame.exposure);
      const exact = lamps.every(l => phaseResults[l].exact);
      const entry = { ...frame, lo, hi, exact, phaseResults, band, meter };
      const judged = frameStatus({ light, lamps, area, lesson, frame: entry, offline, phaseResults, band, meter });
      frames.push(entry);
      statuses.push(judged.status);
      reasons.push([judged.reason].filter(Boolean));
    }

    applyPredictedBand(frames, statuses, reasons, lesson);

    const rescans = [];
    for (let i = 0; i < frames.length; i++) {
      // 被预测条纹覆盖的帧已不再是“待实测”，不重复列出复验点；
      // 但 band 实测本身过期/缺失时仍要指出该复测的相机端点。
      const expired = frames[i].band.variation == null && (frames[i].band.source === 'stale' || frames[i].band.source === 'camera-changed');
      if (statuses[i] === STATUS.LIGHT_ONLY && !expired) continue;
      if (statuses[i] === STATUS.LIGHT_ONLY && expired) {
        rescans.push(...recheckFor(STATUS.PENDING_BAND, frames[i], lesson, lamps, frames[i].phaseResults, frames[i].band, frames[i].meter));
        continue;
      }
      rescans.push(...recheckFor(statuses[i], frames[i], lesson, lamps, frames[i].phaseResults, frames[i].band, frames[i].meter));
    }
    const rechecks = mergeRechecks(rescans);
    globalRechecks.push(...rechecks);

    const diagnostic = bandRange(frames.map(f => ({ lo: f.lo, hi: f.hi })));
    const spans = spansOf(lesson, frames, statuses, reasons);

    reportLessons.push({
      id: lesson.id,
      zone: lesson.zone,
      window: lesson.window,
      exposures: lesson.exposures,
      cameraChanged: lesson.cameraChanged,
      min: area.min ?? 0,
      bandMax: lesson.bandMax,
      light,
      band: { best: round(diagnostic.best), worst: round(diagnostic.worst) },
      frames: frames.map(f => ({
        start: round(f.start),
        exposure: f.exposure,
        visible: [round(f.lo), round(f.hi)],
        phases: Object.fromEntries(lamps.map(l => [l, {
          phase: f.phaseResults[l].phase.map(round),
          exact: f.phaseResults[l].exact,
          source: f.phaseResults[l].source,
        }])),
        band: f.band.variation ? f.band.variation.map(round) : null,
        bandSource: f.band.source,
        meter: f.meter.level ? f.meter.level.map(round) : null,
        meterSource: f.meter.source,
      })),
      spans,
      verdict: verdictOf(spans),
      rechecks,
    });
  }

  // 相邻预约共享灯具：同一时段的相位不能为了自己改而损害隔壁。
  const conflicts = [];
  for (let i = 0; i < reportLessons.length; i++) {
    for (let j = i + 1; j < reportLessons.length; j++) {
      const a = reportLessons[i];
      const b = reportLessons[j];
      if (a.window[1] <= b.window[0] + EPS || b.window[1] <= a.window[0] + EPS) continue;
      const shared = Object.keys(areas[a.zone].weight).filter(l => l in areas[b.zone].weight);
      if (shared.length === 0) continue;
      const circuitLamps = shared.filter(lamp => lamp in (records.circuit ?? {}));
      conflicts.push({
        kind: 'shared-lamp',
        lamps: shared,
        circuitLamps,
        lessons: [a.id, b.id],
        span: [round(Math.max(a.window[0], b.window[0])), round(Math.min(a.window[1], b.window[1]))],
        note: circuitLamps.length
          ? `相邻区域共享 ${shared.join('、')}，其中 ${circuitLamps.join('、')} 同属一个电路，交叠时段不能独立设置`
          : `相邻区域共享 ${shared.join('、')}，交叠时段只能有一个相位/亮度设置`,
        change: `改 ${a.id} 或 ${b.id} 的窗口/曝光窗，或换区域`,
        resolution: '不能只改共享灯相位而假定隔壁已预约课程不受影响',
      });
    }
  }

  // 掉线灯组的旧脉冲与后续预约冲突。
  for (const [lamp, dev] of Object.entries(devices)) {
    if (dev.online !== false) continue;
    for (const lr of reportLessons) {
      if (!areas[lr.zone]?.weight?.[lamp]) continue;
      const from = dev.span?.[0] ?? lr.window[0];
      if (lr.window[1] <= from + EPS) continue;
      conflicts.push({
        kind: 'stale-pulse',
        lamp,
        lesson: lr.id,
        span: [round(Math.max(lr.window[0], from)), round(lr.window[1])],
        lastPhase: dev.phase != null ? range(dev.phase).map(round) : null,
        note: `灯组 ${lamp} 掉线，掉线前脉冲仍可能继续点亮，且不能用掉线后的读回`,
        change: `让 ${lr.id} 避开 ${lamp} 掉线后的时段`,
        resolution: '先让设备复线并读回，或安排在不与当前预约交叠的时段拍摄',
      });
    }
  }

  // 灯组配置方案：电路是否允许、各预约照度与条纹是否可达。
  const optionReport = [];
  const candidates = [{ label: '当前', option: null, overrides: {} }];
  (records.options ?? []).forEach((option, index) => {
    candidates.push({ label: '方案 ' + index, option, overrides: optionOverrides(records, index) });
  });
  for (const cand of candidates) {
    const cfg = makeConfig(records, cand.overrides);
    const entries = [];
    for (const lesson of lessons) {
      const area = areas[lesson.zone];
      if (!area) continue;
      const light = lightCheck(area, cfg.lamps);
      const grid = frameGrid(lesson, lesson.window[0], lesson.window, lesson.exposures);
      const b = bandRange(grid.map(f => {
        const v = visibleRange(area, cfg.lamps, f.start, f.exposure);
        // 方案里相位是确定设定值，按真实曝光积分叠加；未核实的只作诊断。
        return { lo: v[0], hi: v[1] };
      }));
      const bandOk = b.worst <= lesson.bandMax + EPS;
      entries.push({
        lesson: lesson.id,
        light,
        band: round(b.worst),
        bandOk,
        ready: light.ok && bandOk,
      });
    }
    optionReport.push({
      label: cand.label,
      option: cand.option,
      circuit: cfg.circuit,
      circuitOk: cfg.circuit.ok,
      feasibility: !cfg.circuit.ok
        ? 'blocked-circuit'
        : entries.every(e => e.ready) ? 'pending-recheck' : STATUS.LIGHT_ONLY,
      lessons: entries,
      note: !cfg.circuit.ok
        ? `同电路总负载 ${cfg.circuit.used} 超过上限 ${cfg.circuit.limit}，这些灯不能独立设置`
        : '可达只在模拟层面成立；仍需在该轮修订上重测 band 与实照',
    });
  }

  // 可改的曝光窗：在允许列表里找不用改灯组就能满足条纹的整周期/整数曝光。
  const allowed = options.allowedExposures ?? records.camera?.exposures ??
    Array.from(new Set(lessons.flatMap(l => l.exposures))).sort((x, y) => x - y);
  for (const e of allowed) {
    if (!(e > 0)) throw new DimmingError('允许的曝光窗必须为正: ' + JSON.stringify(e));
  }
  const exposureAlternatives = [];
  for (const lesson of lessons) {
    const area = areas[lesson.zone];
    if (!area) continue;
    const choices = [];
    for (const e of allowed) {
      if (!(e > 0)) continue;
      const grid = frameGrid({ ...lesson, exposures: [e] }, lesson.window[0], lesson.window, [e]);
      const b = bandRange(grid.map(f => {
        const v = visibleRange(area, config.lamps, f.start, f.exposure);
        return { lo: v[0], hi: v[1] };
      }));
      const light = lightCheck(area, config.lamps);
      const bandOk = b.worst <= lesson.bandMax + EPS;
      choices.push({
        exposures: [e],
        band: round(b.worst),
        bandOk,
        lightOk: light.ok,
        note: light.ok && bandOk
          ? '改用该曝光后仍需重测新序列的 band'
          : bandOk ? '照度不足' : '条纹仍超限',
      });
    }
    exposureAlternatives.push({ lesson: lesson.id, current: lesson.exposures, choices });
  }

  // 换区域继续排拍：给出目标区域的照度与条纹估算。
  const zoneAlternatives = [];
  for (const lesson of lessons) {
    for (const zone of Object.keys(areas)) {
      if (zone === lesson.zone) continue;
      const area = areas[zone];
      const grid = frameGrid(lesson, lesson.window[0], lesson.window, lesson.exposures);
      const b = bandRange(grid.map(f => {
        const v = visibleRange(area, config.lamps, f.start, f.exposure);
        return { lo: v[0], hi: v[1] };
      }));
      const light = lightCheck(area, config.lamps);
      zoneAlternatives.push({
        lesson: lesson.id,
        from: lesson.zone,
        to: zone,
        light,
        band: round(b.worst),
        bandOk: b.worst <= lesson.bandMax + EPS,
        ready: light.ok && b.worst <= lesson.bandMax + EPS,
        note: '换区后原区域的 band 与照度读回不能沿用，需在目标区域重新实测',
      });
    }
  }

  return {
    circuit: config.circuit,
    devices: {
      offline: Object.entries(devices).filter(([, d]) => d.online === false).map(([l]) => l),
    },
    zones,
    lessons: reportLessons,
    conflicts,
    options: optionReport,
    exposureAlternatives,
    zoneAlternatives,
    rechecks: mergeRechecks(globalRechecks),
  };
}
