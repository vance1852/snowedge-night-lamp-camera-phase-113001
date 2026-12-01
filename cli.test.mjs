import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluate, STATUS } from './plan.mjs';
import { readInput } from './input.mjs';
import { readWire, flattenRows } from './wire.mjs';
import { run as runPlan } from './plan-run.mjs';
import { run as runSchedule, schedule } from './schedule.mjs';
import { baseRecords } from './test-helper.mjs';

test('CLI 无参数时读取 fixtures 并给出判断', async () => {
  const lines = [];
  const r = await runPlan([], line => lines.push(line));
  assert.equal(r.lessons.length, 2);
  assert.ok(lines.join('\n').includes('C1'));
  assert.ok(lines.join('\n').includes('共享'));
});

test('CLI --json 输出可直读的结果', async () => {
  const lines = [];
  await runPlan(['--json'], line => lines.push(line));
  const parsed = JSON.parse(lines.join('\n'));
  assert.equal(parsed.lessons.length, 2);
  assert.ok(parsed.rechecks.length > 0);
});

test('CLI 可换方案、换曝光、换区、标掉线', async () => {
  const lines = [];
  const r = await runPlan(['--option', '1', '--exposure', 'C1=4', '--zone', 'C2=A', '--offline', 'L2'], line => lines.push(line));
  assert.equal(r.circuit.ok, false);
  assert.ok(r.devices.offline.includes('L2'));
  const c1 = r.lessons.find(l => l.id === 'C1');
  assert.deepEqual(c1.exposures, [4]);
  const c2 = r.lessons.find(l => l.id === 'C2');
  assert.equal(c2.zone, 'A');
});

test('CLI 对未知参数与坏资料给出可读错误', async () => {
  await assert.rejects(runPlan(['--nope'], () => {}), /未知参数/);
  await assert.rejects(runPlan(['--option', '9'], () => {}), /没有该选项/);
});

test('排拍表把可录与暂缓分开，并列出需改的既有预约', async () => {
  const lines = [];
  await runSchedule([], line => lines.push(line));
  const text = lines.join('\n');
  assert.match(text, /可录/);
  assert.match(text, /暂缓/);
  assert.match(text, /需改的既有预约/);
});

test('schedule 结果逐段标状态，暂缓段保留限可用的照明', () => {
  const records = baseRecords();
  const r = evaluate(records);
  const s = schedule(r);
  assert.equal(s.length, 2);
  for (const item of s) {
    assert.equal(item.canRecord.includes('暂缓'), true);
    assert.ok(item.rechecks.length > 0);
  }
});

test('资料目录缺 wire.json 时 CLI 仍可运行', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dimming-nowire-'));
  try {
    await cp('fixtures', dir, { recursive: true });
    await rm(join(dir, 'wire.json'));
    const input = await readInput(dir);
    const r = evaluate(input.records);
    assert.equal(r.lessons.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('资料目录里 wire.json 的读回事件参与判断', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dimming-wire-'));
  try {
    await cp('fixtures', dir, { recursive: true });
    const wire = JSON.parse(await (await import('node:fs/promises')).readFile(join(dir, 'wire.json'), 'utf8'));
    const rows = flattenRows((await readWire(dir)));
    assert.equal(rows.length, 5);
    const records = (await readInput(dir)).records;
    const r = evaluate(records, { events: rows });
    // wire 里的 phase 读回只覆盖 4–8；C1 的 0–4 仍然缺相位。
    const c1 = r.lessons.find(l => l.id === 'C1');
    assert.ok(c1.spans.some(x => x.status === STATUS.PENDING_PHASE));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
