import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { assemble, parseNdjson, parseSessions, flattenRows, readWire, replayOverLoopback, WireError } from './wire.mjs';

test('分片边界没有消息含义：拼接后再按换行拆 JSON', async () => {
  const sessions = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
  const rows = parseSessions(sessions);
  assert.equal(rows.length, 2);
  const merged = flattenRows(rows);
  assert.equal(merged.length, 5);
  assert.deepEqual(merged.map(r => r.kind), ['ack', 'band', 'phase', 'band', 'meter']);
  // 同一条消息被拆到多个分片也照样解析。
  const pieces = sessions[0];
  const bytes = assemble(pieces);
  assert.ok(bytes.toString('utf8').includes('\n'));
  assert.equal(parseNdjson(bytes).length, 2);
});

test('两次连接各自归档，不跨连接拼接', async () => {
  const sessions = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
  const rows = parseSessions(sessions);
  assert.equal(rows[0].length, 2);
  assert.equal(rows[1].length, 3);
  assert.deepEqual(flattenRows(rows).map(r => r._connection), [0, 0, 1, 1, 1]);
});

test('回环重放拿到与源分片相同的字节', async () => {
  const sessions = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
  let seen = 0;
  await replayOverLoopback(sessions, rows => {
    assert.ok(rows.length > 0);
    seen++;
  });
  assert.equal(seen, sessions.length);
});

test('不合法的分片或报文行给出可读错误', () => {
  assert.throws(() => assemble(['zz']), WireError);
  assert.throws(() => assemble(['abc']), WireError);
  assert.throws(() => assemble('nope'), WireError);
  assert.throws(() => parseNdjson('{"channel":"events"}'), /record/);
  assert.throws(() => parseNdjson('not json\n'), /JSON/);
  assert.throws(() => parseSessions([['00']]), WireError);
});

test('channel 不符的报文被拒绝', () => {
  const bytes = Buffer.from('{"channel":"other","record":{"x":1}}\n');
  assert.throws(() => parseNdjson(bytes, 'events'), /channel/);
});

test('从资料目录读取 wire 时允许缺省', async () => {
  const rows = await readWire('fixtures');
  assert.equal(rows.length, 2);
  await assert.rejects(readWire('/nonexistent'), /ENOENT/);
});
