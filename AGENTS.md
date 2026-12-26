<!--
SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
SPDX-License-Identifier: CC-BY-4.0
-->
# Agent 工程约束

与用户用中文交流。

## 密码学

- 先读 [架构](security/CRYPTO-ARCHITECTURE.md)、[策略](security/CRYPTO-POLICY.md)、[威胁模型](security/THREAT-MODEL.md) 和 [决策 0001](docs/decisions/0001-crypto-agility.md)。
- 应用代码只从 `src/crypto`（或 `src/crypto/bridge-auth`）导入；只有 `provider.ts` 调用原语；`legacy.ts` 例外，只解密 v0.1.5 数据。
- 不实现密码学原语，不自创密钥组合方式。
- 未知格式、版本或算法：拒绝，并保留原始字节。
- 先确认新数据已写入，再删除旧数据；状态切换放在一个事务里。
- 加密或保存失败必须让用户看到；不得改存明文。
- 不得为通过检查而放宽断言、跳过测试或修改固定向量。
- 改动算法、参数或依赖后，更新 `security/CRYPTO-INVENTORY.json` 并运行 `node scripts/crypto-inventory.mjs --check`。
- 安全声明要写明范围和证据；没有真实证据时，不写“已审计”“FIPS 认证”或“绝对安全”。

## 数据与发布

- 不读取 `.env*`、`.local-assets`、`.local-db`、`.models` 或用户的真实应用数据；测试只用合成数据。
- 不修改已冻结的协议、历史证据和旧发布说明；用新版本替代。
- 未经用户明确同意，不推送、不合并、不打标签、不发布。
