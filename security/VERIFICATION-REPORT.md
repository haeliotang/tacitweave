<!--
SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
SPDX-License-Identifier: CC-BY-4.0
-->
# 验证报告

日期：2026-12-27。基线：`9f9bc4f`。分支：`security/crypto-agility-pqc`。证据分两部分：本机干净克隆对应提交 `49aaccc`，已跟踪的文件没有改动；GitHub CI 对应提交 `25808cd`。此后还有一项改动，由升级演练发现，见第 1 节。

## 1. 结论

**PARTIALLY ESTABLISHED（部分建立）。**

- 已建立：本地数据和备份的加密、密钥更换、算法更换、旧数据迁移与失败处理，有代码、测试和独立复验的证据；测试在 macOS、Linux 和 Windows 上通过，Windows 的覆盖较少（见第 3 节）。
- 未建立：发布者的后量子身份（没有正式密钥）、macOS 以外的真实桌面应用、正式安装包、WebView 中的性能。
- 这是项目内部的自动化验证，不是第三方审计，不是 FIPS 认证，也不是密码学安全证明。

### 此后的改动

GitHub CI 发现三个问题，修复后在本机重跑：单元 662 / 662、桌面宿主 55 / 55、端到端 72 / 72。

- 空间页面在写入确认之前、甚至记录被拒绝时，也显示“已保存”。现在只在写入成功后显示，并有测试。
- Windows 上桌面宿主的测试程序缺少系统控件清单，无法启动。清单已加入。
- 测试能启动后，又发现 **Windows 上无法打开数据库**：启动锁文件以只追加方式打开，Windows 不允许给它加锁。已改为同时可读。修复后 Windows 的宿主测试全部通过。这三处改动没有再经过独立代理复验。

2027-01-02 在 macOS 上用真实桌面应用演练升级（见第 3 节），又发现一个问题：v0.1.5 把记录镜像到 WebView 的 localStorage，新版删除这些值后，**明文仍留在存储文件里**，而界面显示数据已加密。现在由 WebView 删除整个存储再写回设置；失败时提示并在下次启动重试。旧副本还在时绝不执行。这项改动之后在本机重跑：单元 672 / 672、桌面宿主 55 / 55、端到端 74 / 74，也没有再经过独立代理复验。

## 2. Gate

| Gate | 判定 | 依据与缺口 |
| --- | --- | --- |
| G0 资产审计与威胁模型 | VERIFIED | [审计](CRYPTO-AUDIT.md) 74 项、[威胁模型](THREAT-MODEL.md)、[清单](CRYPTO-INVENTORY.json) |
| G1 原语、依赖、策略 | VERIFIED | 固定向量；Argon2id 与信封由 `node:crypto` 独立实现交叉验证；清单检查通过 |
| G2 敏捷性与密钥生命周期 | VERIFIED | 用假想的新套件演练了停用、只解密和迁移；换口令时更换数据密钥，`vaultId` 不变 |
| G3 后量子密钥建立与通信 | NOT APPLICABLE | 代码中没有密钥协商，设备桥使用预共享的 256 位 token，见[威胁模型](THREAT-MODEL.md)第 4、5 节。外部 TLS 不由本项目控制 |
| G4 后量子身份认证与签名 | PARTIAL | Ed25519 与 ML-DSA-65 双签、SLH-DSA 恢复根的工具已测试；**没有正式密钥，尚未生效** |
| G5 协议、数据、历史连续性 | PARTIAL | v0.1.5 固定向量与合成数据库可以迁移，未知格式原样保留；已在 macOS 的真实桌面应用中演练升级，其他系统没有 |
| G6 对抗性验证 | VERIFIED | 篡改、截断、回滚、重放、逐语句故障、终止进程、并发和随机模型测试；多轮独立重放攻击。未模拟磁盘断电 |
| G7 跨平台、跨语言、性能 | PARTIAL | macOS、Linux、Windows 的 CI 通过。Windows 上有 13 项测试不运行；只在 macOS 上启动过真实应用；WebView 性能未测 |
| G8 供应链与持续门禁 | PARTIAL | GitHub 上的 CI 全部通过，每次推送和 PR 都会运行；标签保护、环境审批等仓库设置需所有者完成，发布流程未演练 |
| G9 干净环境复现与最终审计 | PARTIAL | 本机干净克隆与 GitHub 的临时运行环境都通过；没有构建桌面安装包，也没有第三方复现 |

