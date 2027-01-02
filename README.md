# dsh-link

DSH 内网双端调试插件：**配对即直连**。电脑与手机（已 root）各装一份，内网配对一次，之后两端共用一条加密双工连接，互为调试目标；手机既能被电脑调，也能自己调自己（`peer=self` 走 root 档）。装进 DSH 网页版后，**更多（左下角）› 设置 › 设备直连** 页面一键开关、直接显示可扫二维码与 6 位码、扫描附近设备并配对（插件页 `Plugins › dsh-link` 里点组件行的 `›` 也能进同一面板）；装进 **DSH Go 手机端** 后，App 里有原生面板 `设备直连`、输入框胶囊 `直连` 与状态条；命令行和工具接口同样可用。

- 设计文档：[docs/设计方案-v0.4.md](docs/设计方案-v0.4.md)
- 安装与兼容矩阵：[docs/安装与兼容矩阵.md](docs/安装与兼容矩阵.md)
- Android 真机验证记录：[docs/真机验证记录.md](docs/真机验证记录.md)
- 变更记录：[CHANGELOG.md](CHANGELOG.md)

## 当前状态

| 阶段 | 状态 | 说明 |
|---|---|---|
| M0 环境验证 | 桌面与 Android 实测通过；DSH Go / proot 探测已适配 | `scripts/probe.mjs` 十项探测；Android 11（redroid，uid 2000）实测 `su` 形态为 `su 0 /system/bin/sh -c`；proot 内 `su` 返回 uid=0 但读不到 `/data/data` 判定为假 root，不算可用 |
| G0 方案冻结 | 按 proot 现状定稿 | proot 内不做提权承诺（假 root 已识别），真 root 走 Magisk `su` / adb 代理，接口不变 |
| M1 配对与双工连接 | 完成 | 6 位码 / 一次性 token、二维码 fp 带外校验、TOFU、证书与公钥 pin、X25519+HKDF+AES-256-GCM、WSS、双向多路复用、心跳、断线回调、自动重连（退避+地址簿） |
| M2 执行层与护栏 | 完成 | 手机三档与桌面三平台映射、root 30 分钟固定窗口、灾难命令逐次确认、15 个错误码、最简调用日志 |
| M3 文件、画像与传输 | 完成 | `fs` 五种只读操作、`info` 分节（32KB/节、256KB 总上限）、`transfer` pull/push 分块+sha256+断点续传、落盘配额与 TTL、WSL `host_cwd` |
| M4 反向调用、幂等与保活 | 完成（手机端保活待实测） | 反向调用、请求日志（done/expired/unknown）、幂等重投、后台任务 job（持久化/重启追踪/kill/输出上限）、解绑清地址与授权 |
| M5 护栏与压力测试 | 完成 | 灾难命令与复合命令用例、8 并发、100 次重连风暴、3MB 日志洪泛、输出上限、2s 长任务 |
| M6 打包与文档 | 完成 | 本文档、安装与兼容矩阵、npm 包清单、DSH 工具适配层（`src/plugin.js`） |
| M7 体面配对与开关 | 完成 | 终端 / PNG 二维码、`pair --scan` 局域网发现、`up/on`·`down/off`·`code`·`status` 后台开关、`peer_link` / `peer_discover` 工具（共 11 个） |
| M8 DSH 插件页一键连接 | 完成（真实 DSH 0.4.0-rc.2 已复验） | 设置 › 设备直连：一键开关、二维码/6 位码、附近设备扫描 + 输码配对、载荷配对、解绑；宿主半侧 `/dsh-link/api/*` 与 `ctx.tools` 11 个工具注册 |
| M9 DSH Go 手机端宿主适配 | 完成（官方 `@dsh-go/plugin-kit` 实测 + DSH 0.3.0-rc.2 复验） | `package.json` 声明 `dshGo` 清单；`ctx.dshGo` 原生面板 `设备直连`、状态条、输入框胶囊；视图 v2 表单 / v1 降级；proot 环境识别与 `su` 真伪 root 校验 |

