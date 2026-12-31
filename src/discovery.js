/**
 * 局域网发现（方案第二章第三节：mDNS 只作为“发现对端 IP”的辅助，不是必需条件）。
 * 自用内网下不引入 mDNS 依赖，用同一组播地址 224.0.0.251:5353 交换一条 JSON：
 *   查询：DSHLINK?|<fp>
 *   应答：DSHLINK!|{"name","fp","port","platform"}
 * 发现结果只用于提示“对端在线，可输入 6 位码配对”，信任仍由二维码 fp 或 TOFU 建立。
 */
import dgram from 'node:dgram';
import os from 'node:os';

export const GROUP = '224.0.0.251';
export const PORT = 5353;
const Q_PREFIX = 'DSHLINK?|';
const A_PREFIX = 'DSHLINK!|';

export function encodeQuery(fp = '') {
  return Buffer.from(Q_PREFIX + fp, 'utf8');
}

export function encodeAnswer({ name, fp, port, platform = '' }) {
  return Buffer.from(A_PREFIX + JSON.stringify({ name, fp, port, platform }), 'utf8');
}

/** 解析报文；只接受本协议前缀，返回 {type:'query'|'answer', ...} 或 null */
export function parsePacket(buf) {
  const s = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
  if (s.startsWith(Q_PREFIX)) return { type: 'query', fp: s.slice(Q_PREFIX.length) };
  if (s.startsWith(A_PREFIX)) {
    try {
      const o = JSON.parse(s.slice(A_PREFIX.length));
      if (!o || typeof o.fp !== 'string' || typeof o.port !== 'number') return null;
      return {
        type: 'answer',
        name: String(o.name || 'unknown'),
        fp: o.fp,
        port: o.port,
        platform: String(o.platform || '')
      };
    } catch {
      return null;
    }
  }
  return null;
}

function localIPv4() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

/**
 * 广播自己的存在并应答查询。返回 { stop }。
 * 找不到组播网卡或系统不允许时静默降级，不影响主流程。
 */
export function announce({ name, fp, getPort, platform = '', intervalMs = 5000, log = () => {} } = {}) {
  let sock;
  let timer;
  try {
    sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', (e) => {
      log(`discovery disabled: ${e.message}`);
      try { sock.close(); } catch {}
    });
    sock.on('message', (msg, rinfo) => {
      const p = parsePacket(msg);
      if (!p) return;
      if (p.type === 'query' && p.fp !== fp) {
        const port = getPort?.();
        if (port) send(sock, encodeAnswer({ name, fp, port, platform }), rinfo.port, rinfo.address);
      }
    });
    sock.bind(PORT, () => {
      try {
        sock.addMembership(GROUP);
        sock.setMulticastTTL(1);
        sock.setMulticastLoopback(true);
      } catch (e) {
        log(`discovery multicast unavailable: ${e.message}`);
      }
      const beat = () => {
        const port = getPort?.();
        if (port) send(sock, encodeAnswer({ name, fp, port, platform }), PORT, GROUP);
      };
      beat();
      timer = setInterval(beat, intervalMs);
      timer.unref?.();
    });
  } catch (e) {
    log(`discovery unavailable: ${e.message}`);
  }
  return {
    stop() {
      clearInterval(timer);
      try { sock?.close(); } catch {}
    }
  };
}

function send(sock, buf, port, addr) {
  try {
    sock.send(buf, 0, buf.length, port, addr, () => {});
  } catch {}
}

/** 主动查询，timeoutMs 内收集应答，按 fp 去重 */
export function browse({ timeoutMs = 1200, fp = '' } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    let sock;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock?.close(); } catch {}
      resolve([...found.values()]);
    };
    const timer = setTimeout(finish, timeoutMs);
    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', finish);
      sock.on('message', (msg, rinfo) => {
        const p = parsePacket(msg);
        if (p?.type !== 'answer') return;
        if (p.fp === fp) return;
        found.set(p.fp, { ...p, address: rinfo.address });
      });
      sock.bind(() => {
        try {
          sock.setMulticastTTL(1);
          sock.setMulticastLoopback(true);
          send(sock, encodeQuery(fp), PORT, GROUP);
        } catch {
          finish();
        }
      });
    } catch {
      finish();
    }
  });
}

export const __test__ = { localIPv4 };
