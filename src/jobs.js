/**
 * 后台任务（方案第三章第四节、第六章第一节）。
 * - bg=true 的命令 spawn 成独立进程组，stdout/stderr 重定向到文件，输出可随时查询或落盘拉取
 * - 任务记录持久化到 jobs.json；daemon 重启后仍存活的任务继续跟踪（pid 存活即 running）
 * - 重启后 pid 已消失且没有退出记录 → state='unknown'，非幂等任务由上层返回 E_UNKNOWN_STATE
 * - 幂等键（idempotent=true 时）在任务记录内去重，同一键返回同一个 job_id
 * - 输出文件超过上限（默认 64MB）时终止任务，避免写满磁盘
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { spawn } from 'node:child_process';
import { LinkError } from './errors.js';
import { LIMITS } from './protocol.js';
import { tierCommand } from './exec/tiers.js';
import { checkDanger } from './guard.js';

const pidAlive = (pid) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

export class JobManager {
  constructor(opts = {}) {
    this.dir = opts.dir || path.join(process.env.HOME || '.', '.dsh-link', 'jobs');
    fs.mkdirSync(this.dir, { recursive: true });
    this.metaFile = path.join(this.dir, 'jobs.json');
    this.platformFn = typeof opts.platform === 'function' ? opts.platform : () => opts.platform || { kind: 'linux', root_kind: 'host', isDesktop: true };
    this.log = opts.log || (() => {});
    this.now = opts.now || (() => Date.now());
    this.maxOutputBytes = opts.maxOutputBytes ?? LIMITS.JOB_MAX_OUTPUT_BYTES;
    this.jobs = new Map();
    this.children = new Map(); // 本进程内启动的任务：job_id -> ChildProcess
    this.pollMs = opts.pollMs ?? 1000;
    this._load();
    this.timer = setInterval(() => this.poll(), this.pollMs);
    this.timer.unref?.();
  }

  _load() {
    let data = {};
    try {
      data = JSON.parse(fs.readFileSync(this.metaFile, 'utf8'));
    } catch {
      data = {};
    }
    for (const j of Object.values(data.jobs || {})) this.jobs.set(j.job_id, j);
    this._recover();
  }

  _save() {
    const tmp = this.metaFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ jobs: Object.fromEntries(this.jobs) }));
    fs.renameSync(tmp, this.metaFile);
  }

  _exitFile(id) {
    return path.join(this.dir, `${id}.exit`);
  }
  _outFile(id) {
    return path.join(this.dir, `${id}.out`);
  }
  _errFile(id) {
    return path.join(this.dir, `${id}.err`);
  }

  _recover() {
    for (const j of this.jobs.values()) {
      if (j.state !== 'running') continue;
      if (pidAlive(j.pid)) {
        j.adopted = true; // 重启前启动、仍在运行
      } else if (fs.existsSync(this._exitFile(j.job_id))) {
        this._applyExitFile(j);
      } else {
        j.state = 'unknown';
        j.endedAt = this.now();
        j.note = 'daemon 重启后无法确认任务是否执行完成';
      }
    }
    this._save();
  }

  _applyExitFile(j) {
    try {
      const ex = JSON.parse(fs.readFileSync(this._exitFile(j.job_id), 'utf8'));
      j.state = ex.killed ? 'killed' : 'done';
      j.exit = ex.exit ?? null;
      j.signal = ex.signal ?? null;
      j.endedAt = ex.ts || this.now();
    } catch {
      j.state = 'unknown';
      j.note = '退出码文件损坏';
    }
  }

  _finalize(id, code, signal, { killed = false } = {}) {
    const j = this.jobs.get(id);
    if (!j) return;
    this.children.delete(id);
    try {
      fs.writeFileSync(this._exitFile(id), JSON.stringify({ exit: code, signal, killed, ts: this.now() }));
    } catch {}
    if (j.state === 'running') {
      j.state = killed ? 'killed' : 'done';
      j.exit = code;
      j.signal = signal;
      j.endedAt = this.now();
    }
    this._save();
  }

  /** 启动后台任务。调用方已负责审批与平台能力判定；这里仍做一次兜底校验 */
  start({ cmd, tier = 'shell', cwd, idempotent = false, key = null, env }) {
    if (typeof cmd !== 'string' || !cmd.trim()) throw new LinkError('E_INTERNAL', 'cmd is required');
    if (idempotent && key) {
      const hit = [...this.jobs.values()].find((j) => j.idempotent && j.key === key);
      if (hit) return this.view(hit.job_id);
    }
    const platform = this.platformFn();
    const spec = tierCommand(platform, tier, cmd);
    if (spec.unavailable) throw new LinkError('E_TIER_UNAVAILABLE', spec.unavailable);

    const id = 'job_' + crypto.randomBytes(6).toString('hex');
    const out = fs.openSync(this._outFile(id), 'a');
    const err = fs.openSync(this._errFile(id), 'a');
    let child;
    try {
      child = spawn(spec.file, spec.args, {
        cwd,
        env: { ...process.env, ...env },
        detached: true,
        stdio: ['ignore', out, err],
        windowsHide: true
      });
    } finally {
      fs.closeSync(out);
      fs.closeSync(err);
    }
    const rec = {
      job_id: id,
      cmd,
      tier,
      cwd: cwd || null,
      pid: child.pid,
      startedAt: this.now(),
      state: 'running',
      exit: null,
      signal: null,
      endedAt: null,
      root_kind: spec.root_kind,
      idempotent: !!idempotent,
      key: key || null,
      danger: checkDanger(cmd).danger
    };
    this.jobs.set(id, rec);
    this.children.set(id, child);
    this._save();
    child.on('error', (e) => {
      rec.note = `spawn: ${e.message}`;
      this._finalize(id, null, null);
    });
    child.on('exit', (code, signal) => this._finalize(id, code, signal));
    child.unref();
    return this.view(id);
  }

  view(id) {
    const j = this.jobs.get(id);
    if (!j) throw new LinkError('E_UNKNOWN_STATE', `job ${id} not found`);
    return {
      job_id: j.job_id,
      state: j.state,
      exit: j.exit,
      signal: j.signal,
      tier: j.tier,
      cmd: j.cmd,
      root_kind: j.root_kind,
      pid: j.pid,
      started_at: j.startedAt,
      ended_at: j.endedAt,
      duration_ms: (j.endedAt || this.now()) - j.startedAt,
      idempotent: j.idempotent,
      ...(j.note ? { note: j.note } : {})
    };
  }

  list() {
    return [...this.jobs.values()].map((j) => this.view(j.job_id));
  }

  /** 读取输出：stdout/stderr 各按上限截断；总量超限时把完整内容落盘并返回 output_id */
  output(id, { spill = null, maxBytes = LIMITS.OUT_MAX_BYTES } = {}) {
    const j = this.jobs.get(id);
    if (!j) throw new LinkError('E_UNKNOWN_STATE', `job ${id} not found`);
    const readFile = (f, limit) => {
      try {
        const fd = fs.openSync(f, 'r');
        try {
          const size = fs.fstatSync(fd).size;
          const n = Math.min(size, limit);
          const buf = Buffer.alloc(n);
          fs.readSync(fd, buf, 0, n, 0);
          return { data: buf, size };
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return { data: Buffer.alloc(0), size: 0 };
      }
    };
    const out = readFile(this._outFile(id), maxBytes);
    const err = readFile(this._errFile(id), maxBytes);
    const truncated = out.size > out.data.length || err.size > err.data.length;
    let outputId;
    if (truncated && spill) {
      const fullOut = readFile(this._outFile(id), LIMITS.JOB_SPILL_READ_CAP).data;
      const fullErr = readFile(this._errFile(id), LIMITS.JOB_SPILL_READ_CAP).data;
      const combined = fullOut.toString('utf8') + (fullErr.length ? `\n[stderr]\n${fullErr.toString('utf8')}` : '');
      outputId = spill.put(combined, { job_id: id, cmd: j.cmd, tier: j.tier }).id;
    }
    return {
      job_id: id,
      state: j.state,
      exit: j.exit,
      signal: j.signal,
      stdout: out.data.toString('utf8'),
      stderr: err.data.toString('utf8'),
      truncated,
      ...(truncated ? { output_id: outputId, note: '输出可能含凭据' } : {})
    };
  }

  kill(id) {
    const j = this.jobs.get(id);
    if (!j) throw new LinkError('E_UNKNOWN_STATE', `job ${id} not found`);
    if (j.state === 'running') {
      if (pidAlive(j.pid)) {
        try {
          process.kill(-j.pid, 'SIGKILL');
        } catch {
          try {
            process.kill(j.pid, 'SIGKILL');
          } catch {}
        }
      }
      this._finalize(id, null, 'SIGKILL', { killed: true });
    } else if (j.state === 'unknown' && j.idempotent) {
      j.state = 'killed';
      j.note = '按幂等请求终止未知状态任务（不保证进程已结束）';
      this._save();
    }
    return this.view(id);
  }

  /** 周期检查：被本进程收养的旧任务是否退出、输出是否超限 */
  poll() {
    for (const j of this.jobs.values()) {
      if (j.state !== 'running') continue;
      if (!this.children.has(j.job_id)) {
        if (!pidAlive(j.pid)) {
          if (fs.existsSync(this._exitFile(j.job_id))) this._applyExitFile(j);
          else {
            j.state = 'unknown';
            j.endedAt = this.now();
            j.note = '进程已退出，但 daemon 重启导致退出码丢失';
          }
          this._save();
          continue;
        }
      }
      try {
        const size = fs.statSync(this._outFile(j.job_id)).size + fs.statSync(this._errFile(j.job_id)).size;
        if (size > this.maxOutputBytes) {
          try {
            process.kill(-j.pid, 'SIGKILL');
          } catch {
            try {
              process.kill(j.pid, 'SIGKILL');
            } catch {}
          }
          j.state = 'killed';
          j.note = `输出超过上限 ${this.maxOutputBytes} 字节，已终止`;
          j.endedAt = this.now();
          this.children.delete(j.job_id);
          this._save();
        }
      } catch {}
    }
  }

  stop() {
    clearInterval(this.timer);
  }
}
