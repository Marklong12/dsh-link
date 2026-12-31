/**
 * daemon：把传输层、执行层、护栏、落盘组装成可用服务。
 * 本轮覆盖 peer.list / exec / info / fs / unpair 与配对握手；job、transfer 留给 M3、M4。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { LinkError } from './errors.js';
import { LIMITS } from './protocol.js';
import { ApprovalGate } from './approval.js';
import { SpillStore } from './spill.js';
import { TrustStore, createIdentity, createPairOffer, checkPairCode } from './identity.js';
import { checkDanger } from './guard.js';
import { detectPlatform, probeCapabilities, runTier, tierCommand } from './exec/tiers.js';
import { ensureCert } from './transport/tls.js';
import { startServer, connect } from './transport/link.js';

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const nowMs = () => Date.now();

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
    this.device = opts.device || { name: os.hostname() };
    this.askApproval = opts.askApproval || (async () => false);
    this.offers = new Map(); // token → offer
    this.peers = new Map(); // fp → { session, device, fp }
    this.caps = null;
    this.server = null;
    this.port = 0;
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

  saveTrust() {
    const p = path.join(this.dir, 'trust.json');
    fs.writeFileSync(p, JSON.stringify(this.trust.entries, null, 2), { mode: 0o600 });
  }

  async capabilities(refresh = false) {
    if (!this.caps || refresh) {
      const { platform, caps } = await probeCapabilities({ platform: this.platform });
      this.platform = platform; // 把探测结果（bash 路径、su、sudoNopass、wsl）写回，后续 tierCommand 才能用
      this.caps = caps;
    }
    return this.caps;
  }

  /** 启动服务端，返回实际端口与二维码载荷所需信息 */
  async start({ host = '0.0.0.0', port = 0 } = {}) {
    const tls = await ensureCert(path.join(this.dir, 'tls'));
    this.certFp = tls.fp;
    this.server = await startServer({
      identity: this.identity,
      trust: this.trust,
      tls,
      host,
      port,
      device: { ...this.device, platform: this.platform.kind },
      authorize: (hello, ctx) => this._authorize(hello, ctx),
      onRequest: (method, params, ctx) => this._handleRequest(method, params, ctx),
      log: this.log
    });
    this.port = this.server.port;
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
    const pair = token ? { mode: 'token', token } : code ? { mode: 'code', code } : null;
    const session = await connect({
      url: `wss://${host}:${port}`,
      identity: this.identity,
      trust: this.trust,
      expectedFp,
      pair,
      device: { ...this.device, platform: this.platform.kind },
      onRequest: (method, params, ctx) => this._handleRequest(method, params, ctx)
    });
    const fp = session.peer.fp;
    this.peers.set(fp, { session, device: session.peer.device || {}, fp });
    this.saveTrust();
    return { fp, device: session.peer.device };
  }

  listPeers() {
    return {
      self: {
        name: this.device.name,
        fp: this.identity.fp,
        platform: this.platform.kind,
        root_kind: this.platform.root_kind,
        tiers: this.caps?.tiers || null,
        approval: this.approval.snapshot()
      },
      peers: [...this.peers.values()].map((p) => ({
        fp: p.fp,
        name: p.device?.name || 'unknown',
        platform: p.device?.platform || 'unknown',
        online: !!p.session && !p.session.closed
      }))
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
    const peer = params.peer;
    if (method === 'exec' || method === 'fs' || method === 'info') {
      if (!peer || peer === 'self') return this._handleRequest(method, params, { self: true });
      const p = this._peerBySpec(peer);
      return p.session.request(method, { ...params, peer: undefined }, { timeoutMs: params.rpcTimeoutMs });
    }
    return this._handleRequest(method, params, ctx);
  }

  async _handleRequest(method, params, ctx = {}) {
    switch (method) {
      case 'peer.list':
        return this.listPeers();
      case 'exec':
        return this._exec(params, ctx);
      case 'fs':
        return this._fs(params, ctx);
      case 'info':
        return this._info(params, ctx);
      case 'unpair':
        return this._unpair(params);
      default:
        throw new LinkError('E_INTERNAL', `unknown method ${method}`);
    }
  }

  async _exec(params, ctx = {}) {
    const { shell = 'shell', cmd, cwd, timeoutMs = LIMITS.DEFAULT_TIMEOUT_MS, bg = false } = params;
    if (typeof cmd !== 'string' || !cmd.trim()) throw new LinkError('E_INTERNAL', 'cmd is required');
    if (bg) throw new LinkError('E_INTERNAL', 'bg job 将在 M4 提供');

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

    const t0 = nowMs();
    const res = await runTier({
      platform: this.platform,
      tier: shell,
      cmd,
      cwd,
      timeoutMs,
      keepAll: true
    });
    let outputId;
    if (res.truncated) {
      const full = (res.fullStdout || '') + (res.fullStderr ? `\n[stderr]\n${res.fullStderr}` : '');
      const meta = this.spill.put(full, { cmd, tier: shell, truncatedAt: LIMITS.OUT_MAX_BYTES });
      outputId = meta.id;
    }
    if (/avc:\s*denied/i.test(res.stderr) ) {
      // 保留原输出，同时把归类交给调用方判断
      res.selinuxDenied = true;
    }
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
      ...(res.truncated ? { note: '输出可能含凭据' } : {})
    };
  }

  _peerByCtx(ctx) {
    for (const p of this.peers.values()) if (p.session === ctx.session) return p.fp;
    return 'unknown';
  }

  async _info(params, ctx = {}) {
    const want = params.sections || 'core';
    const list = want === 'all' ? ['core', 'props', 'storage', 'packages', 'processes', 'ports', 'security'] : String(want).split(',').map((s) => s.trim()).filter(Boolean);
    const shell = params.shell || (this.platform.kind === 'linux' || this.platform.kind === 'darwin' || this.platform.kind === 'win32' ? 'linux' : 'shell');
    const gather = async (cmd) => {
      try {
        const r = await runTier({ platform: this.platform, tier: shell, cmd, timeoutMs: 8000 });
        return r.stdout.trim();
      } catch {
        return '';
      }
    };
    const built = {};
    for (const s of list) {
      let text = '';
      if (s === 'core') {
        if (this.platform.kind.startsWith('android')) {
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
    }
    return {
      sections: built,
      root_kind: this.platform.root_kind,
      platform: this.platform.kind,
      note: 'sections 按节截断 32KB，总和受 256KB 限制'
    };
  }

  async _fs(params, ctx = {}) {
    const { kind, path: p, pattern, shell } = params;
    const tier = shell || (this.platform.isDesktop ? 'shell' : 'shell');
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

  _unpair(params) {
    const target = params.peer;
    const hit = Object.entries(this.trust.entries).find(([k, v]) => k === target || v.pub === target || v.fp === target);
    let removed = null;
    if (hit) {
      const [name] = hit;
      removed = name;
      this.trust.remove(name);
      const p = this.peers.get(name);
      p?.session?.close('unpaired');
      this.peers.delete(name);
      this.saveTrust();
    }
    this.approval.revokeAll();
    return { unpair: removed };
  }

  stop() {
    for (const p of this.peers.values()) p.session?.close('daemon stopping');
    this.server?.close();
  }
}