## 3. 测试证据

### 本机

环境：macOS 27.3、Node 24.11.0（OpenSSL 3.5.4）、pnpm 10.32.1、rustc 1.94.0、Chrome 159。以下都在 `49aaccc` 的干净克隆中，用锁定的依赖运行。

| 检查 | 结果 |
| --- | --- |
| 单元与集成测试（vitest） | 662 / 662，65 个文件 |
| 桌面宿主（Rust） | 55 / 55 |
| ops（Rust） | 11 / 11 |
| 浏览器端到端（Playwright，模拟宿主） | 71 / 71 |
| rustfmt（桌面宿主）、clippy（桌面宿主，警告视为错误）、前端构建、包预算 | 通过 |
| 密码清单、JS 许可证、REUSE、SIL、LSM0（50 次重复） | 通过 |
| gitleaks，本分支历史中的 239 个非合并提交（7 个合并提交未计入） | 未发现泄漏 |
| `pnpm audit`（高危及以上）、`cargo deny`（两个工程） | 通过 |
| 两个 Python 测试 | 通过 |
| 前端构建两次 | 逐字节一致 |

端到端测试在本机用临时配置换成系统 Chrome；CI 使用 Playwright 自带的 Chromium。

有些原有测试的断言被修改，因为它们固定的正是有缺陷的旧行为（例如先删后写、重试时删除未核对的文件）。旧模块被替换后，有 40 个旧测试按名称不再存在，包括整个 `src/encrypted-store.test.ts` 和原来的宿主测试；逐个比对后，对应的行为都由新测试覆盖。唯一有意取消的行为是记录数量上限，因为它会丢弃记录。没有为了通过检查而跳过测试，也没有修改固定向量；按平台条件不运行的测试见下。

### GitHub CI

提交 `25808cd`，推送和 PR 各触发一次，全部通过。

| 环境 | 结果 |
| --- | --- |
| Linux：单元与集成测试 | 661 通过，1 跳过 |
| Linux：端到端（Playwright 自带的 Chromium） | 72 / 72 |
| Linux：桌面宿主 | 55 / 55，另有 rustfmt、clippy |
| macOS：密码、设备桥、存储相关测试 | 360 / 360 |
| macOS：桌面宿主 / ops | 55 / 55，11 / 11 |
| Windows：密码、设备桥、存储相关测试 | 357 通过，3 跳过 |
| Windows：桌面宿主 / ops | 45 / 45，11 / 11 |
| 许可证、依赖公告、泄漏扫描、密码清单、构建与包预算 | 通过 |

不运行的测试：

- Linux 跳过 1 项：与 OpenSSL 命令行交叉验证签名，需要 OpenSSL 3.5 以上。它在 macOS 上运行。
- Windows 跳过 3 项：2 项发布脚本，1 项恢复说明中的命令；它们都需要 Unix shell。
- Windows 不编译 10 项宿主测试：它们依赖 Unix 权限或符号链接。因此 Windows 上的文件权限、链接处理和“旧文件删不掉”的情形没有测试证据。

### 升级演练（macOS，2027-01-02）

用 v0.1.5 和新版各构建一个调试版应用，改用独立的应用标识和主目录，并用 `sandbox-exec` 禁止访问真实的应用数据。全部数据都是合成的。两个版本都临时加入了同一个测试接口，由脚本在真实的 WebView 中点击和输入；它不在仓库中。没有使用真实的鼠标和键盘，也没有安装包。

