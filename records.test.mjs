import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("第二盏灯跨区，拍摄窗交叠，相位读回与相机所用版本不同步。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.ok(Object.hasOwn(records.areas.A.weight,"L2") && Object.hasOwn(records.areas.B.weight,"L2"));
  assert.notEqual(records.events[0].revision,records.events[1].revision);
});
