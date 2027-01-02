/**
 * daemon：把传输层、执行层、护栏、落盘、后台任务、传输与请求日志组装成可用服务。
 * 覆盖 peer.list / exec / job / fs / info / transfer / unpair、配对握手、自动重连与局域网发现。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { LinkError, errorPayload } from './errors.js';
import { LIMITS, PROTO } from './protocol.js';
import { ApprovalGate } from './approval.js';
import { SpillStore } from './spill.js';
import { RequestJournal } from './journal.js';
import { JobManager } from './jobs.js';
import { ConcurrencyGate } from './concurrency.js';
import { TrustStore, createIdentity, createPairOffer, checkPairCode } from './identity.js';
import { checkDanger } from './guard.js';
import { detectPlatform, probeCapabilities, runTier, tierCommand } from './exec/tiers.js';
import { ensureCert } from './transport/tls.js';
import { startServer, connect } from './transport/link.js';
import {
  sha256File, sha256Buf, resumeOffset, writeAt, streamFile, resolveRemotePath
} from './transfer.js';
import { announce } from './discovery.js';

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const nowMs = () => Date.now();
const oneLine = (s, n = 400) => String(s).replace(/\s+/g, ' ').slice(0, n);

/** WSL 的 /mnt/c/... → Windows 的 C:\...，便于模型在 shell 档使用同一路径 */
export function hostCwdFor(platform, tier, cwd) {
  if (!cwd) return null;
  if (platform.kind === 'win32' && tier === 'linux') {
    const m = /^\/mnt\/([a-z])(\/.*)?$/i.exec(cwd);
    if (m) return `${m[1].toUpperCase()}:${(m[2] || '\\').replace(/\//g, '\\')}`;
  }
  return cwd;
}

function reviveError(err) {
  const e = new LinkError(err?.code || 'E_INTERNAL', err?.detail || '');
  if (err?.message) e.message = err.message;
  return e;
}

export class Daemon {
  constructor(opts = {}) {
    this.dir = opts.dir || path.join(os.homedir(), '.dsh-link');
    fs.mkdirSync(this.dir, { recursive: true });
    this.log = opts.log || (() => {});

    this.identity = opts.identity || this._loadIdentity();
    this.trust = opts.trust || this._loadTrust();
    this.platform = opts.platform || detectPlatform();
    this.spill = opts.spill || new SpillStore({ dir: path.join(this.dir, 'spill') });
    this.approval = opts.approval || new ApprovalGate();
    this.journal = opts.journal || new RequestJournal({ dir: path.join(this.dir, 'journal') });
    this.jobs = opts.jobs || new JobManager({ dir: path.join(this.dir, 'jobs'), platform: () => this.platform, log: this.log });
    this.gate = opts.gate || new ConcurrencyGate();
    this.device = opts.device || { name: os.hostname() };
    this.askApproval = opts.askApproval || (async () => false);
    this.reconnectCfg = {
      enabled: true,
      baseMs: LIMITS.RECONNECT_BASE_MS,
      maxMs: LIMITS.RECONNECT_MAX_MS,
      maxAttempts: Infinity,
      ...(opts.reconnect || {})
    };
    this.offers = new Map(); // token → offer
    this.peers = new Map(); // fp → { session, device, fp }
    this.addresses = this._loadAddresses(); // fp → { host, port, name }
    this.reconnectState = new Map(); // fp → { attempts, timer }
    this.inflight = new Map(); // rid → Promise（协议层去重）
    this.uploads = new Map(); // uploadId → { dest, part, size, sha256, offset }
    this.caps = null;
    this.server = null;
    this.running = false;
    this.port = 0;
    this.stopped = false;
    this.discovery = null;
    this.callLog = path.join(this.dir, 'calls.log');
    this.audit = opts.audit !== false;
  }

