<!--
SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
SPDX-License-Identifier: CC-BY-4.0
-->
# 密码学重构进度

分支：`security/crypto-agility-pqc`。基线提交：`9f9bc4f`。不推送、不合并、不发布。

- [x] 摸底：实际密码学用法与信任边界
- [x] 多代理审计与标准核验（workflow `wf_552e1e34-574`）
- [x] 实施顺序（威胁模型文档随交付物完成）
- [x] 密码能力层、密钥层级、信封格式（`src/crypto`，22 项测试）
- [ ] 存储状态机与宿主修复
- [ ] 设备桥与供应链
- [ ] 对抗性测试与性能实测
- [ ] CI 门禁
- [ ] 干净环境复现与验收报告
