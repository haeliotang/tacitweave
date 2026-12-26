<!--
SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
SPDX-License-Identifier: CC-BY-4.0
-->
# Release process

日期：2026-12-26。适用于 `vX.Y.Z` 标签。

## 1. 版本与内容

1. 确认 `apps/desktop/src-tauri/tauri.conf.json` 的 `version` 与目标版本一致（当前 `0.1.5`）。
2. 确认 README 的已知限制/签名状态与产物一致。
3. 如果依赖或密码学用法有变化，更新 `security/CRYPTO-INVENTORY.json`；`pnpm crypto:inventory` 会核对。
4. 确认没有把证书、私钥、`.env`、`.local-assets` 或本机路径提交。

## 2. 本地发布检查

```sh
pnpm e2e:install   # 首次
pnpm release:check
sh scripts/desktop-sign-adhoc.sh   # 仅本机 ad-hoc，不是正式签名
sh scripts/package-macos.sh        # macOS 构建 + strip + ad-hoc + zip
```

需要 Node 24.8 以上、`cargo-deny` 和 `gitleaks`。`release:check` 会运行：

- npm 与 Rust 依赖公告、来源和许可证检查
- 密码学清单核对、Git 历史密钥扫描
- Vitest 单元/集成测试
- 生产构建
- 主包 budget / scene 分包检查
- Playwright E2E
- Rust 工具与宿主测试（`--locked`）

## 3. 版本标签

```sh
git status --short          # 必须为空
git log -1
git tag -s v0.1.5 -m "Tacitweave v0.1.5"
git push origin v0.1.5
```

`-s` 需要先配置 Git 签名密钥。标签会触发 `Desktop builds`。所有任务都使用该标签的同一个提交：测试、构建、应用内显示的源码链接和出处证明一致。workflow 会先检查 tag 与 `tauri.conf.json` 的版本是否一致，然后：

- Linux AppImage/DEB
- Windows NSIS
- 每个平台启动 smoke（xvfb / Windows process）
- 生成 `SHA256SUMS.txt` 与 GitHub 出处证明，然后附加到 Release
- 说明发布签名状态：CI 没有发布私钥，所以这一步的结果总是“未签名”

Release 若不存在会创建并使用 `docs/release-notes/<tag>.md` 作为说明；信任文件已有生效密钥时创建为草稿，等待离线签名。已有资产不会被覆盖：同名文件会使任务失败。

手动运行时从目标标签启动，例如 `gh workflow run desktop-build.yml --ref v0.2.0 -f publish=true`。从分支启动只能构建，不能发布。macOS 使用 `macos-signed.yml`，方式相同；它的校验和写入单独的 `SHA256SUMS-macos.txt`。

## 4. 发布前人工验收

- macOS：Dock 图标、交通灯、拖拽区、app lock、加密快照重载
- Windows：NSIS 安装/卸载、标题栏、WebView2、SmartScreen 说明
- Linux：AppImage FUSE/执行权限、DEB 依赖、窗口装饰
- 无签名包不得在文案中写成“已签名/已公证”

## 5. 签名

- 平台证书（Apple、Windows）：见 [signing-setup.md](signing-setup.md)。必须在 CI 发布前配置；不要在发布后替换资产。
- 项目发布签名：全部平台资产齐备后，由维护者离线完成，见 [release-signing.md](release-signing.md)。目前没有受信密钥，所以发布仍是未签名的。

## 6. 发布后

- 检查 Release 是 Latest 还是 Pre-release，与稳定性一致。
- 从 `main` 运行 `Verify release signatures`（只能读取已发布的 Release），或在本机执行：

```sh
sha256sum -c SHA256SUMS.txt          # 只能发现下载损坏
gh attestation verify <file> --repo haeliotang/tacitweave \
  --signer-workflow haeliotang/tacitweave/.github/workflows/desktop-build.yml \
  --source-ref refs/tags/v0.2.0      # Linux、Windows 文件：由本仓库的工作流构建
gh attestation verify <file> --repo haeliotang/tacitweave \
  --signer-workflow haeliotang/tacitweave/.github/workflows/macos-signed.yml \
  --source-ref refs/tags/v0.2.0      # macOS 文件（名称含 macos）
node scripts/release-signature.mjs verify <directory> --version 0.2.0 --commit <40 位提交>   # 由发布者批准
```

- 最后一条返回 3 表示“未签名”。未签名的发布不得写成“已验证”。
- 记录已知问题与回滚版本。
- 如果发现凭据泄露：吊销证书、轮换 secrets、重新构建并撤销旧 Release。

## 7. 自动更新

当前未启用 updater。启用前需要单独的 updater key 和 HTTPS endpoint；见 [updater-plan.md](updater-plan.md)。
