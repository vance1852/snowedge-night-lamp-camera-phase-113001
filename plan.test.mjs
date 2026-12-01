import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluate, flattenEvents, makeConfig, optionOverrides, circuitLoad, lampRevision,
  phaseFor, bandFor, meterFor, STATUS, covers, DimmingError,
} from './plan.mjs';
import { baseRecords } from './test-helper.mjs';

function lamps(overrides = {}) {
  return makeConfig(baseRecords(), overrides).lamps;
}

function verified({ L2phase = [2, 2] } = {}) {
  return [
    { device: 'L2', kind: 'phase', revision: 3, span: [0, 12], phase: L2phase },
    { device: 'C1', kind: 'band', revision: 3, span: [0, 8], variation: [0, 0] },
    { device: 'C2', kind: 'band', revision: 3, span: [4, 12], variation: [0, 0] },
    { device: 'M', kind: 'meter', zone: 'A', span: [0, 8], level: [4, 4], revision: 3 },
    { device: 'M', kind: 'meter', zone: 'B', span: [4, 12], level: [2, 2], revision: 3 },
  ];
}

test('照度满足但相位读回未覆盖整段：照度不顶替相位核实', () => {
  const records = baseRecords({
    events: [
      { device: 'M', kind: 'meter', zone: 'A', span: [4, 8], level: [4, 4], revision: 3 },
      { device: 'C1', kind: 'band', revision: 3, span: [0, 4], variation: [0, 2] },
    ],
  });
  const r = evaluate(records);
  const c1 = r.lessons.find(l => l.id === 'C1');
  assert.equal(c1.light.ok, true);
  assert.equal(c1.verdict, 'pending-recheck');
  const pending = c1.spans.filter(s => s.status === STATUS.PENDING_PHASE);
  assert.ok(pending.length > 0);
  assert.ok(c1.rechecks.some(x => x.kind === 'phase' && x.device === 'L2'));
});

test('ack 只算下发确认，不算相位核实', () => {
  const records = baseRecords({
    cycles: {
      L1: { period: 4, on: [0, 2], level: 4, phase: [0, 0] },
      L2: { period: 4, on: [0, 2], level: 4, phase: [2, 2] },
    },
    events: verified().map(e => (e.kind === 'phase' ? { ...e, kind: 'ack' } : e)),
  });
  const r = evaluate(records);
  for (const l of r.lessons) {
    assert.ok(l.spans.some(s => s.status === STATUS.PENDING_PHASE), l.id);
  }
});

test('整段核实后按真实曝光叠加：条纹超限判只能亮，不再列复验点', () => {
  const r = evaluate(baseRecords({ events: verified() }));
  const c2 = r.lessons.find(l => l.id === 'C2');
  assert.equal(c2.verdict, STATUS.LIGHT_ONLY);
  assert.equal(c2.rechecks.length, 0);
  assert.match(c2.spans[0].reasons.join('\n'), /按真实曝光叠加后条纹变化 4 超过允许 1/);
});

test('可行配置下逐帧可录，剩余放不下曝光窗的尾段只能亮', () => {
  const records = baseRecords({
    cycles: {
      L1: { period: 4, on: [0, 2], level: 4, phase: [0, 0] },
      L2: { period: 4, on: [0, 2], level: 4, phase: [2, 2] },
    },
    events: verified(),
  });
  const r = evaluate(records);
  const c1 = r.lessons.find(l => l.id === 'C1');
  assert.equal(c1.verdict, 'partial');
  assert.deepEqual(c1.spans.map(s => [s.start, s.end, s.status]), [
    [0, 7, STATUS.RECORD],
    [7, 8, STATUS.LIGHT_ONLY],
  ]);
});

