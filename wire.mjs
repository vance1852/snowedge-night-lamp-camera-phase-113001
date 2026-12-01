// 读取 fixtures/wire.json 那样的合成报文流，并按 channel 归档读回事件。
//
// wire.json 是两次 TCP 连接的分片，十六进制拼接后是 UTF-8 的换行分隔 JSON。
// 分片边界没有消息含义：可能在一条 JSON 中间，也可能一条分片含多条。

import { readFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { once } from 'node:events';

export class WireError extends Error {}

// 把若干分片（十六进制字符串）拼成完整字节。
export function assemble(chunks) {
  if (!Array.isArray(chunks)) throw new WireError('分片必须是数组');
  for (const chunk of chunks) {
    if (typeof chunk !== 'string' || !/^[0-9a-fA-F]*$/.test(chunk) || chunk.length % 2 !== 0) {
      throw new WireError('分片不是合法的十六进制字节串: ' + String(chunk).slice(0, 32));
    }
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c, 'hex')));
}

// 按换行拆分成 JSON 行；忽略尾部空行，空行不产生消息。
export function parseNdjson(bytes, channel) {
  const text = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes);
  const rows = [];
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue;
    let row;
    try {
      row = JSON.parse(raw);
    } catch (error) {
      throw new WireError('报文行不是 JSON: ' + raw.slice(0, 80) + ' / ' + error.message);
    }
    if (!row || typeof row !== 'object' || typeof row.channel !== 'string') {
      throw new WireError('报文缺少 channel: ' + raw.slice(0, 80));
    }
    if (channel && row.channel !== channel) throw new WireError('报文 channel 不符: ' + row.channel);
    if (!row.record || typeof row.record !== 'object') throw new WireError('报文缺少 record');
    rows.push(row);
  }
  return rows;
}

// 分片按“整条连接”归档：每次连接内重新解析，连接之间不跨行拼接。
export function parseSessions(sessions, channel = 'events') {
  if (!Array.isArray(sessions)) throw new WireError('sessions 必须是数组');
  return sessions.map((chunks, index) => {
    const bytes = assemble(chunks);
    return parseNdjson(bytes, channel).map(row => ({ ...row, connection: index }));
  });
}

export function flattenRows(rows) {
  return rows.flatMap((session, index) => session.map(row => ({
    ...row.record,
    _channel: row.channel,
    _session: row.session,
    _connection: row.connection ?? index,
  })));
}

// 从资料目录读取 wire.json；文件不存在时返回空会话列表。
export async function readWire(folder = 'fixtures', channel = 'events') {
  const bytes = await readFile(String(folder) + '/wire.json');
  const sessions = JSON.parse(bytes.toString('utf8'));
  return parseSessions(sessions, channel);
}

// 用回环地址把分片原样重放一遍，调用方拿到的是与文件相同的字节。
// 只用于本地联调与测试，不连接任何真实设备。
export async function replayOverLoopback(sessions, onConnection) {
  let index = 0;
  const results = [];
  const relay = createServer(socket => {
    const chunks = sessions[index++];
    if (!chunks) {
      socket.destroy();
      return;
    }
    for (const chunk of chunks) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  relay.listen({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  try {
    const { port } = relay.address();
    for (const chunks of sessions) {
      const observed = [];
      const client = connect({ host: '127.0.0.1', port });
      for await (const buffer of client) observed.push(buffer);
      const bytes = Buffer.concat(observed);
      if (bytes.toString('hex') !== chunks.join('')) {
        throw new WireError('回环重放的字节与源分片不一致');
      }
      const rows = parseNdjson(bytes, 'events');
      results.push(rows);
      if (onConnection) await onConnection(rows);
    }
  } finally {
    relay.close();
    await once(relay, 'close');
  }
  return results;
}