| 起点 | 检查，全部通过 |
| --- | --- |
| v0.1.5 未加密，并有更早版本的旧库 | 明文记录逐字节相同；启用应用锁后明文行为零，核对过的旧库被删除，无法核对的旧 WebView 目录保留并提示；错误口令被拒绝；恢复密钥打开后必须设置新口令，旧口令失效；重启后记录都在；导出加密备份；删除全部数据 |
| v0.1.5 已设 PIN | 错误 PIN 被拒绝；设置新口令之前旧密文逐字节不变；之后旧片段都能读取 |
| 两者 | 应用运行中和退出后，WebView 的存储文件里都搜不到合成记录（UTF-8 与 UTF-16） |

加密备份导入新环境、旧恢复密钥失效、PIN 数据中的关系瞬间和探索空间，只在修复前的构建中检查过。

演练之后，清除 WebView 存储的代码只改成了按需加载，场景加载器也同样处理，以满足首屏包的大小上限；改动后没有再演练，由单元测试和端到端测试覆盖。Linux 界面库的间接依赖 `field-offset` 从已撤回的 0.3.6 升到 0.3.8，源码差异已逐行看过。

### 独立复验

每轮由没有编写该修复的代理进行，尽量先复现再判定。

| 轮次 | 结果 | 新发现 |
| --- | --- | --- |
| 实现复审 | – | 23（高 3） |
| 第一轮 | 22 修复，1 部分 | 14（中 2、低 12） |
| 第二轮 | 13 修复，1 部分 | 6 |
| 第三轮 | 7 修复 | 2（中 1、低 1） |
| 最终审计 | – | 删除逻辑 5（高 1、中 2、低 2），文档 11（中 2、低 9） |
| 第四轮 | 删除逻辑 4 修复、1 部分；文档 10 修复、1 部分 | 7（高 2、中 1、低 4） |
| 第五轮 | 8 修复，1 部分 | 3（低） |
| 第六轮（`49aaccc`） | 3 修复，1 部分（文档措辞） | 1（低，即该措辞），已改正 |

第四轮的两个高级问题是上一次修复自身引入的：按编号而不是内容判断“记录已存在”，可能删除唯一副本；比较耗时随数据量平方增长。现在按完整内容比较。自动删除旧数据库是本次改动中反复出错最多的部分，以后修改时应特别谨慎。

## 4. 性能

2026-12-27 在 Apple M1 Pro（8 核、16 GiB）上用 Node 测量，提交 `175f0e0`；到 `49aaccc` 为止，`src`、`scripts` 和 JS 依赖没有变化。测量时系统负载为 13.6–16.3，空闲时应当更快。单位毫秒。

| 操作 | 中位数 | 范围 |
| --- | --- | --- |
| Argon2id（64 MiB、3 轮） | 512 | 494–753 |
| 新建保险库，10 kB / 1 MB / 10 MB | 551 / 665 / 1257 | 10 MB：1012–2812 |
| 打开，10 kB / 1 MB / 10 MB | 492 / 699 / 792 | 10 MB：535–1619 |
| 每次保存的加密，10 kB / 1 MB / 10 MB | 0.29 / 31 / 253 | – |
| 设备桥一帧，1 个样本，封装 / 验证 | 0.028 / 0.028 | – |
| 设备桥一帧，1000 个样本，封装 / 验证 | 0.22 / 0.21 | – |

| 签名 | 公钥（字节） | 签名（字节） | 生成密钥 | 签名 | 验证 |
| --- | --- | --- | --- | --- | --- |
| Ed25519 | 44（SPKI） | 64 | 0.032 | 0.033 | 0.090 |
| ML-DSA-65 | 1974（SPKI） | 3309 | 0.134 | 0.649 | 0.121 |
| SLH-DSA-SHA2-128s | 50（SPKI） | 7856 | 29.6 | 225.9 | 0.226 |

密文比明文大约三分之一（Base64）。10 MB 时进程内存峰值 547 MiB。

## 5. 最终报告索引

