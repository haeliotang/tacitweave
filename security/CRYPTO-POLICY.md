<!--
SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
SPDX-License-Identifier: CC-BY-4.0
-->
# 密码策略

策略版本：1。代码中的依据是 `src/crypto/policy.ts`；CI 会核对它与 `CRYPTO-INVENTORY.json` 中的版本、套件与参数、口令长度下限和上限、明文大小上限是否一致；其他口令规则由单元测试检查。

## 状态

| 状态 | 加密 / 签名 | 解密 / 验证 |
| --- | --- | --- |
| `approved` | 允许 | 允许 |
| `decrypt-only` | 拒绝 | 允许，用于迁移 |
| `forbidden` 或未知 | 拒绝 | 拒绝，且不得覆盖原数据 |

## 算法

| 用途 | 算法 | 状态 | 依据 |
| --- | --- | --- | --- |
| 数据加密 | AES-256-GCM，随机 96 位 nonce，128 位标签 | approved | FIPS 197、SP 800-38D |
| 口令派生 | Argon2id，64 MiB、3 轮、1 lane；接受 19–256 MiB、2–8 轮、1–4 lane | approved | RFC 9106 |
| 密钥派生 | HKDF-SHA256 | approved | RFC 5869 |
| 桥认证 | HMAC-SHA256 | approved | FIPS 198-1 |
| 摘要 | SHA-256 | approved | FIPS 180-4 |
| 发布签名 | Ed25519 **与** ML-DSA-65 | approved，缺一不可 | RFC 8032、FIPS 204 |
| 自动更新包签名 | Ed25519 + BLAKE2b-512（minisign） | 仅工具，更新未启用；不抗量子 | 格式由 Tauri 规定 |
| 发布恢复根 | SLH-DSA-SHA2-128s | approved，仅授权换钥 | FIPS 205 |
| 离线发布私钥（含恢复根）的 PEM 文件 | PBES2：PBKDF2-HMAC-SHA256 2048 次 + AES-256-CBC | approved，仅限此用途 | RFC 8018；Node.js 导出 PEM 时不能提高迭代次数，也没有认证模式。派生弱，因此必须用随机口令，并存放在加密介质上。`keygen` 默认拒绝写出未加密的私钥，只有显式给出 `--allow-unencrypted`（仅限测试密钥）才会写出，见[发布签名](../docs/release-signing.md) |
| v0.1.5 旧格式 | PBKDF2-SHA256 12 万次 + AES-256-GCM | decrypt-only | – |
| MD5、SHA-1、DES、3DES、RC4、ECB、RSA、ECDSA、ECDH | – | forbidden | – |

## 规则

1. 存储数据、文件或网络消息中的算法名只用于查表，不能放宽策略。
2. 新口令：解锁至少 8 个字符，纯数字至少 12 位；备份至少 15 个字符；拒绝部分重复、连续和常见口令。通过检查不代表口令足够强。
3. 每次加密都取新 nonce；接口不接受调用方提供的 nonce。
4. 随机源失败即中止，不得退回其他来源。
5. 认证失败的数据不进入解析，不触发写入。
6. 加密失败不得改存明文。
7. 用户口令、设备桥 token 和发布私钥不写日志，不进命令行参数，不进 Git。例外：Apple 的 `notarytool` 与 `security` 通过参数接收 Apple 凭据，只应在单用户电脑或一次性 CI 环境中运行。
8. 不自行实现原语。

## 更换算法

1. 在 `policy.ts` 新增套件并设为默认，旧套件改为 `decrypt-only`。
2. 新增固定向量，并更新 `scripts/envelope-reference.mjs`，由两个实现互相验证。
3. 更新 `CRYPTO-INVENTORY.json`，提高策略版本。
4. 用户下次更换口令时，数据用新套件重新加密，`vaultId` 不变。
5. 算法已被攻破时改为 `forbidden`；此前必须提供迁移窗口，或让用户用独立工具导出。

若格式本身变化，提高信封 `version`。旧版本遇到新格式必须拒绝并保留原字节。

## 复核

每次发布前，以及以下任一情况发生时复核：NIST 或 IETF 改变算法状态；依赖出现公告；[CIRG 声明](https://cirg.org/statements/1/)更新。2026-11-30 公布的模格量子算法不构成对 ML-DSA 的实际攻击，但说明格假设不应作为唯一基础，因此发布签名要求两种不同数学基础同时有效，恢复根使用哈希签名。
