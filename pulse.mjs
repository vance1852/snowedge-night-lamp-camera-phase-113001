// 合成亮度波形与曝光积分。
//
// 每盏灯是周期方波：周期 period，每周期 [on[0], on[1]) 为亮段，level 为
// 亮段亮度，phase 是相对共同节拍的偏移。相机一次曝光取 [start, start+exposure)
// 内的亮度积分，而不是整周期平均照度。

const EPS = 1e-9;

export function validateCycle(cycle, name = 'cycle') {
  if (!cycle || typeof cycle !== 'object') throw new TypeError(name + ' 不是对象');
  const { period, on, level } = cycle;
  if (!(period > 0)) throw new TypeError(name + '.period 必须为正');
  if (!Array.isArray(on) || on.length !== 2) throw new TypeError(name + '.on 必须是 [a, b]');
  if (!(on[0] >= 0 && on[1] > on[0] && on[1] <= period + EPS)) {
    throw new TypeError(name + '.on 必须落在 [0, period] 内且非空');
  }
  if (!(level >= 0)) throw new TypeError(name + '.level 必须非负');
  return cycle;
}

export function dutyOf(cycle) {
  return (cycle.on[1] - cycle.on[0]) / cycle.period;
}

function ramp(t, period, onLength) {
  const k = Math.floor(t / period);
  const r = t - k * period;
  return k * onLength + Math.min(r, onLength);
}

// [start, start+exposure) 落在亮段内的累计时间。
export function onTime(start, exposure, period, onLength) {
  return ramp(start + exposure, period, onLength) - ramp(start, period, onLength);
}

function phaseRange(phase, name = 'phase') {
  const [lo, hi] = Array.isArray(phase) ? phase : [phase, phase];
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) {
    throw new TypeError(name + ' 范围无效: ' + JSON.stringify(phase));
  }
  return [lo, hi];
}

// 曝光积分关于相位分段线性，折点在曝光窗端点与亮段端点对齐处。
// 在 [lo, hi] 上取这些折点及两端，得到最小与最大值。
export function integrateRange(cycle, start, exposure, phase) {
  const [lo0, hi0] = phaseRange(phase);
  const { period, on, level } = cycle;
  const onLength = on[1] - on[0];
  // 积分对相位以 period 为周期：只需看任意完整一个周期内的折点，
  // 范围再宽也覆盖不到更多取值。
  const lo = lo0;
  const hi = Math.min(hi0, lo0 + period);
  const value = p => level * onTime(start + p, exposure, period, onLength);
  if (hi - lo <= EPS) {
    const v = value(lo);
    return [v, v];
  }
  const points = [lo, hi];
  for (const edge of [start, start + exposure]) {
    for (const lampEdge of [on[0], on[1]]) {
      // 折点：phase = lampEdge - edge + k·period。
      const base = lampEdge - edge;
      const kFrom = Math.ceil((lo - base) / period);
      const kTo = Math.floor((hi - base) / period);
      for (let k = kFrom; k <= kTo; k++) points.push(base + k * period);
    }
  }
  let min = Infinity;
  let max = -Infinity;
  for (const p of points) {
    const v = value(p);
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return [min, max];
}

// 区域一次曝光可见照度范围：Σ 权重 × 曝光积分 / 曝光时长。
// 各灯相位不确定时逐个取范围，权重必须非负，因此上下界可以直接相加。
export function visibleRange(area, lamps, start, exposure) {
  let lo = 0;
  let hi = 0;
  for (const [lamp, weight] of Object.entries(area.weight)) {
    if (!(weight >= 0)) throw new TypeError('区域 ' + lamp + ' 权重必须非负');
    const lampState = lamps[lamp];
    if (!lampState || lampState.phase == null) continue;
    const [lmin, lmax] = integrateRange(lampState, start, exposure, lampState.phase);
    lo += weight * lmin;
    hi += weight * lmax;
  }
  return [lo / exposure, hi / exposure];
}

// 完整周期的平均实照：与相位无关。
export function averageLevel(area, lamps) {
  let sum = 0;
  for (const [lamp, weight] of Object.entries(area.weight)) {
    const lampState = lamps[lamp];
    if (!lampState || lampState.phase == null) continue;
    sum += weight * lampState.level * dutyOf(lampState);
  }
  return sum;
}

// 按曝光序列铺帧；origin 是序列锚点，只保留完整落在 [span[0], span[1]) 的帧。
export function frameGrid(lesson, origin = lesson.window[0], span = lesson.window, sequence = lesson.exposures) {
  if (!Array.isArray(sequence) || sequence.length === 0) {
    throw new TypeError('预约 ' + (lesson.id ?? '?') + ' 的曝光序列为空');
  }
  for (const e of sequence) {
    if (!(e > 0)) throw new TypeError('预约 ' + (lesson.id ?? '?') + ' 曝光必须为正');
  }
  const [from, to] = span;
  const frames = [];
  let t = origin;
  let i = 0;
  let guard = 0;
  while (guard++ < 100000) {
    const exposure = sequence[i % sequence.length];
    if (t >= to - EPS) break;
    if (t >= from - EPS && t + exposure <= to + EPS) {
      frames.push({ start: t, exposure });
    }
    t += exposure;
    i++;
    if (t > to + EPS) break;
  }
  return frames;
}

export function framesRange(area, lamps, lesson, span = lesson.window, sequence = lesson.exposures) {
  return frameGrid(lesson, lesson.window[0], span, sequence).map(frame => {
    const [lo, hi] = visibleRange(area, lamps, frame.start, frame.exposure);
    return { ...frame, lo, hi };
  });
}

// 曝光序列在区段上的条纹变化不确定区间 [best, worst]。
// worst 取每帧可能最高减每帧可能最低（相位不确定的最差范围）；
// best 取每帧可能最低减最高（验证后至少能达到的乐观下界），只用来判断
// “是否还有通过的可能”，绝不用来判断已可录。
export function bandRange(frames) {
  if (frames.length === 0) return { best: 0, worst: 0, frames: 0 };
  const maxHi = Math.max(...frames.map(f => f.hi));
  const minLo = Math.min(...frames.map(f => f.lo));
  const maxLo = Math.max(...frames.map(f => f.lo));
  const minHi = Math.min(...frames.map(f => f.hi));
  return {
    best: Math.max(0, minHi - maxLo),
    worst: Math.max(0, maxHi - minLo),
    frames: frames.length,
  };
}
