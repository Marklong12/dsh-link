/**
 * 身份、会话密钥与配对材料（方案第二章第三节、第五章）。
 * - 长期身份：ed25519，指纹用于 pin 与二维码 fp
 * - 握手：临时 X25519 + HKDF 派生双向会话密钥，AES-256-GCM 加密帧
 * - 配对：6 位码一次性、5 分钟 TTL；二维码带 ip:port、token、fp；手输路径走 TOFU
 */
import crypto from 'node:crypto';
import { LinkError } from './errors.js';
import { LIMITS, DEFAULT_PORT } from './protocol.js';

export function createIdentity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const priv = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  return { pub, priv, fp: fingerprint(pub) };
}

export function fingerprint(pubB64) {
  const h = crypto.createHash('sha256').update(Buffer.from(pubB64, 'base64')).digest('hex').slice(0, 16);
  return h.match(/.{4}/g).join('-');
}

export function sign(privB64, msg) {
  const key = crypto.createPrivateKey({ key: Buffer.from(privB64, 'base64'), format: 'der', type: 'pkcs8' });
  return crypto.sign(null, Buffer.from(msg), key).toString('base64');
}

export function verify(pubB64, msg, sigB64) {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(pubB64, 'base64'), format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(msg), key, Buffer.from(sigB64, 'base64'));
  } catch {
    return false;
  }
}

export function makeEphemeral() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return {
    pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey,
    shared(peerPubB64) {
      const peer = crypto.createPublicKey({ key: Buffer.from(peerPubB64, 'base64'), format: 'der', type: 'spki' });
      return crypto.diffieHellman({ privateKey, publicKey: peer });
    }
  };
}

/** 由共享秘密派生双向密钥，role 决定 c2s/s2c 方向 */
export function deriveSession(shared, saltHex, role) {
  const salt = Buffer.from(saltHex, 'hex');
  const k = (info) => crypto.hkdfSync('sha256', shared, salt, info, 32);
  const a = Buffer.from(k('dshlink:c2s'));
  const b = Buffer.from(k('dshlink:s2c'));
  return role === 'server' ? { send: b, recv: a } : { send: a, recv: b };
}

export function seal(key, obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const buf = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), buf]).toString('base64');
}

export function open(key, b64) {
  const raw = Buffer.from(b64, 'base64');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const body = raw.subarray(28);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  const txt = Buffer.concat([d.update(body), d.final()]).toString('utf8');
  return JSON.parse(txt);
}

/** 生成 6 位配对码与二维码载荷；一次性、5 分钟有效 */
export function createPairOffer({ ip, port = DEFAULT_PORT, identity, now = Date.now(), ttlMs = LIMITS.PAIR_TTL_MS }) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const token = crypto.randomBytes(16).toString('hex');
  const expiresAt = now + ttlMs;
  const payload = `dshlink://${ip}:${port}?t=${token}&fp=${encodeURIComponent(identity.fp)}`;
  return { code, token, expiresAt, fp: identity.fp, payload };
}

/** 配对码校验：过期给 E_PAIR_EXPIRED，错码给 E_PAIR_EXPIRED（不区分，且一次性作废由调用方消费） */
export function checkPairCode(offer, code, now = Date.now()) {
  if (!offer) throw new LinkError('E_PAIR_EXPIRED', 'no active offer');
  if (now > offer.expiresAt) throw new LinkError('E_PAIR_EXPIRED', 'expired');
  if (String(code) !== offer.code) throw new LinkError('E_PAIR_EXPIRED', 'code mismatch');
  return true;
}

/** 信任库：首次配对写入，之后每次连接校验指纹（扫码为带外 pin，手输为 TOFU） */
export class TrustStore {
  constructor(entries = {}) {
    this.entries = entries; // key: deviceId 或 host:port 归一化名; value: {name, pub, fp, via}
  }
  pin(name, pub, via = 'manual') {
    const fp = fingerprint(pub);
    const old = this.entries[name];
    if (old && old.fp !== fp) {
      throw new LinkError('E_PAIR_EXPIRED', 'fingerprint changed, refuse to trust');
    }
    this.entries[name] = { name, pub, fp, via };
    return this.entries[name];
  }
  verify(name, pub) {
    const e = this.entries[name];
    if (!e) return false;
    return e.fp === fingerprint(pub);
  }
  remove(name) {
    delete this.entries[name];
  }
  list() {
    return Object.values(this.entries);
  }
}

/** 解析配对二维码载荷 dshlink://ip:port?t=token&fp=fp */
export function parsePairPayload(payload) {
  try {
    const u = new URL(String(payload).trim());
    if (u.protocol !== 'dshlink:') return null;
    return {
      ip: u.hostname,
      port: Number(u.port || DEFAULT_PORT),
      token: u.searchParams.get('t') || null,
      fp: u.searchParams.get('fp') || null
    };
  } catch {
    return null;
  }
}
