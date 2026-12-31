# 变更记录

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
