/**
 * 输出落盘仓库（方案第三、五章）：256 KB 截断后的完整输出原文落盘，
 * 200 MB 配额、24 小时 TTL、按 LRU 淘汰；过期或缺失返回 E_OUTPUT_GONE。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { LinkError } from './errors.js';
import { LIMITS } from './protocol.js';

export class SpillStore {
  constructor(opts = {}) {
    this.dir = opts.dir || path.join(process.env.HOME || '.', '.dsh-link', 'spill');
    this.quota = opts.quota ?? LIMITS.SPILL_QUOTA_BYTES;
    this.ttl = opts.ttl ?? LIMITS.SPILL_TTL_MS;
    this.now = opts.now || (() => Date.now());
    fs.mkdirSync(this.dir, { recursive: true });
    this.indexPath = path.join(this.dir, 'index.json');
    this.index = this._load();
  }

  _load() {
    try {
      return JSON.parse(fs.readFileSync(this.indexPath, 'utf8'));
    } catch {
      return {};
    }
  }

  _save() {
    const tmp = this.indexPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.index));
    fs.renameSync(tmp, this.indexPath);
  }

  put(data, meta = {}) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const id = crypto.randomBytes(9).toString('hex');
    const file = path.join(this.dir, `${id}.out`);
    fs.writeFileSync(file, buf);
    this.index[id] = {
      bytes: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      createdAt: this.now(),
      lastAccess: this.now(),
      meta
    };
    this.prune();
    this._save();
    return { id, path: file, bytes: buf.length, sha256: this.index[id].sha256 };
  }

  _drop(id) {
    try {
      fs.unlinkSync(path.join(this.dir, `${id}.out`));
    } catch {}
    delete this.index[id];
  }

  /** 先清理过期，再检查存在性；不命中一律 E_OUTPUT_GONE */
  get(id) {
    const e = this.index[id];
    if (!e) throw new LinkError('E_OUTPUT_GONE', `no such output ${id}`);
    if (this.now() - e.createdAt > this.ttl) {
      this._drop(id);
      this._save();
      throw new LinkError('E_OUTPUT_GONE', `expired ${id}`);
    }
    const file = path.join(this.dir, `${id}.out`);
    let data;
    try {
      data = fs.readFileSync(file);
    } catch {
      this._drop(id);
      this._save();
      throw new LinkError('E_OUTPUT_GONE', `missing ${id}`);
    }
    e.lastAccess = this.now();
    this._save();
    return { data, meta: e.meta, sha256: e.sha256, path: file };
  }

  stat(id) {
    const e = this.index[id];
    return e ? { ...e } : null;
  }

  /** 过期淘汰 + 超配额按 lastAccess 淘汰 */
  prune() {
    const now = this.now();
    for (const [id, e] of Object.entries(this.index)) {
      if (now - e.createdAt > this.ttl) this._drop(id);
    }
    let total = Object.values(this.index).reduce((s, e) => s + e.bytes, 0);
    if (total > this.quota) {
      const ids = Object.entries(this.index)
        .sort((a, b) => a[1].lastAccess - b[1].lastAccess)
        .map(([id]) => id);
      for (const id of ids) {
        if (total <= this.quota) break;
        total -= this.index[id].bytes;
        this._drop(id);
      }
    }
    this._save();
  }
}
