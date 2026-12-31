/**
 * 协议常量与帧构造，对应方案第二、四、六章。
 */
import { LinkError } from './errors.js';

export const PROTO = 1;
export const MIN_PROTO = 1;
export const DEFAULT_PORT = 47820;

export const LIMITS = {
  OUT_MAX_BYTES: 256 * 1024,      // 单次输出截断上限
  SECTION_MAX_BYTES: 32 * 1024,   // peer_info 单节截断
  HEARTBEAT_MS: 15_000,           // 心跳间隔
  MAX_STREAMS: 8,                 // 单连接并发 stream
  ROOT_CONCURRENCY: 1,            // root 档串行
  ROOT_QUEUE_WAIT_MS: 60_000,     // root 串行队列最长等待
  DEFAULT_TIMEOUT_MS: 30_000,
  APPROVAL_TTL_MS: 30 * 60 * 1000, // root 授权固定窗口
  APPROVAL_WAIT_MS: 60_000,       // 确认等待上限
  PAIR_TTL_MS: 5 * 60 * 1000,     // 6 位码有效期
  RESULT_CACHE_MS: 10 * 60 * 1000,
  RESULT_CACHE_MAX: 500,
  JOURNAL_RESULT_MAX_BYTES: 32 * 1024, // 超过此大小不落盘缓存正文，重启后按过期处理
  SPILL_QUOTA_BYTES: 200 * 1024 * 1024,
  SPILL_TTL_MS: 24 * 60 * 60 * 1000,
  TRANSFER_CHUNK_BYTES: 64 * 1024, // 传输分块大小
  JOB_MAX_OUTPUT_BYTES: 64 * 1024 * 1024,
  JOB_SPILL_READ_CAP: 32 * 1024 * 1024,
  RECONNECT_BASE_MS: 500,
  RECONNECT_MAX_MS: 30_000
};

export const METHODS = [
  'pair.offer', 'pair.accept',
  'peer.list',
  'exec', 'job',
  'fs', 'info', 'transfer', 'unpair'
];

/** 取两端协议版本交集的上界；无交集时抛 E_PROTOCOL_MISMATCH */
export function negotiate(local, remote) {
  const lo = Math.max(MIN_PROTO, remote.min ?? MIN_PROTO, local.min ?? MIN_PROTO);
  const hi = Math.min(local.proto ?? PROTO, remote.proto ?? PROTO);
  if (lo > hi) throw new LinkError('E_PROTOCOL_MISMATCH', `local=${local.proto} remote=${remote.proto}`);
  return hi;
}

export const frame = {
  hello: (o) => ({ t: 'hello', proto: PROTO, min: MIN_PROTO, ...o }),
  req: (id, method, params) => ({ t: 'req', id, method, params }),
  res: (id, result) => ({ t: 'res', id, ok: true, result }),
  err: (id, error) => ({ t: 'res', id, ok: false, error }),
  chunk: (id, stream, data) => ({ t: 'chunk', id, stream, data }),
  ping: () => ({ t: 'ping' }),
  pong: () => ({ t: 'pong' }),
  bye: (reason) => ({ t: 'bye', reason })
};

export function isFrame(x) {
  return !!x && typeof x === 'object' && typeof x.t === 'string';
}
