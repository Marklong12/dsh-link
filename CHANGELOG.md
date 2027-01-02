# 变更记录

## 0.6.0（体面配对与开关）

### 新增

- **扫码配对**：引入 `qrcode` 依赖，`serve` / `up` / `code` 在终端直接打印 UTF-8 二维码，同时写 `pair-qr.png`（480px、600 权限）；`peer_pair_offer` / `peer_link` 返回 `qr_png` 路径。
- **局域网发现与扫描配对**：`serve` / `up` 默认开启 UDP 组播发现（`--no-discovery` 关闭）；`dsh-link pair --scan [--pick]` 扫描附近设备并直接配对（TTY 下可交互选设备、输 6 位码）；`pair` 不再强制先手输 IP。
- **后台开关**：`dsh-link up | on` 后台常驻并输出配对码/二维码；`down | off` 停止；`code` 查看/轮换当前码；`status` 看运行状态。状态文件 `daemon.json` / `offer.json` / `pair-qr.png` / `daemon.log`；配对码用掉或过期 1 秒内自动轮换。
- **DSH 工具**：新增 `peer_link`（on / off / status，开局即返回配对码、载荷与二维码图片）与 `peer_discover`（局域网扫描）；`peer_pair_offer` 在监听未开时自动拉起并返回 `qr_png`；`peer_pair_accept` 支持只给 `code` 自动局域网发现（`pick` 选设备）。工具从 9 个增到 11 个。
- **多网卡地址选择**：`src/net.js` 对网卡排序（物理网卡、私网地址优先，容器 / 虚拟网卡降权），`serve/up` 支持 `--ip` 覆盖。

### 变更

- `Daemon.stop()` 清空离线 offer 与 server 引用，可重复 `start/stop`（支持同一进程内开关）；新增 `running` 状态。
- CLI 新增友好错误码：`E_NOT_RUNNING`、`E_START_FAILED`、`E_DISCOVERY_EMPTY`、`E_USAGE`。

### 测试

- `test/cli.test.mjs`：`up` 后台启动 / `status` / `code --json` + PNG 头校验 / `pair --payload` / `exec` / 用后配对码轮换 / `down`，以及 `pair --scan` 发现配对。
- `test/plugin.test.mjs`：`peer_link` 开关与二维码、`peer_pair_offer` 自启动、`peer_pair_accept` 手输码。
- 全部 **74 条** 通过。

## 0.5.1（Android 真机验证与修复）

### 真机验证

- 在 Android 11（redroid，AOSP userdebug，x86_64）上以普通 `shell` 用户（uid 2000）运行 daemon，跑通 M0 探测、13 项双端 e2e、5 项拒绝路径与 CLI 全流程，记录见 `docs/真机验证记录.md`。

### 修复

- **su 多形态探测**：AOSP toybox `su` 不接受 `su -c`，新增 `probeSu()` 依次尝试 `su -c`、`su --mount-master -c`、`su 0 /system/bin/sh -c`，命中形态写入 `suMode`；`probe.mjs` 的 `su` / `files` 两项同步修改。
- **Android linux 档判定**：`/bin/sh` 在 Android 上指向 `/system/bin`，之前被当成 proot bash 兜底，导致 linux 档虚报可用；现在只认 bash（`/bin/bash`、`/usr/bin/bash`、`$PREFIX/bin/bash`）。
- **握手能力上报**：hello/welcome 增加 `caps.tiers` 与协议版本，`peer_list` 直接展示对端三档可用性。
- **解绑双向撤销**：新增 `unpair.revoke` 反向调用，解绑时先让对端删除信任并断开；CLI `unpair` 支持 `host:port`、等待结果并汇报 `peer_revoked`。
- **关闭会话时响应发送失败**：新增 `Session._safeSend()`，撤销方用 `setImmediate` 延后关闭，避免调用方看到 `E_DISCONNECTED`。

### 新增

- `scripts/e2e.mjs`：host / client 双端 e2e，覆盖配对、三档 shell、流式输出、画像、推拉文件、后台任务、截断落盘、反向调用；`--deny` 与 `--only-denied` 测拒绝路径与无副作用。
- `README`、`package.json` 脚本（`e2e:host` / `e2e:client`）与真机验证文档。

## 0.5.0（M3–M6 全部落地）

### 新增

- **文件传输 `peer_transfer`**：`pull` / `push` 两个方向；64 KB 分块；sha256 校验（不一致自动全量重下或报错）；断点续传（pull 按目标文件大小、push 复用对端 `.dshlink-part`）；`self` 直接本地拷贝不绕网络。
- **后台任务 `peer_job`**：`status` / `output` / `kill` / `list`；独立进程组、输出落文件、退出码持久化、幂等键去重；重启后按 pid 继续跟踪，pid 消失且无退出记录为 `unknown`；输出超过 64 MB 自动终止；超 256 KB 输出走落盘可拉取。
- **请求日志与幂等**：`RequestJournal`（JSONL 派发前落盘）；完成结果有界缓存（10 分钟 / 500 条）；重启后 done / expired / unknown 三态；非幂等未知状态返回 `E_UNKNOWN_STATE`，幂等可用同一 rid 重投。
- **并发闸门**：8 条并发上限（`E_BUSY`），root 串行排队（等待 60 s 超时 `E_BUSY`）。
- **自动重连**：指数退避重连 + 地址簿持久化（信任与地址解耦），解绑清除地址并停止重连。
- **局域网发现**：`src/discovery.js`（224.0.0.251:5353 组播报文），`dsh-link discover`；只作辅助发现，不参与信任。
- **DSH 工具适配层**：`src/plugin.js` 暴露 9 个工具（`peer_pair_offer / peer_pair_accept / peer_list / peer_exec / peer_job / peer_fs / peer_info / peer_transfer / peer_unpair`）及 manifest。
- **CLI 扩展**：`job / fs / info / pull / push / unpair / discover`，`exec --bg`，`pair --payload`。
- **`peer_info` 分节总上限**：每节 32 KB，`all` 不豁免 256 KB 总上限，超出落盘。
- **WSL 路径对齐**：执行结果同时带 `cwd` 与 `host_cwd`。
- **一行式调用日志**：`~/.dsh-link/calls.log`。
- **文档**：README 重写、`docs/安装与兼容矩阵.md`、本变更记录。

### 测试

- 新增基础模块测试 11 条、daemon 集成 10 条、插件适配 3 条、压力测试 5 条；全套 **68 条**通过。
- 压力用例：3 MB 日志洪泛截断落盘、任务输出上限终止、100 次断线重连风暴、落盘配额淘汰 + 8 并发不串结果、2 s 后台长任务。

## 0.4.0（M0 骨架 + M1/M2 最小闭环）

- 项目脚手架、CLI、设计方案 v0.4 入 `docs/`
- 错误码 15 个、协议常量与版本协商
- 灾难命令匹配（复合命令拆分、`sh -c` / `su -c` 内层递归、`/data/data` 与 `/data/adb` 顶层拦截）
- 输出落盘（配额 / TTL / LRU / `E_OUTPUT_GONE`）
- 身份与配对（ed25519、X25519 + HKDF、AES-256-GCM、6 位码 5 分钟一次性、TOFU / 带外 pin）
- root 授权窗口（30 分钟固定窗口、不续期、锁屏不可确认、`self` 无旁路）
- 执行层三档与桌面映射、超时杀进程组
- WSS 传输（自签证书 + 指纹 pin、握手签名、加密帧、双向 req/res/chunk、心跳）
- daemon 最小闭环（`exec / fs / info / peer.list / unpair`）
- M0 十项探测脚本
