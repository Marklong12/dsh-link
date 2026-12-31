/**
 * 文件传输辅助（方案第四章 peer_transfer）：
 * 分块读取、sha256 计算与校验、断点续传位置计算、安全落盘。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { LinkError } from './errors.js';
import { LIMITS } from './protocol.js';

export function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(file, { maxBytes = Infinity } = {}) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file, { highWaterMark: 256 * 1024 });
    let total = 0;
    s.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        s.destroy(new LinkError('E_INTERNAL', 'file too large'));
        return;
      }
      h.update(c);
    });
    s.on('error', (e) => reject(e instanceof LinkError ? e : new LinkError('E_OUTPUT_GONE', String(e.message || e))));
    s.on('end', () => resolve({ sha256: h.digest('hex'), size: total }));
  });
}

/** 断点续传：读目标文件现有大小作为偏移；不超过远端大小才算有效前缀 */
export function resumeOffset(dest, remoteSize) {
  try {
    const st = fs.statSync(dest);
    if (st.isFile() && st.size <= remoteSize) return st.size;
  } catch {}
  return 0;
}

/** 把一段数据写到 dest 的 offset 处（offset=0 时截断重建） */
export function writeAt(dest, offset, buf) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const fd = fs.openSync(dest, offset === 0 ? 'w' : 'r+');
  try {
    fs.writeSync(fd, buf, 0, buf.length, offset);
  } finally {
    fs.closeSync(fd);
  }
}

/** 逐块读取文件并通过回调发送；返回发送的总字节数 */
export async function streamFile(file, { offset = 0, chunkSize = LIMITS.TRANSFER_CHUNK_BYTES, onChunk } = {}) {
  const st = fs.statSync(file);
  if (!st.isFile()) throw new LinkError('E_INTERNAL', `not a file: ${file}`);
  const fd = fs.openSync(file, 'r');
  try {
    let pos = offset;
    let sent = 0;
    let chunks = 0;
    const buf = Buffer.alloc(chunkSize);
    while (pos < st.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(chunkSize, st.size - pos), pos);
      if (n <= 0) break;
      const piece = Buffer.from(buf.subarray(0, n));
      await onChunk(piece, pos, sent);
      pos += n;
      sent += n;
      chunks++;
    }
    return { size: st.size, bytesSent: sent, chunks, offset };
  } finally {
    fs.closeSync(fd);
  }
}

/** 远端路径解析：相对路径相对对端家目录，绝对路径原样 */
export function resolveRemotePath(p, home = process.env.HOME || '/') {
  if (typeof p !== 'string' || !p) throw new LinkError('E_INTERNAL', 'path is required');
  return path.isAbsolute(p) ? path.normalize(p) : path.resolve(home, p);
}
