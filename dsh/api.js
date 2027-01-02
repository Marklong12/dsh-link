/**
 * dsh-link 插件页面的宿主控制器：把 daemon 的开关、配对码/二维码、局域网发现、
 * 扫码/输码配对与解绑收成一组可测试的方法；dsh/index.js 只做 Cordis 接线。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Daemon } from '../src/daemon.js';
import { browse } from '../src/discovery.js';
import { parsePairPayload } from '../src/identity.js';
import { bestLanIp, lanIPv4s } from '../src/net.js';
import { qrSvg } from '../src/qr.js';

const tag = (code, message) => Object.assign(new Error(message), { code });

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export class LinkPanel {
  constructor({ dir, name, log = () => {}, daemon } = {}) {
    this.log = log;
    this.dir = dir || path.join(os.homedir(), '.dsh-link');
    this.daemon =
      daemon ||
      new Daemon({
        dir: this.dir,
        device: { name: name || os.hostname() },
        // 插件页面没有逐条命令的确认弹窗，root 与灾难命令默认拒绝
        askApproval: async () => false,
        log: (m) => this.log(m)
      });
    this.ip = bestLanIp();
    this.offer = null;
  }

  /** 命令行 `dsh-link up` 起的后台实例（同状态目录）会与本页冲突，提前提示 */
  externalDaemon() {
    if (this.daemon.running) return null;
    try {
      const st = JSON.parse(fs.readFileSync(path.join(this.daemon.dir, 'daemon.json'), 'utf8'));
      if (st?.pid && st.pid !== process.pid && pidAlive(st.pid)) {
        return { pid: st.pid, port: st.port, fp: st.fp || null };
      }
    } catch {}
    return null;
  }

  async currentOffer() {
    const d = this.daemon;
    if (!d.running) return null;
    let o = this.offer;
    if (!o || Date.now() > o.expiresAt || !d.offers.has(o.token)) {
      o = await d.createOffer({ ip: this.ip || bestLanIp() });
      o.qrSvg = await qrSvg(o.payload);
      this.offer = o;
    }
    return o;
  }

  async state() {
    const d = this.daemon;
    const offer = await this.currentOffer();
    const listed = d.listPeers();
    const online = new Map((listed.peers || []).map((p) => [p.fp, p]));
    const trusted = (listed.trusted || [])
      .filter((t) => t.fp !== d.identity.fp)
      .map((t) => {
      const p = online.get(t.fp);
      const addr = d.addresses?.[t.fp];
      return {
        fp: t.fp,
        name: p?.name || addr?.name || t.name || 'unknown',
        via: t.via || null,
        online: !!p?.online,
        address: p?.address || (addr ? `${addr.host}:${addr.port}` : null),
        platform: p?.platform || null
      };
    });
    return {
      ok: true,
      running: !!d.running,
      port: d.running ? d.port : null,
      fp: d.identity.fp,
      cert_fp: d.certFp || null,
      device: d.device?.name || os.hostname(),
      platform: d.platform?.kind || process.platform,
      discovery: !!d.discovery,
      ip: this.ip,
      local_ips: lanIPv4s().map((i) => i.ip),
      offer: offer
        ? { code: offer.code, payload: offer.payload, expires_at: offer.expiresAt, qr_svg: offer.qrSvg }
        : null,
      trusted,
      online_count: trusted.filter((t) => t.online).length,
      external: this.externalDaemon()
    };
  }

  async start({ port = 47820, name, ip, discovery = true } = {}) {
    const d = this.daemon;
    const ext = this.externalDaemon();
    if (ext) {
      throw tag(
        'E_EXTERNAL_DAEMON',
        `检测到命令行后台实例（pid ${ext.pid}，端口 ${ext.port}），先执行 dsh-link down 再在页面开启`
      );
    }
    if (d.running) return this.state();
    if (name) d.device = { ...d.device, name };
    if (ip) this.ip = ip;
    else if (!this.ip) this.ip = bestLanIp();
    const wanted = Number.isFinite(Number(port)) ? Number(port) : 47820;
    try {
      await d.start({ host: '0.0.0.0', port: wanted, discovery });
    } catch (e) {
      if (wanted !== 0 && (e?.code === 'EADDRINUSE' || /EADDRINUSE|address already in use/i.test(String(e?.message || e)))) {
        await d.start({ host: '0.0.0.0', port: 0, discovery });
      } else {
        throw e;
      }
    }
    this.offer = null;
    return this.state();
  }

  async stop() {
    this.daemon.stop();
    this.offer = null;
    return this.state();
  }

  async refresh({ ip } = {}) {
    const d = this.daemon;
    if (!d.running) throw tag('E_NOT_RUNNING', '本机直连还没开启');
    if (ip) this.ip = ip;
    const o = await d.createOffer({ ip: this.ip || bestLanIp() });
    o.qrSvg = await qrSvg(o.payload);
    this.offer = o;
    return this.state();
  }

  async discover({ timeoutMs = 1500 } = {}) {
    const found = await browse({ timeoutMs: Math.max(300, Math.min(5000, Number(timeoutMs) || 1500)) });
    const self = this.daemon.identity.fp;
    return { ok: true, peers: found.filter((p) => p.fp !== self) };
  }

  async pair(input = {}) {
    const d = this.daemon;
    let { payload, host, port = 47820, code = null, pick = null, timeoutMs = 1500 } = input;
    let token = null;
    let expectedFp = input.fp || null;
    if (payload) {
      const parsed = parsePairPayload(payload);
      if (!parsed) throw tag('E_USAGE', '无法解析配对载荷');
      host = parsed.ip;
      port = parsed.port;
      token = parsed.token;
      expectedFp = parsed.fp;
    }
    if (!host) {
      const found = (await browse({ timeoutMs: Math.max(300, Math.min(5000, Number(timeoutMs) || 1500)) })).filter(
        (p) => p.fp !== d.identity.fp
      );
      if (!found.length) throw tag('E_DISCOVERY_EMPTY', '局域网没发现开启服务的设备，确认对方已开启直连');
      let chosen = null;
      if (pick !== null && pick !== undefined && pick !== '') {
        const n = Number(pick);
        chosen = Number.isInteger(n) && n >= 1 ? found[n - 1] : found.find((p) => p.name === pick || p.fp === pick);
        if (!chosen) throw tag('E_USAGE', `没找到序号/名称 ${pick} 对应的设备`);
      } else if (found.length === 1) {
        chosen = found[0];
      } else {
        throw tag(
          'E_USAGE',
          `发现 ${found.length} 台设备，请先选择：` + found.map((p, i) => `${i + 1}. ${p.name} ${p.address}:${p.port}`).join('；')
        );
      }
      host = chosen.address;
      port = chosen.port;
      expectedFp = expectedFp || chosen.fp;
      if (!code) throw tag('E_USAGE', '请输入对方屏幕上显示的 6 位配对码');
    }
    if (code && !/^\d{6}$/.test(String(code))) throw tag('E_USAGE', '配对码应为 6 位数字');
    const res = await d.connectTo({ host, port, code, token, expectedFp });
    return {
      ok: true,
      paired: true,
      peer: { fp: res.fp, name: res.device?.name || 'unknown', address: `${host}:${port}` },
      state: await this.state()
    };
  }

  async unpair({ peer } = {}) {
    if (!peer) throw tag('E_USAGE', '缺少 peer（指纹或名称）');
    const r = await this.daemon._unpair({ peer });
    return { ok: true, result: r, state: await this.state() };
  }

  dispose() {
    try {
      this.offer = null;
      this.daemon.stop();
    } catch {}
  }
}