**96 条 `node:test` 用例全部通过**（`npm test`），含 5 条压力用例（`npm run test:stress`）；另在 Android 11 真机（redroid）跑通 13 项双端 e2e、5 项拒绝路径与 CLI 全流程，记录见 [docs/真机验证记录.md](docs/真机验证记录.md)。

## 在 DSH 插件页一键连接（推荐）

把仓库作为 DSH 插件装进 Web profile（DSH / DSH Go 引擎均可，需要 DSH 自带 Node 运行时）：

```bash
# 本机目录安装（link 语义，改代码后重启 DSH 生效）
dsh plugin --profile web add link:/绝对路径/dsh-link
# 发布到 npm / GitHub 后也可：dsh plugin --profile web add dsh-link 或 github:Marklong12/dsh-link
```

重启 DSH（`dsh web`）后从两处进入同一面板（英文界面显示为 `Settings › Device Link`）：

- **更多（左下角 `···`）› 设置 › 设备直连**；
- **插件页 `Plugins` › `dsh-link` › 点组件行 `›`（Configure dsh-link）**。

页面上只有三块：

1. **一键开启直连 / 关闭直连**：点一下就在 47820 监听（被占用自动换临时端口），状态与身份指纹实时显示。
2. **扫码或输码配对**：大号二维码 + 6 位码 + 倒计时；码一次性，用掉或 5 分钟过期后 1 秒内自动换新，可手动「换一个码」、复制载荷、多网卡切换地址。
3. **附近设备 / 已配对设备**：扫描局域网里开着直连的设备，点「配对」输入它屏幕上的 6 位码即连上；已配对设备显示在线状态，可二次确认解绑（双向撤销）。也可以直接粘贴 `dshlink://...` 载荷配对。

页面只走同源 `/dsh-link/api/*`（校验 `x-dsh-link` 头与同源来源），流量仅在本机 DSH 与内网设备之间；关掉页面不会关直连。检测到终端里 `dsh-link up` 起的后台实例时会提示先 `dsh-link down`，避免两个进程共用状态目录。宿主半侧同时把 11 个 `peer_*` 工具注册进 `ctx.tools`，因此对话里也能让模型调用 `peer_link` / `peer_exec` 等。

## 在 DSH Go 手机端宿主里使用（原生界面）

DSH Go 的 App 界面是原生 Flutter，看不到 DSH Web 的设置页。0.8.0 起 `package.json` 带 `dshGo` 清单，并由 `dsh/go.js` 通过 `ctx.dshGo` 提供原生界面（没有 `dsh-go-bridge` 的网页版 DSH 不受影响）：

- **面板「设备直连」**：出现在 App 的全部功能 / 插件详情里，开关直连、看二维码与 6 位码、扫描附近设备、输码配对（6 位码）、粘贴 `dshlink://` 载荷配对、解绑（二次确认）。
- **输入框胶囊「直连」**：点一下直接打开同一面板。
- **状态条**：输入框上方一行显示「直连已开启 123456 · 端口 47820」或「设备直连未开启 · 点此开启」，点按打开面板。
- **视图降级**：App 支持 v2 表单组件（`form`/`textField` 等）时用 `v: 2` 视图，可直接在 App 里输入配对码/载荷；旧版 App 退回 v1 视图（只能开关、看码、看列表，输码引导去网页版设置页）。
- 装法与网页版相同，在 DSH Go 的引擎终端里：

```bash
# DSH Go 内置 Linux（引擎锁定 DSH 0.3.0-rc.2，Node 24）
dsh plugin --profile web add link:/绝对路径/dsh-link
# 重启 DSH Go 的引擎 / App 后，在 App 里打开 全部功能或插件详情 › 设备直连
```

官方校验器可离线检查原生清单与视图（`@dsh-go/plugin-kit` 的 `check.mjs . --load`，需 Node 24）。DSH Go 的引擎跑在 proot Ubuntu 里，`probe` / `caps` 会把宿主标成 `dsh-go`、`root_kind=proot` 并给出说明；proot 里的 `su` 若只回 `uid=0` 却列不动 `/data/data`，按假 root 处理，不会把 root 档标成可用。