test('相邻课程生效值不能借用：只覆盖 C2 窗口的相位读回对 C1 无效', () => {
  const events = verified().map(e =>
    e.kind === 'phase' ? { ...e, span: [4, 12] } : e);
  const r = evaluate(baseRecords({ events }));
  const c1 = r.lessons.find(l => l.id === 'C1');
  const c2 = r.lessons.find(l => l.id === 'C2');
  // C1 的 0–4 段没有任何覆盖读回；不能因 C2 已核实就把这段当作已核实。
  assert.ok(c1.spans.some(s => s.status === STATUS.PENDING_PHASE));
  assert.ok(c1.rechecks.some(x => x.kind === 'phase' && x.span[0] < 4));
  // C2 自己有覆盖读回，它的帧全部被核到（只是 2/4 曝光序列本身条纹超限）。
  assert.ok(c2.frames.every(f => f.phases.L2.exact));
  assert.ok(!c2.rechecks.some(x => x.kind === 'phase'));
});

test('band 实测修订落后时不能沿用上一轮值', () => {
  // L2 的相位读回会引出修订 3；旧 band 只标了修订 2，属于上一轮。
  const records = baseRecords({
    events: verified().map(e =>
      e.kind === 'band' ? { ...e, revision: 2 } : e),
  });
  const r = evaluate(records);
  const c2 = r.lessons.find(l => l.id === 'C2');
  const stale = c2.frames.find(f => f.bandSource === 'stale');
  assert.ok(stale, JSON.stringify(c2.frames));
  assert.ok(c2.rechecks.some(x => x.kind === 'camera'));
});

test('重新下发后当前修订无读回：旧读数全部作废', () => {
  const records = baseRecords({ events: verified() });
  const events = verified();
  const config = makeConfig(records, optionOverrides(records, 0));
  assert.equal(config.lamps.L2.phase[0], 2);
  const rev = lampRevision(events, 'L2', true);
  assert.equal(rev, 4);
  const r = evaluate(records, { events, overrides: optionOverrides(records, 0) });
  const c1 = r.lessons.find(l => l.id === 'C1');
  assert.ok(c1.spans.some(s => s.status === STATUS.PENDING_PHASE));
});

test('相机换了曝光窗：旧 band 实测不能沿用', () => {
  const r = evaluate(baseRecords({ events: verified() }), { cameras: { C1: [4] } });
  const c1 = r.lessons.find(l => l.id === 'C1');
  assert.equal(c1.cameraChanged, true);
  assert.ok(c1.spans.some(s => s.status === STATUS.PENDING_BAND));
});

test('照度计读数缺 zone 或属别的区域都不能借用', () => {
  const records = baseRecords({
    events: [
      { device: 'L2', kind: 'phase', revision: 3, span: [0, 12], phase: [2, 2] },
      { device: 'C1', kind: 'band', revision: 3, span: [0, 8], variation: [0, 0] },
      { device: 'C2', kind: 'band', revision: 3, span: [4, 12], variation: [0, 0] },
      { device: 'M', kind: 'meter', span: [0, 12], level: [4, 4], revision: 3 },
    ],
  });
  const r = evaluate(records);
  for (const l of r.lessons) {
    // 没有 zone 的照度计既不能被 A 也不能被 B 借用。
    assert.ok(l.frames.every(f => f.meterSource === 'missing'), l.id);
    // 该帧的条纹/相位已经判定不可录时不再列复验点，但读数绝不能被当作可用。
    assert.notEqual(l.verdict, STATUS.RECORD);
    assert.notEqual(l.verdict, STATUS.RECORD);
  }
});

test('电路超限的方案被标为不能独立设置', () => {
  const records = baseRecords();
  const cfg = makeConfig(records, optionOverrides(records, 1));
  assert.equal(cfg.circuit.ok, false);
  assert.equal(cfg.circuit.used, 12);
  assert.equal(cfg.circuit.load.L2, 8);
  const r = evaluate(records);
  const opt = r.options.find(o => o.label === '方案 1');
  assert.equal(opt.feasibility, 'blocked-circuit');
});

