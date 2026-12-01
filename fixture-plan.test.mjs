import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { evaluate, STATUS } from './plan.mjs';

test('仓库样例：第二盏灯跨区、拍摄窗交叠、相位读回与相机所用版本不同步', async () => {
  const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
  const r = evaluate(records);

  // 区域平均实照按完整周期算，与相位无关。
  assert.equal(r.zones.A.average, 4);
  assert.equal(r.zones.B.average, 2);
  assert.equal(r.zones.A.ok, true);
  assert.equal(r.zones.B.ok, true);

  // 照度够，但还不能录：CR1 前段的相位读回只覆盖 4–8，后段没有 band 实测。
  const c1 = r.lessons.find(l => l.id === 'C1');
  const c2 = r.lessons.find(l => l.id === 'C2');
  assert.notEqual(c1.verdict, STATUS.RECORD);
  assert.notEqual(c2.verdict, STATUS.RECORD);
  assert.ok(c1.spans.some(s => s.status === STATUS.PENDING_PHASE));
  assert.ok(c2.spans.some(s => s.status === STATUS.PENDING_BAND || s.status === STATUS.PENDING_PHASE));

  // C2 的 4–6 段：band 实测 0..4，上界超过允许 1，只能亮或待复测。
  assert.ok(c2.spans.some(s => s.start === 4 && (s.status === STATUS.PENDING_BAND || s.status === STATUS.LIGHT_ONLY)));

  // 共享灯冲突：C1/C2 的窗口交叠在 4–8。
  const shared = r.conflicts.find(c => c.kind === 'shared-lamp');
  assert.deepEqual(shared.lamps, ['L2']);
  assert.deepEqual(shared.span, [4, 8]);

  // 方案 0（L2 相移 2）让 C1 条纹为零，但 C2 仍不满足；方案 1（常亮 8）电路超限。
  const opt0 = r.options.find(o => o.label === '方案 0');
  const opt1 = r.options.find(o => o.label === '方案 1');
  assert.equal(opt0.circuitOk, true);
  assert.equal(opt1.circuitOk, false);
  assert.equal(opt1.feasibility, 'blocked-circuit');
  assert.ok(opt0.lessons.find(e => e.lesson === 'C1').bandOk);
  assert.ok(!opt0.lessons.find(e => e.lesson === 'C2').bandOk);

  // 复验端点只指向真正缺的读回：L2 相位（C1 0–4）与 C2 的 band/相位。
  assert.ok(r.rechecks.some(x => x.kind === 'phase' && x.device === 'L2'));
  assert.ok(r.rechecks.some(x => x.kind === 'camera' && x.device === 'C2'));
});

test('仓库样例：ack 不参与核实，照度读回带 A 区也只能用于 A', async () => {
  const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
  const r = evaluate(records);
  const c2 = r.lessons.find(l => l.id === 'C2');
  // fixtures 里唯一的 meter 标了 zone A；B 区不能借。
  assert.ok(c2.frames.every(f => f.meterSource === 'missing'));
  const c1 = r.lessons.find(l => l.id === 'C1');
  const l2phases = c1.frames.map(f => f.phases.L2);
  assert.ok(l2phases.some(p => !p.exact), 'ack 不能让相位变成已核实');
});
