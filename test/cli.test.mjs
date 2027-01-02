import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(root, 'bin', 'dsh-link.js');
const execFileP = promisify(execFile);
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const run = async (...args) => {
  const { stdout, stderr } = await execFileP(process.execPath, [BIN, ...args], {
    env: { ...process.env },
    timeout: 30_000
  });
  return { stdout, stderr };
};

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('CLI：up 后台启动、code 输出 JSON + 二维码图片、pair --payload、exec、用后配对码轮换、down', async (t) => {
  const dir = tmp('dsh-up-');
  const clientDir = tmp('dsh-cli-');
  const port = await freePort();
  t.after(async () => {
    try {
      await run('down', '--dir', dir);
    } catch {}
  });

  const up = await run('up', '--dir', dir, '--port', String(port), '--name', 'cli-host', '--ip', '127.0.0.1', '--no-discovery', '--json');
  const started = JSON.parse(up.stdout);
  assert.equal(started.daemon.port, port);
  assert.match(started.offer.code, /^\d{6}$/);
  assert.match(started.offer.payload, new RegExp(`^dshlink://127\\.0\\.0\\.1:${port}\\?t=`));
  assert.ok(started.qr_png && fs.existsSync(started.qr_png));
  assert.ok(fs.statSync(started.qr_png).size > 1000);
  assert.deepEqual(fs.readFileSync(started.qr_png).subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const st = JSON.parse((await run('status', '--dir', dir, '--json')).stdout);
  assert.equal(st.running, true);
  assert.equal(st.port, port);
  assert.equal(st.discovery, false);

  const paired = await run('pair', '--payload', started.offer.payload, '--dir', clientDir);
  assert.match(paired.stdout, /已配对: cli-host/);

  const ex = await run('exec', `127.0.0.1:${port}`, '--dir', clientDir, '--cmd', 'echo from-cli');
  assert.match(ex.stdout, /from-cli/);

  // 配对码一次性：用掉后后台自动轮换
  let rotated = null;
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    const cur = JSON.parse((await run('code', '--dir', dir, '--json')).stdout);
    if (cur.offer.token !== started.offer.token) {
      rotated = cur;
      break;
    }
  }
  assert.ok(rotated, '配对码用后应自动轮换');
  assert.notEqual(rotated.offer.code, started.offer.code);

  const down = await run('down', '--dir', dir);
  assert.match(down.stdout, /已停止后台 daemon/);
  const after = JSON.parse((await run('status', '--dir', dir, '--json')).stdout);
  assert.equal(after.running, false);
  await assert.rejects(run('code', '--dir', dir, '--no-qr'), (e) => /E_NOT_RUNNING/.test(String(e.stderr || e.message)));
});

test('CLI：pair --scan 通过局域网发现按名称选设备并配对', async (t) => {
  const dir = tmp('dsh-scan-host-');
  const clientDir = tmp('dsh-scan-client-');
  const port = await freePort();
  const name = `scan-host-${process.pid}`;
  t.after(async () => {
    try {
      await run('down', '--dir', dir);
    } catch {}
  });

  await run('up', '--dir', dir, '--port', String(port), '--name', name, '--ip', '127.0.0.1', '--json');
  const found = JSON.parse((await run('discover', '--timeout', '1200')).stdout);
  if (!found.some((f) => f.name === name)) {
    t.skip('当前环境组播不可用，跳过扫描配对用例');
    return;
  }
  const cur = JSON.parse((await run('code', '--dir', dir, '--json')).stdout);
  const res = await run('pair', '--scan', '--timeout', '1200', '--pick', name, '--code', cur.offer.code, '--dir', clientDir);
  assert.match(res.stdout, new RegExp(`已配对: ${name}`));
  const ex = await run('exec', `127.0.0.1:${port}`, '--dir', clientDir, '--cmd', 'echo scan-paired');
  assert.match(ex.stdout, /scan-paired/);
});
