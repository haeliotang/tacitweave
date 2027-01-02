<!--
SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
SPDX-License-Identifier: CC-BY-4.0
-->
# 密码学架构

## 1. 分层

```text
UI ─ src/local-store.ts（状态机、串行队列、代际检查）─ src/crypto/index.ts
                    │                                    ├ policy.ts   允许哪些套件与参数
                    │                                    ├ envelope.ts 信封 v2、密钥槽
                    │                                    ├ legacy.ts   v0.1.5 格式，只读，直接调用 WebCrypto 解密
                    │                                    └ provider.ts 当前格式唯一调用原语的位置
                    └ Rust 宿主：单事务状态切换，不接触口令与密钥
```

存储内容只能声明套件名；能否使用由 `policy.ts` 决定。未知套件、版本、密钥槽一律报 `unsupported`，并且**不得覆盖原始数据**。

## 2. 信封 v2（`tacitweave-envelope`）

```text
口令 ─Argon2id─┐
               ├─HKDF─> 槽密钥 + 承诺值 ─AES-256-GCM─> 随机 256 位数据密钥
恢复密钥 ──────┘
数据密钥 ─HKDF─> 内容密钥 ─AES-256-GCM─> 载荷
```

- 上下文编码：`JSON.stringify(["tacitweave", 2, 标签, ...标量])` 的 UTF-8。
- 槽 AAD：套件、用途、vaultId、keyEpoch、槽类型、盐、KDF 参数。
- 载荷 AAD：套件、用途、vaultId、keyEpoch、revision、全部槽的摘要。
- 承诺值用于区分“口令错误”和“数据损坏”，并弥补 GCM 不承诺密钥的限制。
- 换口令即轮换：新数据密钥、新恢复密钥、`keyEpoch + 1`；`vaultId` 不变。
- `scripts/envelope-reference.mjs` 是只用 `node:crypto` 的独立实现，用于交叉验证和脱离应用的恢复。

## 3. 宿主接口（SQLite）

`vault_state(id=1, generation, envelope)` 是新表。v0.1.5 会删除 `local_state` 里不认识的密文行，因此信封不放在那里；明文仍在 `local_state`。

| 命令 | 参数 | 行为 |
| --- | --- | --- |
| `load_state` | – | 返回 `{ generation, mode, snapshot, envelope, legacyEncrypted, unreadableKeys, unreadableRows, unimported, leftovers, remnants }`；`mode` 为 `empty`、`plain`、`vault`、`legacy-encrypted`、`conflict`。没有明文行时 `snapshot` 为 `null`；旧密文与残留明文并存时报 `legacy-encrypted`。`unreadableRows` 含不可读行的原文（非文本用十六进制）；`unimported` 是可能含有当前数据库里没有的内容的旧位置，它们没有加密，也不会自动删除。`leftovers` 与 `remnants` 描述尚未完成的清理，每次调用时重新核对。任何错误都报错，不返回空。 |
| `commit_plain` | `expectedGeneration, snapshot, leaveVault, resolveConflict` | 单个 IMMEDIATE 事务。存在信封或旧密文时，只有 `leaveVault=true` 才允许，并在同一事务内删除密文。 |
| `commit_vault` | `expectedGeneration, envelope, resolveConflict` | `envelope` 是 JSON 文本。单个 IMMEDIATE 事务写信封并删除全部明文行与旧密文。同一 `vaultId` 的 `revision` 必须增大、`keyEpoch` 不得减小。首次进入加密时 VACUUM，并删除已核对的旧数据库和不含文件的旧目录；WebView 存储、`local-files` 与其他无法核对的内容保留并报告。返回 `{ generation, leftovers, unimported, remnants }`；`leftovers` 是应删除但未能删除的旧副本，**绝不包含当前数据库**；`unimported` 与 `load_state` 同义，按清理后的状态更新；`remnants` 说明当前数据库文件：`none`，或 `traces`（VACUUM 失败，文件里可能残留旧明文，下次保存或启动时重试）。信封只覆盖当前数据库：`leftovers` 或 `unimported` 非空时，本机仍有明文，界面不得声称全部数据已加密。 |
| `clear_state` | – | 逐处删除并核对，包括全部旧位置，返回 `{ generation, leftovers, unimported, remnants }`；`leftovers` 非空即旧副本未完全删除，`unimported` 总为空。`remnants` 为 `records` 表示当前数据库没有清空，记录仍在；为 `traces` 表示记录已删除但文件没有压实，下次启动时重试；为 `linked` 表示数据库是无法打开的符号链接，链接和它指向的文件都没有删除。 |
| `write_export` | `name, contents` | 以 0600、不覆盖的方式写入“下载”目录，返回实际路径。 |

v0.1.5 还把记录镜像到 WebView 的 localStorage。WebKit 用 SQLite 保存它，删除的值会留在空闲页里，网页无法让它压实。因此桌面应用删除旧副本后设置标记 `tacitweave.old-web-traces.v1`，再用 `clear_web_data` 让 WebView 删除它的全部数据，然后写回主题、语言、自动锁定和重试等待等设置。只要 localStorage 里还有任何旧副本（例如等待用户选择的冲突），就不会执行，因为那可能是唯一副本。看到标记消失才算成功，否则下次启动重试。未成功且已加密时，界面说明可能还有残片；“删除全部本机数据”等它结束后再报告。

代际不符返回 `generation_conflict`；调用方必须重新读取，不得强行写入。信封与其他内容并存时返回 `state_conflict`，只有用户选定后以 `resolveConflict=true` 提交才会丢弃其他内容。全部错误码见 [桌面外壳](../docs/desktop-shell.md) 第 2 节。

## 4. 设备桥协议 `tacitweave-bridge-2`

共享 token（256 位随机）从不上线。双方各出 32 字节随机数，经 HKDF-SHA256 派生分向密钥，用 HMAC-SHA256 相互证明；认证后的每一帧带递增序号和 MAC。只提供认证与完整性，不提供回环通道的机密性。

## 5. 发布签名

清单（文件名、大小、SHA-256、提交、版本）由 Ed25519 **与** ML-DSA-65 同时签名，两者都有效才接受。信任文件列出发布者身份、密钥代次与状态；更换密钥的声明由离线的 SLH-DSA-SHA2-128s 恢复根授权，它不依赖格假设。私钥由维护者离线保管；没有受信密钥时，验证必须失败。