## 安装与三步上手

```bash
# 1) 两端各装一份（或直接在仓库目录运行）
git clone https://github.com/Marklong12/dsh-link.git && cd dsh-link
npm install
npm link                           # 装成全局 dsh-link；或全程用 node bin/dsh-link.js

# 2) 电脑端一行开（后台常驻，终端直接打印二维码 + 6 位码 + pair-qr.png）
dsh-link up --name pc
#    前台常驻等价写法：dsh-link serve --name pc
#    查看/换码：dsh-link code    状态：dsh-link status    关闭：dsh-link down（别名 on / off）

# 3) 手机端（DSH Go 内置 Linux）配对，任选一种
dsh-link pair --scan --code 123456          # 局域网自动发现后配对（多台可 --pick，TTY 下交互选择）
dsh-link pair <电脑IP>:47820 --code 123456  # 手输地址 + 6 位码（TOFU）
dsh-link pair --payload "dshlink://..."     # 扫码得到的载荷（按 fp 带外校验）
```

二维码载荷为 `dshlink://<ip>:<port>?t=<一次性token>&fp=<身份指纹>`；`up/serve` 默认开局域网发现（`--no-discovery` 关闭），多网卡可用 `--ip` 指定写进二维码的地址。配对后免码重连，`dsh-link peers` 可看信任库与地址。

## CLI

```bash
dsh-link probe [--json] [--no-su] [--bg-wait 5]    M0 十项探测
dsh-link caps                                      本机能力表（JSON）
dsh-link up | on [--port 47820] [--name pc] [--ip x]   后台启动 daemon，打印二维码/配对码
dsh-link down | off                                停止后台 daemon
dsh-link code [--json] [--no-qr]                   重新显示当前配对码与二维码（过期/用后自动轮换）
dsh-link status [--json]                           后台开关状态
dsh-link serve [--port 47820] [--name pc] [--no-discovery]  前台启动（终端可 o=新码 p=对端 q=退出）
dsh-link pair <host:port> --code 123456 | --payload "dshlink://..." | --scan [--pick n] [--code c]
dsh-link discover [--timeout 1500]                 局域网发现对端（JSON）
dsh-link exec <host:port> --cmd "id" [--tier shell|linux|root] [--bg] [--timeout ms]
dsh-link self --cmd "id" [--tier shell|linux|root] [--yes]
dsh-link job <host:port> <job_id> [--action status|output|kill]
dsh-link fs <host:port> --kind ls|stat|read|grep|find --path / [--pattern x] [--shell shell]
dsh-link info <host:port> [--sections core,storage,packages,processes,ports,props,security|all]
dsh-link pull <host:port> <remotePath> [--dest local] [--offset n]
dsh-link push <host:port> <localPath> [--dest remote]
dsh-link unpair <fp|name|host:port>
dsh-link peers                                     信任库、地址簿、证书指纹
```

所有远程命令都支持 `--dir` 指定本机状态目录（默认 `~/.dsh-link`），`--code/--token/--fp` 用于首次配对。`up` 后台模式没有交互终端，root 档与灾难命令会按“无交互终端一律拒绝”处理；需要现场确认时用前台 `serve` 或在宿主的 `peer_link` 里开。

## 工具接口（DSH 插件侧）

`src/plugin.js` 是宿主无关的适配层，`createPlugin({ daemon })` 返回 `tools`（11 个，含 JSON Schema 参数与 `handler`）和 `handlers` 映射；DSH 插件 API 变化时只改这一层。

