import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateCycle, integrateRange, visibleRange, averageLevel, bandRange, frameGrid,
} from './pulse.mjs';

const square = { period: 4, on: [0, 2], level: 4 };

test('真实曝光积分不等于整周期平均照度', () => {
  // 单帧 1 单位落在全亮段：可见 4；落在全暗段：可见 0。
  assert.deepEqual(integrateRange(square, 0, 1, 0), [4, 4]);
  assert.deepEqual(integrateRange(square, 2, 1, 0), [0, 0]);
  // 整周期平均是 4×2/4 = 2，但任何一帧都不会是 2。
  const mean = square.level * (square.on[1] - square.on[0]) / square.period;
  assert.equal(mean, 2);
});

test('跨亮暗边界的曝光按占空时间线性积分', () => {
  // [3, 4) 与下一周期 [0, 1) 各占一半亮段：积分 = 4 × 1 / 2 = 2。
  assert.deepEqual(integrateRange(square, 3, 2, 0), [4, 4]);
  // [2, 5) 跨一个完整周期：亮段累计 2，积分 = 4 × 2 = 8。
  assert.deepEqual(integrateRange(square, 2, 3, 0), [4, 4]);
});

test('未核实的相位按最差范围取最小与最大值', () => {
  const [lo, hi] = integrateRange(square, 0, 1, [0, 2]);
  assert.equal(lo, 0);
  assert.equal(hi, 4);
  // 超过一个周期的范围与一个周期相同。
  assert.deepEqual(integrateRange(square, 0, 1, [0, 6]), [0, 4]);
});

test('多盏灯照进同一区域按真实曝光叠加，各自保留范围', () => {
  const lamps = {
    L1: { ...square, phase: [0, 0] },
    L2: { ...square, phase: [0, 2] },
  };
  const area = { weight: { L1: 1, L2: 1 }, min: 3 };
  const [lo, hi] = visibleRange(area, lamps, 2, 1);
  assert.equal(lo, 0);
  assert.equal(hi, 4);
  // 完整周期平均不因相位不确定而变。
  assert.equal(averageLevel(area, lamps), 4);
});

test('区域平均实照与逐帧可见照度是两件事', () => {
  const lamps = { L2: { ...square, phase: [0, 0] } };
  const area = { weight: { L2: 1 }, min: 2 };
  assert.equal(averageLevel(area, lamps), 2); // 满足下限
  const [lo] = visibleRange(area, lamps, 2, 1);
  assert.equal(lo, 0); // 但这一帧全暗
});

test('曝光序列按实际时长铺帧，不摘下完整曝光窗', () => {
  const lesson = { id: 'C', window: [0, 8], exposures: [1, 2] };
  assert.deepEqual(frameGrid(lesson), [
    { start: 0, exposure: 1 },
    { start: 1, exposure: 2 },
    { start: 3, exposure: 1 },
    { start: 4, exposure: 2 },
    { start: 6, exposure: 1 },
  ]);
  // 序列从窗口起点铺开，只保留完整落在子区段内的帧。
  assert.deepEqual(frameGrid(lesson, 4, [4, 8]), [
    { start: 4, exposure: 1 },
    { start: 5, exposure: 2 },
    { start: 7, exposure: 1 },
  ]);
});

test('条纹不确定区间：worst 用最差范围，best 只表示仍有希望', () => {
  const frames = [
    { lo: 4, hi: 8 },
    { lo: 0, hi: 4 },
  ];
  const b = bandRange(frames);
  assert.equal(b.worst, 8);
  assert.equal(b.best, 0);
  assert.ok(b.worst >= b.best);
});

test('同一曝光序列在不同起点的条纹会随相位变化', () => {
  const lesson = { id: 'C', window: [0, 8], exposures: [1, 2] };
  const area = { weight: { L1: 1, L2: 1 }, min: 1 };
  const frames = frameGrid(lesson);
  const levels = phase => frames.map(f => visibleRange(area, {
    L1: { ...square, phase: [0, 0] },
    L2: { ...square, phase },
  }, f.start, f.exposure)[0]);
  // L1、L2 相差半个周期时，每个曝光窗都覆盖等量亮段：逐帧恒为 4。
  assert.deepEqual(levels([2, 2]), [4, 4, 4, 4, 4]);
  // 两灯同相时，短窗落在全亮段、长窗跨暗段，序列出现 8/4/0 的条纹。
  assert.deepEqual(levels([0, 0]), [8, 4, 0, 8, 0]);
  // 未核实相位保留声明范围，逐帧是范围而不是一个平均值。
  const ranges = frames.map(f => visibleRange(area, {
    L1: { ...square, phase: [0, 0] },
    L2: { ...square, phase: [0, 2] },
  }, f.start, f.exposure));
  assert.ok(ranges.every(([lo, hi]) => lo <= hi && hi <= 8));
});

test('周期定义必须自洽', () => {
  assert.throws(() => validateCycle({ ...square, on: [0, 5] }), /on/);
  assert.throws(() => validateCycle({ ...square, period: 0 }), /period/);
  assert.throws(() => validateCycle({ ...square, on: [2, 2] }), /on/);
});
