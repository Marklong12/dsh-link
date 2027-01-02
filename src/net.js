/**
 * 局域网地址选择：二维码载荷里的 IP 必须是对端能路由到的那个网卡。
 * 容器 / 虚拟机 / VPN 的虚拟网卡常常排在物理网卡前面，这里按访问性排序并降权。
 */
import os from 'node:os';

const VIRTUAL = /^(docker|br-|veth|virbr|vmnet|vboxnet|tun|tap|utun|tailscale|zt|wg|lo)/i;

function isPrivate(ip) {
  const [a, b] = ip.split('.').map(Number);
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/** 返回 [{name, ip, score}]，分数越高越适合写进配对载荷 */
export function lanIPv4s() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      let score = 0;
      if (isPrivate(ni.address)) score += 10;
      if (!VIRTUAL.test(name)) score += 20;
      if (/^(en|eth|wlan|wi-?fi|rmnet|swlan)/i.test(name)) score += 5;
      if (ni.address.startsWith('169.254.')) score -= 15;
      out.push({ name, ip: ni.address, score });
    }
  }
  return out.sort((x, y) => y.score - x.score);
}

/** 最合适的本机局域网 IP；没有可用网卡时退回 127.0.0.1 */
export function bestLanIp() {
  return lanIPv4s()[0]?.ip || '127.0.0.1';
}