test('掉线的共享灯：旧脉冲与两边预约都标冲突，结论暂停拍摄', () => {
  const r = evaluate(baseRecords({ events: verified() }), { devices: { L2: { online: false, phase: [2, 2], span: [4, 12] } } });
  assert.deepEqual(r.devices.offline, ['L2']);
  for (const l of r.lessons) {
    assert.ok(l.spans.some(s => s.status === STATUS.OFFLINE), l.id);
  }
  assert.ok(r.conflicts.some(c => c.kind === 'stale-pulse' && c.lamp === 'L2'));
});

test('相邻预约共享同一盏灯时指出交叠段与需改的预约', () => {
  const r = evaluate(baseRecords());
  const conflict = r.conflicts.find(c => c.kind === 'shared-lamp');
  assert.ok(conflict);
  assert.deepEqual(conflict.lessons, ['C1', 'C2']);
  assert.deepEqual(conflict.span, [4, 8]);
  assert.match(conflict.change, /改 C1 或 C2/);
});

test('换区域与换曝光给出模拟建议，并声明必须重测', () => {
  const r = evaluate(baseRecords());
  const alt = r.zoneAlternatives.find(z => z.lesson === 'C2' && z.to === 'A');
  assert.ok(alt);
  assert.match(alt.note, /重新实测/);
  const exp = r.exposureAlternatives.find(e => e.lesson === 'C1');
  const good = exp.choices.filter(c => c.bandOk && c.lightOk);
  assert.ok(good.some(c => c.exposures[0] === 4));
  assert.match(good[0].note, /重测/);
});

test('wire 外层事件与普通事件混用也能归一到读回', () => {
  const rows = flattenEvents([
    { channel: 'events', session: 'L2', record: { device: 'L2', kind: 'phase', revision: 3, span: [0, 12], phase: [2, 2] } },
    { device: 'C1', kind: 'band', revision: 3, span: [0, 8], variation: [0, 0] },
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]._channel, 'events');
});

test('读回覆盖判断用半开区间语义：端点相接即覆盖', () => {
  assert.equal(covers([0, 4], 0, 4), true);
  assert.equal(covers([0, 4], 3, 5), false);
  const phases = [
    { device: 'L2', kind: 'phase', revision: 3, span: [0, 4], phase: [2, 2] },
    { device: 'L2', kind: 'phase', revision: 3, span: [4, 8], phase: [2, 2] },
  ];
  const p = phaseFor(phases, 'L2', [0, 2], 4, 6, { revision: 3 });
  assert.equal(p.exact, true);
});

test('相位读回超出声明范围时保留并集，不当作已核实', () => {
  const p = phaseFor([
    { device: 'L2', kind: 'phase', revision: 3, span: [0, 8], phase: [3, 3] },
  ], 'L2', [0, 2], 0, 4, { revision: 3 });
  assert.equal(p.exact, false);
  assert.equal(p.source, 'conflict');
  assert.deepEqual(p.phase, [0, 3]);
});

test('缺少 zone 的照度读回不参与任何区域', () => {
  const m = meterFor([{ device: 'M', kind: 'meter', span: [0, 4], level: [4, 4] }], 'A', 0, 4, { revision: 0 });
  assert.equal(m.level, null);
  assert.equal(m.source, 'missing');
});

test('band 读回按预约 id 匹配，不跨预约', () => {
  const b = bandFor([{ device: 'C1', kind: 'band', revision: 3, span: [0, 8], variation: [0, 0] }],
    { id: 'C2' }, 0, 8, { revision: 3 });
  assert.equal(b.variation, null);
});

test('资料缺字段时给出可读错误', () => {
  assert.throws(() => evaluate({}), DimmingError);
  assert.throws(() => evaluate(baseRecords({ lessons: [{ id: 'X', zone: 'Z', window: [0, 4], exposures: [1], bandMax: 1 }] }), {}), /未知区域/);
  assert.throws(() => evaluate(baseRecords(), { allowedExposures: [0] }), /曝光/);
  assert.throws(() => circuitLoad({ circuit: { limit: 10 } }, { L9: { load: 4 } }), /没有该灯组/);
});
