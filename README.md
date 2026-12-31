# dsh-link

DSH 内网双端调试插件：**配对即直连**。电脑与手机（已 root）各装一份，内网配对一次，之后两端共用一条加密双工连接，互为调试目标；手机既能被电脑调，也能自己调自己（`peer=self` 走 root 档）。

设计文档见 [docs/设计方案-v0.4.md](docs/设计方案-v0.4.md)。

## 当前进度

| 阶段 | 状态 | 内容 |
|---|---|---|
| M0 环境验证 | 脚本就绪，待手机端实跑 | 10 项探测脚本、能力表、可复用的核心模块 |
| G0 方案冻结 | 待 M0 结论 | 是否需要走 adb 代理 |
| M1 配对与双工连接 | 基本可用 | 6 位码 / token 配对、证书与公钥 pin、X25519 + HKDF + AES-256-GCM、WSS、双向调用、stream chunk、心跳与断线回调 |
| M2 执行层与护栏 | 最小闭环 | 手机三档与桌面映射、root 30 分钟窗口、灾难命令确认、`exec` / `fs` / `info` / `peer.list` / `unpair` |
| M3–M6 | 未开始 | 文件传输与断点续传、后台任务 job、幂等与去重、mDNS 与自动重连、压测、打包 |

M0 已完成的部分（本仓库当前可运行）：

- `src/guard.js`：灾难命令匹配，含复合命令拆分与 `sh -c` / `su -c` 内层递归
- `src/spill.js`：输出落盘，256 KB 截断后原文可拉取，200 MB 配额、24 h TTL、LRU
- `src/identity.js`：ed25519 身份与指纹、X25519 ECDH + HKDF 会话密钥、AES-256-GCM 封装、6 位码 / 二维码载荷、TOFU 信任库
- `src/approval.js`：root 档 30 分钟固定窗口（不随使用续期，锁屏不可确认，`self` 无旁路）
- `src/protocol.js`、`src/errors.js`：协议常量、帧构造、15 个错误码
- `src/exec/tiers.js`：平台识别、三档能力表、带超时与进程组终止的执行器
- `scripts/probe.mjs`：M0 的 10 项探测
- `src/transport/link.js`：WSS 服务端/客户端、握手（X25519 + ed25519 签名证明）、加密帧、req/res/chunk 多路复用、心跳
- `src/transport/tls.js`：自签证书生成与指纹 pin
- `src/daemon.js`：把传输、执行、护栏、落盘组装成 daemon，提供 `exec` / `fs` / `info` / `peer.list` / `unpair`
- `bin/dsh-link.js`：CLI（serve / pair / exec / self / peers / probe / caps）

## 用法

```bash
# 在手机内置 Linux 与电脑端各跑一次，产出能力矩阵
node scripts/probe.mjs
node scripts/probe.mjs --json          # 机器可读
node scripts/probe.mjs --no-su         # 先跳过 su 探测（避免弹 Magisk 授权）
node scripts/probe.mjs --bg-wait 5     # 后台存活观察秒数，默认 5

# 只看本机能力表
node bin/dsh-link.js caps

# 两个终端联调（同一台机器上也可以跑通）
node bin/dsh-link.js serve --port 47820 --name pc
# 另一端：
node bin/dsh-link.js exec 192.168.1.10:47820 --code 123456 --cmd "echo hi"
node bin/dsh-link.js exec 192.168.1.10:47820 --cmd "echo 已信任免码"
node bin/dsh-link.js exec 192.168.1.10:47820 --tier root --cmd id   # 桌面远程 root 必被拒
node bin/dsh-link.js self --cmd "id" --tier root --yes              # 本机 self
node bin/dsh-link.js peers                                          # 信任库

# 测试
npm test
```

## 目录结构

```
bin/dsh-link.js        CLI 入口（probe / caps）
scripts/probe.mjs      M0 十项探测
src/errors.js          错误码表（E_APPROVAL_DENIED … E_PROTOCOL_MISMATCH）
src/protocol.js        协议版本、限制常量、帧
src/guard.js           灾难命令匹配
src/spill.js           输出落盘仓库
src/identity.js        身份 / 会话密钥 / 配对材料 / 信任库
src/approval.js        root 授权窗口
src/exec/tiers.js      平台映射与执行器
src/transport/link.js  WSS + 加密帧 + 多路复用
src/transport/tls.js   自签证书与指纹
src/daemon.js          daemon 与工具分发
test/*.test.mjs        node:test 用例（39 条）
docs/                  设计方案与配图
```

## M0 在手机上的跑法

把仓库放到 DSH Go 的内置 Linux 里（或 `git clone`），执行：

```bash
node scripts/probe.mjs --json > /sdcard/dshlink-probe.json
```

把输出贴回即可确定三件事：proot 里能不能拿到 Magisk 的 `su`（决定 root 通道，或者转电脑端 adb 代理）、后台与锁屏下能否保活、以及插件在 DSH Go 里的加载方式。

## 设计要点

- **双向对等**：没有主从；电脑调手机、手机调电脑、手机调自己走同一套工具与同一条代码路径
- **`peer=self`**：本机调用，不经网络；但 root 档同样要过审批窗口，没有免确认通道
- **两套根目录**：`linux` 档看 proot 根，`shell` / `root` 档看 Android 真实根，结果都带 `root_kind` 与真实 `cwd`
- **护栏三条**：灾难命令逐次确认、root 档一次授权 30 分钟固定窗口、输出截断落盘
- **自用定位**：不做分类器、白名单、脱敏、SAS、锁定限速与审计，只留一行式排错日志（待 M2 接入）
- **无界面即拒绝**：CLI 在非交互终端下不弹确认，root 与灾难命令直接 `E_APPROVAL_DENIED`