  _loadIdentity() {
    const p = path.join(this.dir, 'identity.json');
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      const id = createIdentity();
      fs.writeFileSync(p, JSON.stringify(id), { mode: 0o600 });
      return id;
    }
  }

  _loadTrust() {
    const p = path.join(this.dir, 'trust.json');
    try {
      return new TrustStore(JSON.parse(fs.readFileSync(p, 'utf8')));
    } catch {
      return new TrustStore();
    }
  }

  _loadAddresses() {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, 'peers.json'), 'utf8'));
    } catch {
      return {};
    }
  }

  _saveAddresses() {
    try {
      fs.writeFileSync(path.join(this.dir, 'peers.json'), JSON.stringify(this.addresses, null, 2), { mode: 0o600 });
    } catch {}
  }

  saveTrust() {
    const p = path.join(this.dir, 'trust.json');
    fs.writeFileSync(p, JSON.stringify(this.trust.entries, null, 2), { mode: 0o600 });
  }

  /** 一行一条的调用日志，只用于排错（方案第五章第四节） */
  _logCall({ peer, tier, cmd, exit }) {
    if (!this.audit) return;
    try {
      fs.appendFileSync(this.callLog, `${new Date().toISOString()}\t${peer}\t${tier}\t${oneLine(cmd)}\t${exit}\n`);
    } catch {}
  }

  async capabilities(refresh = false) {
    if (!this.caps || refresh) {
      const { platform, caps } = await probeCapabilities({ platform: this.platform });
      this.platform = platform; // 把探测结果（bash 路径、su、sudoNopass、wsl）写回，后续 tierCommand 才能用
      this.caps = caps;
    }
    return this.caps;
  }

  /** 握手时上报给对端的设备信息：名称、平台、档位可用性 */
  _deviceInfo() {
    const tiers = {};
    for (const [k, v] of Object.entries(this.caps?.tiers || {})) {
      tiers[k] = { available: !!v.available, via: v.via || null };
    }
    return {
      ...this.device,
      platform: this.platform.kind,
      root_kind: this.platform.root_kind,
      caps: { tiers, protocol: PROTO }
    };
  }

  /** 启动服务端，返回实际端口与二维码载荷所需信息 */
  async start({ host = '0.0.0.0', port = 0, discovery = false } = {}) {
    this.stopped = false;
    await this.capabilities();
    const tls = await ensureCert(path.join(this.dir, 'tls'));
    this.certFp = tls.fp;
    this.server = await startServer({
      identity: this.identity,
      trust: this.trust,
      tls,
      host,
      port,
      device: this._deviceInfo(),
      authorize: (hello, ctx) => this._authorize(hello, ctx),
      onRequest: (method, params, ctx) => this._handleRequest(method, params, ctx),
      log: this.log
    });
    this.port = this.server.port;
    this.running = true;
    this.server.on('session', (s) => {
      const fp = s.peer?.fp;
      if (!fp) return;
      this.peers.set(fp, { session: s, device: s.peer.device || {}, fp });
      this.saveTrust();
      this.log(`peer connected ${fp} (${s.peer.device?.name || 'unknown'})`);
      s.on('close', () => {
        const cur = this.peers.get(fp);
        if (cur && cur.session === s) this.peers.delete(fp);
        this.log(`peer disconnected ${fp}`);
      });
    });
    if (discovery) {
      this.discovery = announce({
        name: this.device.name,
        fp: this.identity.fp,
        platform: this.platform.kind,
        getPort: () => this.port,
        log: this.log
      });
    }
    return { port: this.port, fp: this.identity.fp, certFp: this.certFp };
  }

  _authorize(hello, { fp }) {
    // 已 pin 的设备直接放行（密钥未变）
    if (this.trust.entries[fp]) return;
    if (hello.pair?.mode === 'token') {
      const offer = [...this.offers.values()].find((o) => o.token === hello.pair.token);
      if (!offer || nowMs() > offer.expiresAt) throw new LinkError('E_PAIR_EXPIRED', 'token expired');
      this.offers.delete(offer.token);
      return;
    }
    if (hello.pair?.mode === 'code') {
      const offer = [...this.offers.values()].find(
        (o) => nowMs() <= o.expiresAt && checkPairCode(o, hello.pair.code, nowMs()) === true
      );
      if (!offer) throw new LinkError('E_PAIR_EXPIRED', 'code invalid or expired');
      this.offers.delete(offer.token); // 一次性
      return;
    }
    throw new LinkError('E_APPROVAL_DENIED', 'unknown device needs pairing code');
  }

  /** 生成 6 位码与二维码载荷；ip 需由调用方给出本机局域网地址 */
  async createOffer({ ip, ttlMs } = {}) {
    const offer = createPairOffer({ ip: ip || '127.0.0.1', port: this.port || 47820, identity: this.identity, ttlMs });
    if (!this.port) throw new Error('daemon not started');
    offer.port = this.port;
    this.offers.set(offer.token, offer);
    return offer;
  }

  /** 主动连接对端：扫码路径给 expectedFp 与 token，手输路径给 code（TOFU） */
  async connectTo({ host, port = 47820, expectedFp = null, code = null, token = null }) {
    const session = await this._open({ host, port, expectedFp, code, token });
    return { fp: session.peer.fp, device: session.peer.device };
  }

  async _open({ host, port, expectedFp = null, code = null, token = null }) {
    const pair = token ? { mode: 'token', token } : code ? { mode: 'code', code } : null;
    await this.capabilities();
    const session = await connect({
      url: `wss://${host}:${port}`,
      identity: this.identity,
      trust: this.trust,
      expectedFp,
      pair,
      device: this._deviceInfo(),
      onRequest: (method, params, ctx) => this._handleRequest(method, params, ctx)
    });
    const fp = session.peer.fp;
    this._resetReconnect(fp);
    const old = this.peers.get(fp);
    if (old?.session && old.session !== session) old.session.close('replaced');
    this.peers.set(fp, { session, device: session.peer.device || {}, fp });
    this.saveTrust();
    // 信任与地址解耦：IP 变化只影响这里记录的连接地址，不影响 pin
    this.addresses[fp] = { host, port, name: session.peer.device?.name || 'unknown' };
    this._saveAddresses();
    session.on('close', () => {
      if (this.peers.get(fp)?.session === session) this.peers.delete(fp);
      this._scheduleReconnect(fp);
    });
    return session;
  }

  _resetReconnect(fp) {
    const st = this.reconnectState.get(fp);
    if (st?.timer) clearTimeout(st.timer);
    this.reconnectState.delete(fp);
  }

  _scheduleReconnect(fp) {
    const cfg = this.reconnectCfg;
    if (!cfg.enabled || this.stopped || !this.trust.entries[fp]) return;
    const addr = this.addresses[fp];
    if (!addr) return;
    const st = this.reconnectState.get(fp) || { attempts: 0, timer: null };
    if (st.timer) return;
    if (st.attempts >= cfg.maxAttempts) return;
    const delay = Math.min(cfg.baseMs * 2 ** st.attempts, cfg.maxMs);
    st.timer = setTimeout(async () => {
      st.timer = null;
      if (this.stopped) return;
      if (!this.trust.entries[fp]) return;
      try {
        await this._open({ host: addr.host, port: addr.port, expectedFp: fp });
        this.log(`reconnected ${fp}`);
      } catch (e) {
        st.attempts++;
        this.log(`reconnect ${fp} failed (${st.attempts}): ${e.code || e.message}`);
        this.reconnectState.set(fp, st);
        this._scheduleReconnect(fp);
      }
    }, delay);
    st.timer.unref?.();
    this.reconnectState.set(fp, st);
  }

  /** 手动触发一次重连（跳过退避等待） */
  async reconnect(peer) {
    const fp = peer === 'self' ? null : peer;
    if (!fp) throw new LinkError('E_INTERNAL', 'peer required');
    const addr = this.addresses[fp];
    if (!addr) throw new LinkError('E_PEER_OFFLINE', `no saved address for ${fp}`);
    const session = await this._open({ host: addr.host, port: addr.port, expectedFp: fp });
    return { fp, name: session.peer.device?.name || 'unknown' };
  }

  listPeers() {
    return {
      self: {
        name: this.device.name,
        fp: this.identity.fp,
        platform: this.platform.kind,
        root_kind: this.platform.root_kind,
        tiers: this.caps?.tiers || null,
        approval: this.approval.snapshot(),
        jobs: [...this.jobs.jobs.values()].filter((j) => j.state === 'running').length
      },
      peers: [...this.peers.values()].map((p) => ({
        fp: p.fp,
        name: p.device?.name || 'unknown',
        platform: p.device?.platform || 'unknown',
        root_kind: p.device?.root_kind || null,
        tiers: p.device?.caps?.tiers || null,
        online: !!p.session && !p.session.closed,
        address: this.addresses[p.fp] ? `${this.addresses[p.fp].host}:${this.addresses[p.fp].port}` : null
      })),
      trusted: Object.values(this.trust.entries)
        .filter((e) => !e.name.startsWith('cert:'))
        .map((e) => ({ fp: e.fp, name: e.name, via: e.via }))
    };
  }

  _peerBySpec(peer) {
    if (!peer) throw new LinkError('E_INTERNAL', 'peer required');
    const direct = this.peers.get(peer);
    if (direct) return direct;
    for (const p of this.peers.values()) {
      if (p.device?.name === peer || p.fp === peer) return p;
    }
    throw new LinkError('E_PEER_OFFLINE', peer);
  }

  /** 统一入口：peer=self 走本机执行，其余走对应连接；返回同一个结果结构 */
  async invoke(method, params = {}, ctx = {}) {
    if (method === 'transfer') return this._transfer(params, ctx);
    if (method === 'reconnect') return this.reconnect(params.peer);

    const routed = ['exec', 'fs', 'info', 'job'];
    if (routed.includes(method)) {
      if (method === 'job' && !params.peer) params = { peer: 'self', ...params };
      if (params.peer && params.peer !== 'self') {
        const p = this._peerBySpec(params.peer);
        const out = { ...params };
        delete out.peer;
        delete out.rpcTimeoutMs;
        if (method === 'exec') out.rid = out.rid || crypto.randomUUID();
        return p.session.request(method, out, { timeoutMs: params.rpcTimeoutMs, onChunk: params.onChunk });
      }
      const local = { ...params };
      delete local.peer;
      delete local.rpcTimeoutMs;
      if (method === 'exec') local.rid = local.rid || crypto.randomUUID();
      return this._handleRequest(method, local, { self: true });
    }
    return this._handleRequest(method, params, ctx);
  }

  async _handleRequest(method, params, ctx = {}) {
    switch (method) {
      case 'peer.list':
        return this.listPeers();
      case 'exec':
        return this._withJournal(params, () => this._exec(params, ctx));
      case 'fs':
        return this._fs(params, ctx);
      case 'info':
        return this._info(params, ctx);
      case 'job':
        return this._job(params, ctx);
      case 'transfer':
        return this._transfer({ ...params, peer: 'self' }, ctx);
      case 'transfer.stat':
        return this._transferStat(params);
      case 'transfer.pull':
        return this._transferPullServe(params, ctx);
      case 'transfer.begin':
        return this._transferBegin(params);
      case 'transfer.write':
        return this._transferWrite(params);
      case 'transfer.finish':
        return this._transferFinish(params);
      case 'unpair':
        return this._unpair(params);
      case 'unpair.revoke':
        return this._revokeFromPeer(ctx);
      default:
        throw new LinkError('E_INTERNAL', `unknown method ${method}`);
    }
  }

  /**
   * 请求日志与幂等：
   * done 且在缓存内 → 返回缓存（含缓存错误）；expired / unknown 且非幂等 → E_RESULT_EXPIRED / E_UNKNOWN_STATE；
   * 幂等请求允许用同一个 rid 重投；同一 rid 正在执行时等待同一个 Promise（协议层去重）。
   */
  _withJournal(params, fn) {
    const rid = params.rid;
    if (!rid) return fn();
    const idempotent = !!params.idempotent;
    const hit = this.journal.lookup(rid);
    if (hit?.state === 'done') {
      if (hit.entry.ok) return Promise.resolve(hit.entry.result);
      return Promise.reject(reviveError(hit.entry.error));
    }
    if (hit?.state === 'expired' && !idempotent) return Promise.reject(new LinkError('E_RESULT_EXPIRED', rid));
    if (hit?.state === 'unknown' && !idempotent) return Promise.reject(new LinkError('E_UNKNOWN_STATE', rid));
    const cur = this.inflight.get(rid);
    if (cur) return cur;
    const p = (async () => {
      this.journal.begin(rid, { method: 'exec' });
      try {
        const result = await fn();
        this.journal.complete(rid, { ok: true, result });
        return result;
      } catch (e) {
        this.journal.complete(rid, { ok: false, error: errorPayload(e) });
        throw e;
      } finally {
        this.inflight.delete(rid);
      }
    })();
    this.inflight.set(rid, p);
    return p;
  }

  async _exec(params, ctx = {}) {
    const { shell = 'shell', cmd, cwd, timeoutMs = LIMITS.DEFAULT_TIMEOUT_MS, bg = false, idempotent = false, idempotency_key } = params;
    if (typeof cmd !== 'string' || !cmd.trim()) throw new LinkError('E_INTERNAL', 'cmd is required');

    // 1) 先判平台能力（Windows 远程 root 也落到 E_TIER_UNAVAILABLE）
    const spec = tierCommand(this.platform, shell, cmd);
    if (spec.unavailable) throw new LinkError('E_TIER_UNAVAILABLE', spec.unavailable);

    // 2) 再判来源：桌面 root 只接受本机 self
    if (!ctx.self && this.platform.isDesktop && shell === 'root') {
      throw new LinkError('E_REMOTE_ROOT_DENIED', 'desktop root only accepts self');
    }

    // 3) 护栏：灾难命令 + root 窗口（self 与远程同一判定）
    const danger = checkDanger(cmd);
    let need = false;
    const reasons = [];
    let windowExpired = false;
    if (danger.danger) {
      need = true;
      reasons.push('danger_command');
    }
    if (shell === 'root') {
      const ev = this.approval.evaluate('root', { danger: false });
      if (ev.decision === 'confirm') {
        need = true;
        windowExpired = true;
        reasons.push(ev.reason);
      }
    }
    if (need) {
      const ok = await this.askApproval({
        tier: shell,
        cmd,
        reasons,
        danger: danger.hits,
        peer: ctx.self ? 'self' : this._peerByCtx(ctx)
      });
      if (!ok) throw new LinkError('E_APPROVAL_DENIED', reasons.join(','));
      if (shell === 'root' && windowExpired) this.approval.grant('root');
    }

    // 4) 后台任务：不占并发槽，返回 job_id
    if (bg) {
      const job = this.jobs.start({
        cmd,
        tier: shell,
        cwd,
        idempotent,
        key: idempotency_key || params.rid || null
      });
      this._logCall({ peer: ctx.self ? 'self' : this._peerByCtx(ctx), tier: shell, cmd, exit: 'bg' });
      return { bg: true, ...job };
    }

    // 5) 前台执行：并发闸门（root 串行）
    const release = await this.gate.acquire(shell === 'root' ? 'root' : 'normal');
    const t0 = nowMs();
    let res;
    try {
      res = await runTier({
        platform: this.platform,
        tier: shell,
        cmd,
        cwd,
        timeoutMs,
        keepAll: true
      });
    } finally {
      release();
    }
    let outputId;
    if (res.truncated) {
      const full = (res.fullStdout || '') + (res.fullStderr ? `\n[stderr]\n${res.fullStderr}` : '');
      const meta = this.spill.put(full, { cmd, tier: shell, truncatedAt: LIMITS.OUT_MAX_BYTES });
      outputId = meta.id;
    }
    if (/avc:\s*denied/i.test(res.stderr)) res.selinuxDenied = true;
    this._logCall({ peer: ctx.self ? 'self' : this._peerByCtx(ctx), tier: shell, cmd, exit: res.exit });
    return {
      exit: res.exit,
      root_kind: res.root_kind,
      stdout: res.stdout,
      stderr: res.stderr,
      truncated: res.truncated,
      output_id: outputId,
      duration_ms: nowMs() - t0,
      tier: shell,
      cwd: res.cwd,
      host_cwd: hostCwdFor(this.platform, shell, res.cwd),
      ...(res.truncated ? { note: '输出可能含凭据' } : {})
    };
  }

  _peerByCtx(ctx) {
    for (const p of this.peers.values()) if (p.session === ctx.session) return p.fp;
    return ctx.self ? 'self' : 'unknown';
  }

  async _job(params, ctx = {}) {
    const { job_id, action = 'status' } = params;
    switch (action) {
      case 'status':
        return this.jobs.view(job_id);
      case 'output': {
        const j = this.jobs.jobs.get(job_id);
        if (!j) throw new LinkError('E_UNKNOWN_STATE', `job ${job_id} not found`);
        if (j.state === 'unknown' && !j.idempotent) throw new LinkError('E_UNKNOWN_STATE', job_id);
        const out = this.jobs.output(job_id, { spill: this.spill, maxBytes: params.maxBytes || LIMITS.OUT_MAX_BYTES });
        return { ...this.jobs.view(job_id), ...out };
      }
      case 'kill':
        return this.jobs.kill(job_id);
      case 'list':
        return { jobs: this.jobs.list() };
      default:
        throw new LinkError('E_INTERNAL', `unknown job action ${action}`);
    }
  }

  async _info(params, ctx = {}) {
    const want = params.sections || 'core';
    const all = ['core', 'props', 'storage', 'packages', 'processes', 'ports', 'security'];
    const list = want === 'all' ? all : String(want).split(',').map((s) => s.trim()).filter(Boolean);
    const caps = await this.capabilities();
    // proot（DSH Go / Termux proot）里默认走拼图根的 bash，Android 侧命令单独补
    const prootBash = !!(this.platform.proot && this.platform.bash);
    const shell = params.shell || (this.platform.isDesktop || prootBash ? 'linux' : 'shell');
    const gather = async (cmd) => {
      try {
        const r = await runTier({ platform: this.platform, tier: shell, cmd, timeoutMs: 8000 });
        return r.stdout.trim();
      } catch {
        return '';
      }
    };
    const built = {};
    const parts = [];
    for (const s of list) {
      let text = '';
      if (s === 'core') {
        if (this.platform.kind === 'android-proot') {
          text = await gather(
            'uname -a; cat /etc/os-release 2>/dev/null | head -4; /system/bin/getprop ro.product.model 2>/dev/null; /system/bin/getprop ro.build.version.release 2>/dev/null'
          );
        } else if (this.platform.kind.startsWith('android')) {
          text = await gather('getprop ro.product.model; getprop ro.build.version.release; uname -a');
        } else if (this.platform.kind === 'win32') {
          text = await gather('ver');
        } else {
          text = await gather('uname -a; cat /etc/os-release 2>/dev/null | head -4');
        }
      } else if (s === 'props') {
        text = await gather('getprop');
      } else if (s === 'storage') {
        text = await gather('df -h');
      } else if (s === 'packages') {
        text = await gather('pm list packages');
      } else if (s === 'processes') {
        text = await gather('ps -A');
      } else if (s === 'ports') {
        text = await gather('ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null');
      } else if (s === 'security') {
        text = await gather('getenforce 2>/dev/null; id');
      } else {
        continue;
      }
      let truncated = false;
      if (Buffer.byteLength(text) > LIMITS.SECTION_MAX_BYTES) {
        text = Buffer.from(text).subarray(0, LIMITS.SECTION_MAX_BYTES).toString('utf8');
        truncated = true;
      }
      built[s] = { text, truncated };
      parts.push({ s, text });
    }
    // sections=all 不豁免总上限：每节先独立截断，再受 256 KB 总和约束
    let total = 0;
    let totalTruncated = false;
    let outputId;
    for (const { s, text } of parts) {
      const bytes = Buffer.byteLength(built[s].text);
      if (total + bytes <= LIMITS.OUT_MAX_BYTES) {
        total += bytes;
        continue;
      }
      totalTruncated = true;
      const room = Math.max(0, LIMITS.OUT_MAX_BYTES - total);
      built[s].text = Buffer.from(built[s].text).subarray(0, room).toString('utf8');
      built[s].truncated = true;
      total += room;
    }
    if (totalTruncated) {
      const full = parts.map((p) => `## ${p.s}\n${p.text}`).join('\n\n');
      outputId = this.spill.put(full, { kind: 'info', sections: list }).id;
    }
    return {
      sections: built,
      root_kind: this.platform.root_kind,
      platform: this.platform.kind,
      tiers: caps.tiers,
      ...(caps.notes?.length ? { notes: caps.notes } : {}),
      ...(this.platform.dshGo ? { host: 'dsh-go' } : {}),
      ...(totalTruncated ? { total_truncated: true, output_id: outputId } : {}),
      note: 'sections 每节截断 32KB，总和受 256KB 限制'
    };
  }

  async _fs(params, ctx = {}) {
    const { kind, path: p, pattern, shell } = params;
    const tier = shell || (this.platform.proot && this.platform.bash ? 'linux' : 'shell');
    if (!['ls', 'stat', 'read', 'grep', 'find'].includes(kind)) {
      throw new LinkError('E_INTERNAL', `unknown fs kind ${kind}`);
    }
    if (typeof p !== 'string' || !p) throw new LinkError('E_INTERNAL', 'path is required');
    let cmd;
    if (kind === 'ls') cmd = `ls -la -- ${shq(p)}`;
    else if (kind === 'stat') cmd = `stat -- ${shq(p)} 2>/dev/null || ls -ld -- ${shq(p)}`;
    else if (kind === 'read') cmd = `head -c ${LIMITS.OUT_MAX_BYTES} -- ${shq(p)}`;
    else if (kind === 'grep') {
      if (!pattern) throw new LinkError('E_INTERNAL', 'pattern is required');
      cmd = `grep -rn -- ${shq(pattern)} ${shq(p)} | head -n 2000`;
    } else {
      cmd = `find ${shq(p)} -maxdepth 5 ${pattern ? `-name ${shq(pattern)}` : ''} 2>/dev/null | head -n 2000`;
    }
    const r = await this._exec({ shell: tier, cmd, cwd: params.cwd }, ctx);
    return { kind, path: p, output: r.stdout, stderr: r.stderr, exit: r.exit, root_kind: r.root_kind, truncated: r.truncated, output_id: r.output_id };
  }

  // ---------------------------------------------------------------------------
  // peer_transfer：direction=pull / push，分块、sha256 校验、断点续传
  // ---------------------------------------------------------------------------

  async _transfer(params, ctx = {}) {
    const { peer = 'self', direction, path: p, dest, offset } = params;
    if (direction === 'pull') return this._transferPull(peer, p, dest, offset);
    if (direction === 'push') return this._transferPush(peer, p, dest);
    throw new LinkError('E_INTERNAL', `unknown transfer direction ${direction}`);
  }

  async _pullFrom(peer, remotePath, destOpt, offsetOpt) {
    if (!peer || peer === 'self') {
      const src = remotePath;
      if (!fs.existsSync(src)) throw new LinkError('E_OUTPUT_GONE', `not found: ${src}`);
      const st = fs.statSync(src);
      if (!st.isFile()) throw new LinkError('E_INTERNAL', `not a file: ${src}`);
      const { sha256 } = await sha256File(src);
      const dest = destOpt || path.join(this.dir, 'transfers', path.basename(src));
      const off = offsetOpt != null ? Math.max(0, Math.min(offsetOpt, st.size)) : resumeOffset(dest, st.size);
      await streamFile(src, { offset: off, onChunk: async (buf, pos) => writeAt(dest, pos, buf) });
      const got = await sha256File(dest);
      if (got.sha256 !== sha256) throw new LinkError('E_INTERNAL', 'sha256 mismatch after pull');
      return { direction: 'pull', peer: 'self', path: src, dest, bytes: st.size, sha256, verified: true, resumed_from: off };
    }
    const p = this._peerBySpec(peer);
    const stat = await p.session.request('transfer.stat', { path: remotePath });
    const dest = destOpt || path.join(this.dir, 'transfers', path.basename(remotePath));
    const off = offsetOpt != null ? Math.max(0, Math.min(offsetOpt, stat.size)) : resumeOffset(dest, stat.size);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const fd = fs.openSync(dest, off === 0 ? 'w' : 'r+');
    let written = 0;
    let res;
    try {
      res = await p.session.request(
        'transfer.pull',
        { path: remotePath, offset: off },
        {
          onChunk: (stream, data) => {
            if (stream !== 'data') return;
            const buf = Buffer.from(data, 'base64');
            fs.writeSync(fd, buf, 0, buf.length, off + written);
            written += buf.length;
          },
          timeoutMs: 10 * 60_000
        }
      );
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
    const got = await sha256File(dest);
    if (got.sha256 !== res.sha256) {
      fs.rmSync(dest, { force: true });
      if (off > 0) {
        // 断点前缀不一致，自动全量重下一次
        return this._pullFrom(peer, remotePath, dest, 0);
      }
      throw new LinkError('E_INTERNAL', 'sha256 mismatch after pull');
    }
    return {
      direction: 'pull', peer, path: remotePath, dest, bytes: res.size, sha256: res.sha256,
      verified: true, resumed_from: off
    };
  }

  _transferPull(peer, remotePath, dest, offset) {
    if (!remotePath) throw new LinkError('E_INTERNAL', 'path is required');
    return this._pullFrom(peer, remotePath, dest, offset);
  }

  async _transferPush(peer, localPath, destOpt) {
    if (!localPath) throw new LinkError('E_INTERNAL', 'path is required');
    if (!fs.existsSync(localPath)) throw new LinkError('E_OUTPUT_GONE', `not found: ${localPath}`);
    const st = fs.statSync(localPath);
    if (!st.isFile()) throw new LinkError('E_INTERNAL', `not a file: ${localPath}`);
    const { sha256, size } = await sha256File(localPath);
    const remoteDest = destOpt || path.basename(localPath);
    if (!peer || peer === 'self') {
      const dest = resolveRemotePath(remoteDest, os.homedir());
      await streamFile(localPath, { onChunk: async (buf, pos) => writeAt(dest, pos, buf) });
      const got = await sha256File(dest);
      if (got.sha256 !== sha256) throw new LinkError('E_INTERNAL', 'sha256 mismatch after push');
      return { direction: 'push', peer: 'self', path: localPath, dest, bytes: size, sha256, verified: true, resumed_from: 0 };
    }
    const p = this._peerBySpec(peer);
    const begin = await p.session.request('transfer.begin', { path: remoteDest, size, sha256 });
    let off = begin.offset || 0;
    const resumedFrom = off;
    await streamFile(localPath, {
      offset: off,
      onChunk: async (buf, pos) => {
        const r = await p.session.request('transfer.write', {
          uploadId: begin.uploadId,
          offset: pos,
          data: buf.toString('base64')
        });
        off = r.offset;
      }
    });
    const fin = await p.session.request('transfer.finish', { uploadId: begin.uploadId });
    if (fin.sha256 !== sha256) throw new LinkError('E_INTERNAL', 'sha256 mismatch after push');
    return { direction: 'push', peer, path: localPath, dest: fin.path, bytes: size, sha256, verified: true, resumed_from: resumedFrom };
  }

  _transferStat(params) {
    const file = resolveRemotePath(params.path, os.homedir());
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      throw new LinkError('E_OUTPUT_GONE', `not found: ${params.path}`);
    }
    if (!st.isFile()) throw new LinkError('E_INTERNAL', `not a file: ${params.path}`);
    return { exists: true, size: st.size, path: file };
  }

  async _transferPullServe(params, ctx) {
    const file = resolveRemotePath(params.path, os.homedir());
    if (!fs.existsSync(file)) throw new LinkError('E_OUTPUT_GONE', `not found: ${params.path}`);
    const st = fs.statSync(file);
    if (!st.isFile()) throw new LinkError('E_INTERNAL', `not a file: ${params.path}`);
    const { sha256 } = await sha256File(file);
    const offset = Math.max(0, Math.min(Number(params.offset) || 0, st.size));
    const sent = await streamFile(file, {
      offset,
      chunkSize: LIMITS.TRANSFER_CHUNK_BYTES,
      onChunk: async (buf) => {
        ctx.chunk?.('data', buf.toString('base64'));
      }
    });
    return { size: st.size, sha256, offset, bytes_sent: sent.bytesSent, chunks: sent.chunks };
  }

  _transferBegin(params) {
    const dest = resolveRemotePath(params.path, os.homedir());
    const size = Number(params.size) || 0;
    const sha256 = String(params.sha256 || '');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const part = `${dest}.dshlink-part`;
    const uploadId = sha256Buf(Buffer.from(`${dest}\0${size}\0${sha256}`)).slice(0, 16);
    let offset = 0;
    try {
      const st = fs.statSync(part);
      if (st.isFile() && st.size <= size) offset = st.size;
      else fs.rmSync(part, { force: true });
    } catch {}
    this.uploads.set(uploadId, { dest, part, size, sha256, offset });
    return { uploadId, offset };
  }

  _transferWrite(params) {
    const up = this.uploads.get(params.uploadId);
    if (!up) throw new LinkError('E_UNKNOWN_STATE', `upload ${params.uploadId} not found`);
    const buf = Buffer.from(String(params.data || ''), 'base64');
    const offset = Number(params.offset);
    if (offset !== up.offset) throw new LinkError('E_INTERNAL', `offset mismatch ${offset} != ${up.offset}`);
    writeAt(up.part, offset, buf);
    up.offset += buf.length;
    return { offset: up.offset };
  }

  async _transferFinish(params) {
    const up = this.uploads.get(params.uploadId);
    if (!up) throw new LinkError('E_UNKNOWN_STATE', `upload ${params.uploadId} not found`);
    const st = fs.statSync(up.part);
    const { sha256 } = await sha256File(up.part);
    if (st.size !== up.size || (up.sha256 && sha256 !== up.sha256)) {
      fs.rmSync(up.part, { force: true });
      this.uploads.delete(params.uploadId);
      throw new LinkError('E_INTERNAL', `sha256/size mismatch: got ${st.size} ${sha256}`);
    }
    fs.rmSync(up.dest, { force: true });
    fs.renameSync(up.part, up.dest);
    this.uploads.delete(params.uploadId);
    return { path: up.dest, bytes: st.size, sha256, verified: true };
  }

  /** 对端解绑时发来的撤销：删除本机对该设备的信任并断开，保证双方都失效 */
  _revokeFromPeer(ctx) {
    const fp = this._peerByCtx(ctx);
    if (fp) {
      this.trust.remove(fp);
      const p = this.peers.get(fp);
      this.peers.delete(fp);
      delete this.addresses[fp];
      this._saveAddresses();
      this._resetReconnect(fp);
      this.approval.revokeAll();
      this.saveTrust();
      // 先让本帧响应发出去，再断开，避免调用方只看到连接中断
      setImmediate(() => p?.session?.close('revoked'));
      return { revoked: fp };
    }
    return { revoked: null };
  }

  async _unpair(params) {
    const target = params.peer;
    const hit = Object.entries(this.trust.entries).find(([k, v]) => k === target || v.pub === target || v.fp === target);
    let removed = null;
    let peerRevoked = false;
    if (hit) {
      const [name] = hit;
      removed = name;
      const fp = hit[1].fp || name;
      const p = this.peers.get(fp) || this.peers.get(name);
      // 先通知对端一起撤销，再断开；对端不可达时仍在本机完成解绑
      if (p?.session && !p.session.closed) {
        try {
          const r = await p.session.request('unpair.revoke', {}, { timeoutMs: 3000 });
          peerRevoked = !!r?.revoked;
        } catch {}
      }
      this.trust.remove(name);
      p?.session?.close('unpaired');
      this.peers.delete(fp);
      this.peers.delete(name);
      delete this.addresses[fp];
      this._saveAddresses();
      this._resetReconnect(fp);
      this.saveTrust();
    }
    this.approval.revokeAll();
    return { unpair: removed, peer_revoked: peerRevoked };
  }

  stop() {
    this.stopped = true;
    this.running = false;
    for (const st of this.reconnectState.values()) if (st.timer) clearTimeout(st.timer);
    this.reconnectState.clear();
    this.discovery?.stop();
    this.discovery = null;
    this.jobs.stop();
    for (const p of this.peers.values()) p.session?.close('daemon stopping');
    this.server?.close();
    this.server = null;
    this.offers.clear();
  }
}
