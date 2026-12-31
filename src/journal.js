/**
 * 请求日志与结果缓存（方案第六章第一节）。
 * - 派发前写只追加日志（JSONL，dispatch 前落盘），崩溃后能据此区分“未派发 / 已派发未完成 / 已完成”
 * - 完成结果进入有界缓存：10 分钟或 500 条，daemon 重启后仍在缓存内的可直接返回
 * - 重启后：已完成且在缓存内 → 返回缓存；已过期 → E_RESULT_EXPIRED；已派发但没有结果 → E_UNKNOWN_STATE（非幂等时）
 * - 结果大于 maxResultBytes 时不落盘正文，重启后按过期处理，避免日志无限膨胀
 */
import fs from 'node:fs';
import path from 'node:path';
import { LIMITS } from './protocol.js';

const MAX_LINE_BYTES = 64 * 1024;

export class RequestJournal {
  constructor(opts = {}) {
    this.dir = opts.dir || path.join(process.env.HOME || '.', '.dsh-link', 'journal');
    fs.mkdirSync(this.dir, { recursive: true });
    this.file = path.join(this.dir, 'journal.jsonl');
    this.ttlMs = opts.ttlMs ?? LIMITS.RESULT_CACHE_MS;
    this.maxEntries = opts.maxEntries ?? LIMITS.RESULT_CACHE_MAX;
    this.maxResultBytes = opts.maxResultBytes ?? LIMITS.JOURNAL_RESULT_MAX_BYTES;
    this.now = opts.now || (() => Date.now());
    /** rid -> { rid, method, state:'done'|'unknown', ok, result, error, ts, doneAt, oversize } */
    this.entries = new Map();
    this._load();
  }

  _load() {
    let raw = '';
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return;
    }
    const begins = new Map();
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue; // 崩溃时可能留下半行，忽略
      }
      if (rec.t === 'b') {
        begins.set(rec.rid, rec);
        // 同一 rid 重新派发时，旧的 unknown 记录被覆盖
        if (this.entries.get(rec.rid)?.state === 'unknown') this.entries.delete(rec.rid);
      } else if (rec.t === 'e') {
        begins.delete(rec.rid);
        const over = rec.over === true;
        this.entries.set(rec.rid, {
          rid: rec.rid,
          method: rec.m,
          state: 'done',
          ok: rec.ok,
          ...(over ? { oversize: true } : { result: rec.result, error: rec.error }),
          ts: rec.ts,
          doneAt: rec.ts
        });
      }
    }
    // 上次运行派发后没有结果的，一律标记为 unknown（不自动重投）
    for (const [rid, rec] of begins) {
      if (!this.entries.has(rid)) {
        this.entries.set(rid, { rid, method: rec.m, state: 'unknown', ts: rec.ts });
      }
    }
    this._prune();
    this._compact();
  }

  /** 派发前调用：必须同步落盘，保证崩溃后可对账 */
  begin(rid, { method = '' } = {}) {
    const ts = this.now();
    this._append({ t: 'b', rid, m: method, ts });
    this.entries.set(rid, { rid, method, state: 'inflight', ts });
  }

  /** 完成（含失败结果）写入缓存与日志 */
  complete(rid, { ok, result, error }) {
    const ts = this.now();
    const prev = this.entries.get(rid) || {};
    let over = false;
    let rec = { t: 'e', rid, m: prev.method || '', ts, ok };
    if (ok) {
      let json;
      try {
        json = JSON.stringify(result ?? null);
      } catch {
        json = 'null';
      }
      if (Buffer.byteLength(json || '') > this.maxResultBytes) {
        over = true;
        rec.over = true;
      } else {
        rec.result = result;
      }
    } else {
      rec.error = error;
    }
    this._append(rec);
    const entry = {
      rid,
      method: prev.method || '',
      state: 'done',
      ok,
      ...(over ? { oversize: true } : ok ? { result } : { error }),
      ts: prev.ts || ts,
      doneAt: ts
    };
    this.entries.set(rid, entry);
    this._prune();
    return entry;
  }

  /**
   * 查询某个 rid 的状态：
   *  {state:'done', entry} | {state:'expired'} | {state:'unknown', entry} | null（从未见过）
   */
  lookup(rid) {
    const e = this.entries.get(rid);
    if (!e) return null;
    if (e.state === 'unknown') return { state: 'unknown', entry: e };
    if (e.state === 'inflight') return null; // 当前进程内进行中由 daemon 的 inflight 表处理
    if (e.state !== 'done') return null;
    if (e.oversize || this.now() - e.doneAt > this.ttlMs) return { state: 'expired', entry: e };
    return { state: 'done', entry: e };
  }

  _append(rec) {
    try {
      fs.appendFileSync(this.file, JSON.stringify(rec) + '\n');
    } catch {
      // 日志写失败不阻断执行；对账能力降级
    }
  }

  _prune() {
    // 超出条数上限：先淘汰最旧的已完成条目；unknown 只在超限时淘汰最旧
    const done = [...this.entries.values()].filter((e) => e.state === 'done').sort((a, b) => a.doneAt - b.doneAt);
    const limit = this.maxEntries;
    while (done.length > limit) {
      const e = done.shift();
      this.entries.delete(e.rid);
    }
    // 过期已完成的条目保留为 expired 标记没有意义，直接移除；但需要让 lookup 区分“过期”与“从未见过”，
    // 因此过期的保留在内存里，仅在条数超限时被上面淘汰。
    const inflight = [...this.entries.values()].filter((e) => e.state === 'inflight');
    const unknown = [...this.entries.values()].filter((e) => e.state === 'unknown');
    let total = done.length + inflight.length + unknown.length;
    if (total > this.maxEntries * 2) {
      unknown.sort((a, b) => a.ts - b.ts);
      while (total > this.maxEntries * 2 && unknown.length) {
        const e = unknown.shift();
        this.entries.delete(e.rid);
        total--;
      }
    }
  }

  /** 重写日志为当前状态，避免文件无限增长；单条过大时不再写正文 */
  _compact() {
    const lines = [];
    for (const e of this.entries.values()) {
      if (e.state === 'unknown') {
        lines.push(JSON.stringify({ t: 'b', rid: e.rid, m: e.method || '', ts: e.ts }));
      } else if (e.state === 'done') {
        const rec = { t: 'e', rid: e.rid, m: e.method || '', ts: e.doneAt, ok: e.ok };
        if (e.oversize) rec.over = true;
        else if (e.ok) rec.result = e.result;
        else rec.error = e.error;
        const line = JSON.stringify(rec);
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
          lines.push(JSON.stringify({ t: 'e', rid: e.rid, m: e.method || '', ts: e.doneAt, ok: e.ok, over: true }));
        } else {
          lines.push(line);
        }
      }
    }
    try {
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, lines.join('\n') + (lines.length ? '\n' : ''));
      fs.renameSync(tmp, this.file);
    } catch {
      // 忽略
    }
  }

  /** 显式清空（测试与排错用） */
  clear() {
    this.entries.clear();
    try {
      fs.writeFileSync(this.file, '');
    } catch {}
  }
}
