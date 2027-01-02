/**
 * 配对二维码渲染。
 * - 终端：UTF-8 半块 + ANSI 白底黑码，默认终端直接可扫
 * - 文件：PNG，便于宿主（DSH Go）聊天里直接展示或点开
 */
import fs from 'node:fs';
import QRCode from 'qrcode';

export async function qrTerminal(text, opts = {}) {
  return QRCode.toString(String(text), {
    type: 'terminal',
    small: true,
    errorCorrectionLevel: 'M',
    margin: 1,
    ...opts
  });
}

export async function qrPng(text, file, opts = {}) {
  await QRCode.toFile(file, String(text), {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 480,
    ...opts
  });
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
  return file;
}

export async function qrSvg(text, opts = {}) {
  return QRCode.toString(String(text), { type: 'svg', errorCorrectionLevel: 'M', margin: 2, ...opts });
}