| 要求 | 位置 |
| --- | --- |
| 1 架构差异；2 算法移除、替换、保留；3 标准与版本 | [迁移报告](PQC-MIGRATION-REPORT.md)第 1–3 节 |
| 4 密码依赖 | 下节，以及[清单](CRYPTO-INVENTORY.json) |
| 5 修改的代码路径 | 下节 |
| 6 密钥管理与信任模型 | [密钥生命周期](KEY-LIFECYCLE.md)、[架构](CRYPTO-ARCHITECTURE.md) |
| 7 外部的传统密码边界；8 后量子机密性；9 后量子认证 | [迁移报告](PQC-MIGRATION-REPORT.md)第 4 节 |
| 10 未实现的安全属性；14 剩余风险与阻塞 | [残余风险](RESIDUAL-RISKS.md) |
| 11 性能；12 测试与 CI | 本文第 3、4 节 |
| 13 威胁模型与声明边界 | [威胁模型](THREAT-MODEL.md)，本文第 1 节 |
| 15 提交、工作树状态与验证命令 | 本文开头与第 7 节 |

## 6. 依赖与代码路径

**直接依赖**：`@noble/hashes` 2.5.1（Argon2id）；`ws` 8.23.4（设备桥，仅开发）；`sha2` 0.10.9（Rust）。其余由 WebCrypto 和 Node 的 OpenSSL 3.5.4 提供。间接的 Rust 依赖见清单。

| 路径 | 内容 |
| --- | --- |
| `src/crypto/` | 策略、原语、信封、旧格式读取、桥认证 |
| `src/local-store.ts`、`state-backend.ts`、`raw-state.ts` | 存储状态机、原始数据保留与恢复 |
| `src/app-lock*`、`local-data-panel.tsx`、`storage-notices.tsx`、`secure-backup.ts` | 锁屏、备份、错误提示 |
| `apps/desktop/src-tauri/src/` | 事务存储、旧数据库导入与核对、文件权限 |
| `src/device-signal-source.ts`、`bci3-*`，及 `scripts/` 中的桥程序 | 设备桥协议 2 |
| `scripts/release-signature.mjs`、`crypto-inventory.mjs`、`envelope-reference.mjs` | 发布签名、清单检查、独立解密 |
| `scripts/make-updater-manifest.mjs`、`src/update-check.ts` | 更新包签名校验（自动更新未启用）、更新检查的响应校验 |
| `src/evidence-manifest.ts`、`scripts/evidence-verify.ts` | 证据包哈希校验，拒绝符号链接 |
| `src/genie/`、`rust/crates/tacitweave-ops/src/` | 外部地址与证据命令的输入检查 |
| `apps/desktop/src-tauri/tauri.conf.json`、`deny.toml`、`.gitleaks.toml` | 收窄 CSP，依赖与泄漏扫描规则 |
| `.github/workflows/` | 最小权限、固定 Action、扫描与平台矩阵 |

## 7. 复现

在新的克隆中运行：

```bash
pnpm install --frozen-lockfile
pnpm test
pnpm sil:test
pnpm lsm0:precision --replicates 50 --bootstrap 50
pnpm crypto:inventory
VITE_SOURCE_COMMIT=$(git rev-parse HEAD) pnpm build && pnpm check:symbolic-path
pnpm e2e
cargo fmt --check --manifest-path apps/desktop/src-tauri/Cargo.toml
cargo clippy --locked --all-targets --manifest-path apps/desktop/src-tauri/Cargo.toml -- -D warnings
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml
cargo test --locked --manifest-path rust/Cargo.toml
(cd scripts && python3 test_wesad_adapter.py && python3 test_random_effects_verify.py)
pnpm audit --audit-level high
pnpm license:js && reuse lint
cargo deny --locked --manifest-path rust/Cargo.toml check advisories bans sources licenses
cargo deny --locked --manifest-path apps/desktop/src-tauri/Cargo.toml check advisories bans sources licenses
gitleaks git --redact=100 --no-banner .
node_modules/.bin/tsx scripts/crypto-benchmark.ts
```

`pnpm e2e` 需要先运行 `pnpm exec playwright install chromium`。两个 Python 测试不在 CI 中，需要 numpy。另需安装 Rust 1.94.0、`reuse`、`cargo-deny` 和 `gitleaks`。

过程中的事故见[审计](CRYPTO-AUDIT.md)第 5 节。
