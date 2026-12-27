<!--
SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
SPDX-License-Identifier: CC-BY-4.0
-->
# 密码学重构进度

分支：`security/crypto-agility-pqc`。基线提交：`9f9bc4f`。不推送、不合并、不发布。

- [x] 摸底：实际密码学用法与信任边界
- [x] 多代理审计与标准核验（workflow `wf_552e1e34-574`）
- [x] 实施顺序（威胁模型文档随交付物完成）
- [x] 密码能力层、密钥层级、信封格式（`src/crypto`）
- [x] 存储状态机与宿主（`f6578d9`；复审与后续各轮复验的发现均已修复）
- [x] 设备桥与供应链
- [x] 对抗性测试与性能实测
- [x] CI 门禁（已在 GitHub 上通过，提交 `25808cd`）
- [x] 干净克隆复现与[验收报告](VERIFICATION-REPORT.md)（同一台电脑）

## 事故记录

- 2026-12-26：审计代理误用 `gitleaks dir`，本机扫描了整个仓库目录（含 `.models`，可能含 `.env*`、`.local-assets`、`.local-db`）。无报告输出，未外传。
- 2026-12-26 19:07：存储/界面代理误执行 `rm -rf /tmp/tw-*`，删除了另一个项目会话正在使用的临时文件，并删除了本仓库被忽略的 `test-results/`。已通知对方会话。19:07 前后的测试结果不作为验收证据，最终验收全部重跑。
- 对方会话已确认影响并自行重跑，本会话无需再处理。

**清理规则（本任务所有代理）**：只删除自己用 `mktemp -d` 创建、写明完整路径的目录；不得对 `/tmp` 使用通配符。`/tmp/tw-target`、`/tmp/tw-edge-build`、`/tmp/tw-dt`、`/tmp/tw-suite.txt`、`/tmp/tw-sync-*` 属于其他会话。
