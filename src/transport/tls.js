/**
 * 自签证书：首次运行生成并落盘，指纹用于配对时 pin。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import selfsigned from 'selfsigned';

export function certFingerprint(certPemOrRaw) {
  const raw = Buffer.isBuffer(certPemOrRaw)
    ? certPemOrRaw
    : Buffer.from(
        String(certPemOrRaw)
          .replace(/-----BEGIN CERTIFICATE-----/, '')
          .replace(/-----END CERTIFICATE-----/, '')
          .replace(/\s+/g, ''),
        'base64'
      );
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16).match(/.{4}/g).join('-');
}

export async function ensureCert(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    const key = fs.readFileSync(keyPath, 'utf8');
    const cert = fs.readFileSync(certPath, 'utf8');
    return { key, cert, fp: certFingerprint(cert) };
  }
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'dsh-link' }], {
    days: 3650,
    keySize: 2048,
    algorithm: 'sha256'
  });
  fs.writeFileSync(keyPath, pems.private, { mode: 0o600 });
  fs.writeFileSync(certPath, pems.cert, { mode: 0o644 });
  return { key: pems.private, cert: pems.cert, fp: certFingerprint(pems.cert) };
}