| 工具 | 说明 |
|---|---|
| `peer_link` | 开关：`on` 启动监听并返回配对码、载荷与 `qr_png`；`off` 停止并断开；`status` 看状态 |
| `peer_pair_offer` | 生成 6 位码、`dshlink://` 载荷与 `qr_png` 路径（5 分钟、一次性；未启动会自动拉起监听） |
| `peer_pair_accept` | 接受配对：`payload` / `host+port+code`，或只给 `code` 自动局域网发现（多台用 `pick`） |
| `peer_discover` | 局域网扫描附近开启发现的设备 |
| `peer_list` | 对端与 self：在线、地址、能力、授权窗口、信任与作业数 |
| `peer_exec` | `shell` 取 `linux`/`shell`/`root`，`bg=true` 转后台任务 |
| `peer_job` | `action` 取 `status`/`output`/`kill`/`list` |
| `peer_fs` | `kind` 取 `ls`/`stat`/`read`/`grep`/`find`，默认只读 |
| `peer_info` | 按节设备画像，`sections=all` 受 256 KB 总上限约束 |
| `peer_transfer` | `direction` 取 `pull`/`push`，分块 + sha256 + 断点续传 |
| `peer_unpair` | 解绑：清信任、断会话、清地址、清授权窗口 |

## 平台映射

| 平台 | linux | shell | root |
|---|---|---|---|
| Android（DSH Go 内置 Linux / proot） | proot `bash -c`（root_kind=proot） | `/system/bin/sh -c`（proot 内仍标 root_kind=proot） | `su -c` / `su --mount-master -c` / `su -M -c` / `su 0 /system/bin/sh -c`，且需 `uid=0` 同时 `/data/data` 可读才算真 root |
| Linux 桌面 | `bash -lc` | `/bin/sh -c` | `sudo -n /bin/bash -c`（需 NOPASSWD） |
| macOS | `bash -lc` | `/bin/sh -c` | `sudo -n <bash> -c`（需 NOPASSWD） |
| Windows | `wsl.exe -- bash -lc` | `powershell.exe`（强制 UTF-8） | 不可用，`E_TIER_UNAVAILABLE` |

- 桌面 root 只接受本机 `peer=self`；远程 root 先判平台能力再判来源：Windows 返回 `E_TIER_UNAVAILABLE`，Linux/macOS 的远程请求返回 `E_REMOTE_ROOT_DENIED`。
- WSL 与 Windows 路径对齐：结果同时带 `cwd` 与 `host_cwd`（`/mnt/c/x` ↔ `C:\x`）。

## 要点速查

- **双向对等**：电脑调手机、手机调电脑、手机调自己走同一套工具、同一条代码路径；`peer=self` 不过网络，但 root 档同样要过审批窗口
- **护栏三条**：灾难命令逐次确认（复合命令拆分、`sh -c` / `su -c` 内层递归、`/data/data` 与 `/data/adb` 顶层拦截）；root 档一次授权 + 30 分钟固定窗口（不随使用续期，锁屏不可确认）；输出 256 KB 截断并原文落盘（200 MB 配额、24 h TTL、LRU）
- **自用定位**：无分类器、白名单、脱敏、SAS、锁定限速与完整审计；只保留一行式调用日志 `~/.dsh-link/calls.log`
- **可靠性**：派发前写 `~/.dsh-link/journal/journal.jsonl`；重启后命中缓存返回结果，过期 `E_RESULT_EXPIRED`，非幂等未知状态 `E_UNKNOWN_STATE`，幂等可用同一 rid 重投
- **并发**：8 条并发上限（超出 `E_BUSY`），root 串行排队（等待超 60s `E_BUSY`）
- **后台任务**：独立进程组，输出写 `~/.dsh-link/jobs/`，重启后 pid 存活继续跟踪，pid 消失且无退出记录为 `unknown`，输出超过 64 MB 自动终止
- **传输**：64 KB 分块；pull 默认按本地目标文件大小自动续传，push 复用对端 `.dshlink-part`；两端 sha256 校验，不一致自动全量重下或报错

## 目录结构

