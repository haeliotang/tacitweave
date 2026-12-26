<!--
SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
SPDX-License-Identifier: CC-BY-4.0
-->
# BCI-3 本机桥接

日期：2026-11-01，鉴权协议更新于 2026-12-26（`tacitweave-bridge-2`）。状态：协议实现与鉴权已落地；真实设备未验收。

## 它是什么

`scripts/bci3-bridge.ts` 是一个只监听 `127.0.0.1` 的 WebSocket 桥接进程：

- 客户端（Tacitweave）连接 `ws://127.0.0.1:8765/bci`
- 双方用启动时打印的 token 相互验证，token 本身不经过网络
- 应用验证桥接之后才显示“已连接”并接收数据
- 真实设备/采集程序通过 **stdin JSONL** 送入 `sample` 或 `samples`
- 桥接只转发样本，不持久化原始信号

## 启动

```sh
pnpm bci:bridge --rate 1 --origin simulated
```

每次启动会生成新的 256 位 token 并打印到 stderr；不要把它重定向到日志。需要固定 token 时，用仅自己可读的文件或环境变量 `TACITWEAVE_BRIDGE_TOKEN`：

```sh
(umask 077; openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n' > ~/.tacitweave-bridge-token)
pnpm bci:bridge --token-file ~/.tacitweave-bridge-token
```

token 必须是 32 个随机字节的 base64url（43 个字符）。命令行参数 `--token` 会被拒绝，因为其他用户能看到进程参数。Windows 上不检查文件权限，需自行设置访问控制。

然后在应用「研究工具 → 设备桥接」中填写地址与 token。

## 协议

```text
应用 → 桥接  client-hello  { protocol, nonce }
桥接 → 应用  bridge-proof  { protocol, nonce, proof }
应用 → 桥接  client-proof  { proof }
桥接 → 应用  frame         { seq, data, mac }      seq 从 0 递增
```

- `nonce` 各 32 个随机字节。密钥为 `HKDF-SHA256(token, salt = 应用 nonce ‖ 桥接 nonce, info = ["tacitweave-bridge-2", 标签])`，三个标签：`bridge-proof-key`、`client-proof-key`、`bridge-frame-key`。
- `proof = HMAC-SHA256(密钥, ["tacitweave-bridge-2", "bridge-proof" 或 "client-proof", 端口, 路径, 应用 nonce, 桥接 nonce])`。端口和路径是应用实际连接的值，因此换端口的中继无法通过。
- `mac = HMAC-SHA256(密钥, ["tacitweave-bridge-2", "bridge-frame", seq, data])`。
- 方括号表示 JSON 数组的 UTF-8 编码（无空格）；`nonce`、`proof`、`mac` 用标准 base64。
- 第一帧必须是 `hello`（声明来源与采样率），之后只能是 `sample` 或 `samples`。
- 证明错误、反射、重放、序号重复或缺失、未知类型、验证前发送数据：立即断开且不再重连，已验证的样本保留。普通断线才会重连。

通过 stdin 送入样本：

```json
{"type":"sample","kind":"heart_rate","value":68,"tMs":1200}
{"type":"samples","samples":[{"kind":"eda","value":2.1},{"kind":"breath_phase","value":0.4}]}
```

`tMs` 缺省时由客户端按接收时间填充；`sourceId` 缺省为 `bci-3-bridge`；桥接会拒绝未知 `kind`、非有限数值、负 `tMs`、非字符串或过长的标识，以及超过 1000 个样本或 120 KB 的包；`--rate` 声明的采样率用于客户端抖动计算。没有已验证的客户端时，样本直接丢弃。

`/health` 只返回 `{"ok":true}`，不透露是否正在采集。输入被拒绝时，桥接会在 stderr 提示。

## 无硬件的故障回放

`scripts/bci3-replay.ts` 可将本地 JSONL 样本录制按原时间轴回放到 bridge，并注入确定性抖动/丢包：

```sh
pnpm bci:replay --in recording.jsonl --jitter-ms 20 --drop-every 50 \
  | pnpm bci:bridge --rate 1 --origin simulated
```

- 录制行格式：`{"tMs":100,"kind":"heart_rate","value":66}`
- `--jitter-ms`、`--drop-every`、`--speed`、`--seed` 都是确定性的
- 这是回放/容错测试工具，**不是真实硬件采集**；真实设备仍需要 LSL/OpenBCI/BrainFlow 验收

## 真实设备参考适配器

- `scripts/lsl_bridge.example.py`：pylsl → JSONL stdout 的参考实现，需 `pip install pylsl`。
- `scripts/brainflow_bridge.example.py`：BrainFlow / OpenBCI → JSONL stdout 的参考实现，需 `pip install brainflow`。

两者都不开网络端口，用管道送入桥接：`python scripts/lsl_bridge.example.py | pnpm bci:bridge`。

真实设备适配器必须显式声明：

```bash
pnpm bci:bridge --origin hardware --device-pseudonym <pseudonym> --adapter-version <version> --stream-id <epoch>
```

`--origin` 默认 `unknown`；未知来源在应用内按模拟/未验证处理，不能因为 WebSocket 已连接就当作硬件。即使声明了 `hardware`，界面也标为“桥接自报，未核实”。

两者都**未在真实硬件上验收**；适配器只发送派生样本，不能代替设备 SDK 的错误处理、采样率核对、同意与撤回流程。真实采集前必须记录设备型号、固件、通道映射和失败处理。

## 安全边界

- 仅监听 `127.0.0.1`；`Host` 或 `Origin` 不符的请求在升级前返回 403
- 双向验证，每一帧带序号和 MAC；**不加密**，中继或能抓取回环流量的进程仍可读到数据
- 同一时间只服务一个已验证的客户端；未验证的连接最多 4 个，5 秒内没有完成验证就关闭，对方不回应时再过 1 秒强制断开；接收过慢的客户端会被断开
- 本机进程仍可占用端口或连接名额，使采集无法开始；这会表现为连接失败，不会产生伪造数据
- 应用侧限制单帧 256 KB、每包 1000 个样本、单次 50 万个样本或 12 小时
- 不保存原始神经数据；应用只把摘要写入本地 SQLite
- 没有真实 OpenBCI/BrainFlow/LSL 硬件验收；此 bridge 是设备 daemon 的协议接缝

客户端 `WebSocketSignalSource` 会在断线后按指数退避重连（间隔最长 5 秒），保留同一时间轴起点；验证失败则不重连。从未连上过的桥接，重试 8 次后放弃；连上过之后会一直重试，直到停止或达到 12 小时上限。停止后可显式撤回本次信号摘要。真实 LSL/OpenBCI/BrainFlow 适配仍由本机 daemon 负责，仓库中的 `scripts/lsl_bridge.example.py` 是参考，不等于硬件验收。下一步是把 daemon 适配器与真实设备记录补齐；在此之前，不要声称 BCI-3 已完成。
