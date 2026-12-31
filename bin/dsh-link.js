#!/usr/bin/env node
/**
 * dsh-link CLI（当前阶段：M0 探测与能力表；serve/pair/exec 在 M1、M2 接入）
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectPlatform, probeCapabilities } from '../src/exec/tiers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [cmd, ...rest] = process.argv.slice(2);

function usage() {
  console.log(`dsh-link <命令>

  probe [--json] [--bg-wait 5] [--no-su]   运行 M0 的 10 项探测
  caps                                      打印本机能力表（JSON）
  version                                   打印版本
`);
}

if (!cmd || cmd === '-h' || cmd === '--help') {
  usage();
  process.exit(0);
}

if (cmd === 'version' || cmd === '--version') {
  console.log('dsh-link 0.4.0');
  process.exit(0);
}

if (cmd === 'probe') {
  const child = spawn(process.execPath, [path.join(root, 'scripts', 'probe.mjs'), ...rest], { stdio: 'inherit' });
  child.on('close', (code) => process.exit(code ?? 0));
} else if (cmd === 'caps') {
  const platform = detectPlatform();
  const { caps } = await probeCapabilities({ platform });
  console.log(JSON.stringify(caps, null, 2));
} else {
  console.error(`未知命令：${cmd}\n`);
  usage();
  process.exit(1);
}
