// 测试共用的小工具。

// 基准配置：两盏灯同周期，L2 跨 A/B 两区，C1 在 A、C2 在 B 且窗口交叠。
export function baseRecords(extra = {}) {
  return {
    areas: {
      A: { weight: { L1: 1, L2: 1 }, min: 3 },
      B: { weight: { L2: 1 }, min: 2 },
    },
    cycles: {
      L1: { period: 4, on: [0, 2], level: 4, phase: [0, 0] },
      L2: { period: 4, on: [0, 2], level: 4, phase: [0, 2] },
    },
    lessons: [
      { id: 'C1', zone: 'A', window: [0, 8], exposures: [1, 2], bandMax: 3 },
      { id: 'C2', zone: 'B', window: [4, 12], exposures: [2, 4], bandMax: 1 },
    ],
    circuit: { limit: 10, L1: 4 },
    options: [
      { lamp: 'L2', phase: 2, load: 4 },
      { lamp: 'L2', phase: 0, steady: true, load: 8 },
    ],
    ...extra,
  };
}

// 一轮完整的读回：L2 已核实为 phase 2，两个预约各在自己的窗口内有 band 实测，
// A/B 两区各有照度计读回。用于验证“相位变化确实被两端用到”的路径。
export function confirmedEvents() {
  return [
    { device: 'L2', kind: 'ack', phase: 2, revision: 3 },
    { device: 'L2', kind: 'phase', revision: 3, span: [0, 12], phase: [2, 2] },
    { device: 'C1', kind: 'band', revision: 3, span: [0, 8], variation: [0, 0] },
    { device: 'C2', kind: 'band', revision: 3, span: [4, 12], variation: [0, 0] },
    { device: 'M', kind: 'meter', zone: 'A', span: [0, 8], level: [4, 4], revision: 3 },
    { device: 'M', kind: 'meter', zone: 'B', span: [4, 12], level: [2, 2], revision: 3 },
  ];
}