```
bin/dsh-link.js        CLI 入口
dsh/index.js           DSH 宿主半侧（/dsh-link/api 路由 + 工具注册）
dsh/api.js             页面控制器（开关/二维码/发现/配对/解绑）
dsh/route.js           页面同源 HTTP 通道与守卫
dsh/client.js          DSH 浏览器半侧（设置 › 设备直连 / 插件行配置页）
dsh/go.js              DSH Go 原生半侧（原生面板 / 状态条 / 胶囊 + 视图降级）
cordis.patch.yml       DSH bundle 挂载补丁
scripts/probe.mjs      M0 十项探测
scripts/e2e.mjs        双端 e2e（host / client，含 --deny 拒绝路径）
src/errors.js          15 个错误码
src/net.js             局域网地址排序（优先物理网卡）
src/qr.js              终端 / PNG 二维码渲染
src/protocol.js        协议版本、限制常量、帧
src/guard.js           灾难命令匹配
src/spill.js           输出落盘仓库（配额 / TTL / LRU）
src/identity.js        身份 / 会话密钥 / 配对材料 / 信任库 / 配对载荷解析
src/approval.js        root 授权窗口
src/concurrency.js     并发闸门（8 并发、root 串行）
src/journal.js         请求日志与结果缓存
src/jobs.js            后台任务管理
src/transfer.js        分块 / sha256 / 断点续传
src/discovery.js       局域网 UDP 组播发现（辅助）
src/exec/tiers.js      平台映射与执行器
src/transport/link.js  WSS + 加密帧 + 多路复用
src/transport/tls.js   自签证书与指纹
src/daemon.js          daemon 与工具分发
src/plugin.js          DSH 工具适配层（11 个工具）
test/*.test.mjs        node:test 用例（96 条）
docs/                  设计方案、安装与兼容矩阵、Android 真机验证记录
```

## 测试

```bash
npm test              # 全部 96 条
npm run test:stress   # 5 条压力用例
npm run test:dsh      # DSH 插件宿主 API + 客户端 bundle（已含在全量里）
npm run test:dsh-go   # DSH Go 原生面板 / 状态条 / 动作（已含在全量里）

# 双端 e2e：手机当被调方（可用 --deny 测拒绝路径）
node scripts/e2e.mjs host --port 47820 --name phone --dir /tmp/e2e-host
# 电脑当调用方（扫码载荷里的 fp 可带外校验）
node scripts/e2e.mjs client --host 127.0.0.1 --port 47820 --code <6位码> --fp <指纹> --dir /tmp/e2e-client
```

## 已知边界（尚未完成项）

- **Android 真机已测，DSH Go 宿主已适配、真机仍待确认**：Android 11（redroid，uid 2000）上 `probe`、13 项 e2e、拒绝路径、CLI 配对/免码重连/解绑撤销全通，详见 `docs/真机验证记录.md`。DSH Go 侧已在官方 `@dsh-go/plugin-kit` 测试宿主与 DSH 0.3.0-rc.2（引擎锁定版本）上验证原生面板 / 状态条 / 动作与设置页；仍待真机确认：proot 内能否调起 Magisk `su`（假 root 已被识别并降级）、锁屏与后台保活、Magisk `su -c` 的实际形态。
- **DSH 插件页已按 0.4.0-rc.2 真实验证，DSH Go 宿主已按 0.3.0-rc.2 / 官方插件测试宿主验证**：在 Node 24 + `@deepseek-ai/dsh@0.4.0-rc.2`（`--profile web`）里真实加载并打开 Chromium 走通：设置导航出现设备直连、一键开启生成 SVG 二维码与 6 位码、换码、关闭；`/dsh-link/api/*` 同源调用与守卫、11 个 `peer_*` 工具注册、CLI 用页面载荷配对并 `exec` 均已复验。若装进其它 DSH 版本后页面不出现，先查 `dsh --profile web --dump-config | grep dsh-link` 与 Host 启动日志里的 `[dsh-link]` 行。
- **锁屏确认 UI**：daemon 侧已按“锁屏 / 无前台即拒绝”设计接口（`approval.grant(..., {locked, front})`），手机端接入时由宿主提供锁屏状态与弹窗。
- **adb 代理 root**：仅在 M0 判定 proot 内 `su` 不通时启用，当前按 `su` 路径实现。
