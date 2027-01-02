# 变更记录

## 0.8.0（DSH Go 手机端宿主适配）

### 新增

- **DSH Go 原生界面**：`package.json` 新增 `dshGo` 清单（`composer.actions` 输入框胶囊「直连」、`composer.strip` 状态条、`panels` 面板 `link`），由新增的 `dsh/go.js` 通过 `ctx.inject(['dshGo'], ...)` 注册原生面板 **设备直连**、状态条与胶囊；App 内可开关直连、看二维码与 6 位码、扫描附近设备、输 6 位码或粘贴 `dshlink://` 载荷配对、二次确认解绑。
- **视图按 App 能力降级**：`caps.components` 具备 `form`/`textField` 等 v2 组件时输出 `v: 2` 表单视图；旧 App 退回 v1 视图（只开关 / 看码 / 看列表，输码引导到网页版设置页）。
- **`qrPngDataUrl()`**：`src/qr.js` 新增 PNG data URL 输出（约 3 KB），供原生面板 `image` 组件绑定二维码。
- **proot / DSH Go 宿主探测**：`tiers.js` 新增 `isProotEnv()` 与 `detectPlatform()` 的 `proot`/`dshGo`/`runtimeRoot` 字段；proot 内 shell 档 `root_kind` 标为 `proot`；`Daemon._info` 默认走 proot 根的 linux 档并返回 `host: 'dsh-go'` 与能力 `notes`；`scripts/probe.mjs` 同步文案。
- **`su` 真伪 root 校验**：`probeSu()` 要求 `uid=0` 且 `/data/data` 可读（`REALROOT`）才算真 root，proot 假 root 在能力表 notes 与 `root` 档说明中明确标注不可用；新增 `su -M -c`（`mount-master-short`）、`/debug_ramdisk/su`、`/data/adb/ksu/bin/su` 候选。

### 兼容

- `package.json` 声明 `engines.dsh: ">=0.3.0-rc.1 <0.5.0-0"`；已在 DSH `0.3.0-rc.2`（DSH Go 运行时锁定版本）与 `0.4.0-rc.2` 上加载验证。
- 没有 `dshGo` 服务的桌面/网页版 DSH 不进入原生分支，行为不变。

### 验证

- 官方 `@dsh-go/plugin-kit` 校验器 `check.mjs . --load --lang zh`：退出码 0，胶囊 / 状态条 / 面板各 1，zh/en × features/plugin 4 个视图均能显示；测试宿主跑通 `view`/`invoke(toggle, copyPayload)`/`subscribe`。
- DSH `0.3.0-rc.2` + Node 24 + Chromium 390px 视口：设置页出现设备直连，一键开启返回 200，显示 SVG 二维码与 6 位码。

### 测试

- 新增 `test/dsh-go.test.mjs`（11 条）：原生面板 v2/v1 视图、表单绑定、全部动作（开关 / 刷新 / 换码 / 复制载荷 / 扫描 / 选设备 / 输码与载荷配对 / 多设备自动发现 / 解绑确认）、数据推送与状态条、`installDshGo` 的注入边界与释放。
- `test/tiers.test.mjs` 新增 7 条：proot 环境识别、`detectPlatform`、proot shell 的 `root_kind`、`su -M -c` 映射、`probeSu` 真/假/坏 root、能力表 notes、`Daemon._info` 的 `host=dsh-go`。
- 全部 **96 条** 通过（5 条压力用例另计）。

## 0.7.0（DSH 插件页一键连接）

### 新增

- **DSH 双面插件**：`package.json` 增加 `dsh.bundle.patch` 与 `dsh.client`（`platform: "web"`），根导出指向宿主半侧 `dsh/index.js`，新增 `cordis.patch.yml` 与 `dsh/client.js`；装进 DSH 后在 **设置 › 设备直连** 出现专属页面。
- **页面能力**：一键开启 / 关闭直连（47820 被占用自动换端口）；大号 SVG 二维码 + 6 位码 + 倒计时，一次性码用掉/过期自动轮换；换码、复制载荷、多网卡切换；局域网扫描附近设备并输 6 位码配对；粘贴 `dshlink://` 载荷配对；已配对设备在线状态与二次确认解绑。
- **宿主 HTTP 通道**：`/dsh-link/api/*`（`state` / `on` / `off` / `refresh` / `discover` / `pair` / `unpair`），校验 `x-dsh-link` 头、`Sec-Fetch-Site` 与 `Origin`/Host；REST 风格 `makeApi` 同源调用。
- **DSH 工具注册**：宿主半侧把 `src/plugin.js` 的 11 个 `peer_*` 工具注册进 `ctx.tools`（`ctx.tools` 缺席时静默跳过），对话里可直接开关与调用。
- **防冲突**：检测同状态目录下 `dsh-link up` 后台实例（`daemon.json` pid 存活）时页面提示先 `down`，避免双进程共用 identity/trust。
- **真实 DSH 0.4.0-rc.2 验证**：Node 24 + Web profile 真机复验——设置导航出现设备直连，点开渲染面板，开启生成 SVG 二维码 + 6 位码，换码、关闭、`/dsh-link/api/*`（同源 + 守卫）、载荷配对与 `exec`、11 个工具注册全通。

### 修复

- **端口占用崩溃**：`startServer()` 现在同时监听 `httpsServer` 与 `WebSocketServer` 的 `error` 事件并去重，`EADDRINUSE` 作为 Promise reject 返回而不是未处理 error 事件崩进程；面板由此能自动回退临时端口，`dsh-link up` 失败日志也更干净。
- **插件页签名对齐 0.4.0-rc.2**：客户端 `settings.section` 注册加上 `module: "dsh-link"`（插件页按 `section.module === 包名` 把分区挂到该插件组件行；Settings 对话框本就不校验），`ctx.slots.inject` 回调改为返回 disposer 的普通函数（官方示例写法）；宿主半侧 `inject` 声明 `['webServer', 'tools']` 才能拿到 `ctx.webServer` / `ctx.tools`；`state()` 过滤掉自己指纹（DSH 宿主握手会把自身 fp 写进 trust）。

### 测试

- `test/dsh-plugin.test.mjs`：宿主 HTTP 全流程（开关、二维码、载荷配对、换码、错误码、双向解绑、守卫 403）、端口占用回退、客户端 bundle lazy-CJS 契约与 `settings.section` 注册、React 交互流程（开启 → 二维码/码 → 扫描 → 输码配对）。
- 全部 **78 条** 通过（5 条压力用例另计）。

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
