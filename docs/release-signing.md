<!--
SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
SPDX-License-Identifier: CC-BY-4.0
-->
# Release signing and notarization

日期：2026-12-26。状态：本机可用 Developer ID 签名，但公证凭据尚未配置；Windows 证书尚未配置。v0.1.5 沿用未签名的 Linux/Windows 资产；本版本没有 macOS 资产。逐步操作见 [signing-setup.md](signing-setup.md) 和 [macOS signed workflow](../.github/workflows/macos-signed.yml)。

## 当前产物

- v0.1.2 Release：Linux AppImage/DEB + Windows NSIS，均未签名；没有 macOS 资产
- v0.1.3：从未打 tag / 发布；本地构建保持 Apache-2.0
- v0.1.4：首个 AGPL-3.0-or-later 发布，Linux/Windows 未签名；没有 macOS 资产
- v0.1.5：Linux/Windows 未签名；没有 macOS 资产
- 本机 macOS 构建仍为 ad-hoc 签名，**未公证**

Gatekeeper / SmartScreen 会警告。v0.1.1/v0.1.2 是未签名归档；v0.1.4 与 v0.1.5 的 Windows/Linux 资产同样未签名，不得在文案中称为已签名/已公证。

## 三种检查各说明什么

| 检查 | 能说明 | 不能说明 |
| --- | --- | --- |
| `SHA256SUMS.txt` | 下载没有损坏 | 来源。能替换文件的人也能替换它 |
| GitHub 出处证明 | 文件由本仓库的工作流从指定标签构建（ECDSA P-256，不抗量子） | 维护者批准了这次发布 |
| 项目发布签名 | 发布者批准了这一组文件、版本和提交（Ed25519 与 ML-DSA-65） | 代码没有缺陷 |

## 项目发布签名

状态：工具已完成；**没有生成任何正式密钥**。`security/release-trust.json` 为空，验证必然失败并返回 3（未签名）。

规则：

- 同一密钥代次的 Ed25519 与 ML-DSA-65 签名缺一不可。
- 签名覆盖发布者标识、版本、提交、信任序号和每个文件的名称、大小、SHA-256。
- 代次状态为 `active`、`retired` 或 `revoked`；撤销不可恢复。增减代次必须由离线的 SLH-DSA-SHA2-128s 恢复根签名。
- 声明按序号和哈希相连，重放、删除中间项或改变顺序都会被拒绝。
- 只删除最新的声明会得到一份较旧但有效的信任文件。签名里的信任序号能发现一部分；需要确定时使用 `--min-sequence`，并从仓库以外的渠道公布当前序号和恢复根指纹。

### 首次建立密钥（维护者，离线计算机）

需要 Node 24.8 以上。工具拒绝把私钥写进任何 Git 仓库，也拒绝写出未加密的私钥；`--allow-unencrypted` 只用于测试密钥。口令从标准输入读取，至少 15 个字符；PEM 文件的口令派生较弱（PBKDF2，2048 次），请使用随机口令，并把文件放在加密介质上。恢复根与发布私钥分开保存，并各留一份离线备份。

```sh
read -rs PASS   # 不进入历史记录
printf %s "$PASS" | node scripts/release-signature.mjs keygen --recovery-root --out /Volumes/OFFLINE-ROOT --passphrase-stdin
printf %s "$PASS" | node scripts/release-signature.mjs keygen --epoch 1 --out /Volumes/OFFLINE-KEYS --passphrase-stdin
printf %s "$PASS" | node scripts/release-signature.mjs authorize-keys --root-key /Volumes/OFFLINE-ROOT/recovery-root.private.pem \
  --action introduce --epoch 1 --public /Volumes/OFFLINE-KEYS/epoch-1.public.json --passphrase-stdin
node scripts/release-signature.mjs status
```

第一条声明会固定恢复根。审查后提交 `security/release-trust.json`，它只含公钥。

### 签名一次发布

等全部平台的资产齐备后：

```sh
gh release download v0.2.0 --dir release
# 先按 release-process.md 第 6 节对每个文件运行 gh attestation verify，再签名
node scripts/release-signature.mjs manifest release --version 0.2.0 --commit <40 位提交>
printf %s "$PASS" | node scripts/release-signature.mjs sign release --keys /Volumes/OFFLINE-KEYS --epoch 1 --passphrase-stdin
node scripts/release-signature.mjs verify release --version 0.2.0 --commit <40 位提交>
gh release upload v0.2.0 release/RELEASE-MANIFEST.json release/RELEASE-SIGNATURES.json
# 重新下载草稿并验证；返回 0 才能发布
gh release download v0.2.0 --dir uploaded
node scripts/release-signature.mjs verify uploaded --version 0.2.0 --commit <40 位提交>
gh release edit v0.2.0 --draft=false   # 先更新说明中的签名状态
```

发布前的检查就是上面的本机命令。工作流的只读 token 读不到草稿，所以 `Verify release signatures` 只能在发布后从 `main` 运行，用来复查，不是发布前的关卡；如果失败，应撤回 Release。签名后不能再增加文件，否则验证失败。

### 轮换与泄露

- 例行轮换：`introduce` 新代次，再 `retire` 旧代次。旧发布需用 `--allow-retired` 验证。
- 发布私钥泄露：`revoke` 该代次，`introduce` 新代次，提交信任文件，用新代次重新签名仍受支持的发布：下载全部文件，删除其中的 `RELEASE-MANIFEST.json` 与 `RELEASE-SIGNATURES.json`，再按上一节重新执行 `manifest`、`sign`、`verify`，最后用 `gh release upload --clobber` 只替换这两个文件。若仓库启用了不可变发布，则无法替换，须发布新版本。被撤销代次的全部签名从此无效，包括泄露前的。
- 恢复根泄露或丢失：没有自动恢复。只能在公告后更换信任文件的根，并让用户通过其他渠道核对新指纹。

## macOS Developer ID

需要：

- Apple Developer Program
- Developer ID Application 证书
- 公证账号（Apple ID 与 app 专用密码；脚本不支持 App Store Connect API key）

Tauri 构建所需环境变量（按 CI secret 注入）：

```sh
APPLE_CERTIFICATE
APPLE_CERTIFICATE_PASSWORD
APPLE_SIGNING_IDENTITY
APPLE_ID
APPLE_PASSWORD
APPLE_TEAM_ID
```

之后：

```sh
APPLE_SIGNING_IDENTITY="Developer ID Application: ..." sh scripts/package-macos.sh
codesign --verify --deep --strict --verbose=2 Tacitweave.app
spctl --assess --type execute --verbose Tacitweave.app
```

`.github/workflows/macos-signed.yml` 可在配置 secrets 后手动跑签名/公证并上传 artifact；默认不发布 Release。构建任务接触不到证书，签名在单独的任务中完成。

公证与装订使用 `notarytool` / `stapler`；发布前在干净 macOS 用户环境复验。

## Windows

- 需要代码签名证书（EV 或普通 Authenticode）
- `Desktop builds` 已加入可选的 Windows PFX 导入 + NSIS `signtool` 签名步骤；没有 `WINDOWS_CERTIFICATE` 时保持未签名
- 未签名前，Release 必须保留 SmartScreen 警告说明

## Linux

- AppImage/DEB 目前未签名
- 在项目发布签名启用前，真实性只能依靠 GitHub 出处证明；`SHA256SUMS.txt` 不能证明来源

## 自动化边界

`Desktop builds` workflow 会生成 `SHA256SUMS.txt` 并附加到 tag Release；`macos-signed.yml` 负责 Developer ID 签名/公证 artifact；Windows 签名步骤由 `desktop-build.yml` 的可选 secret 驱动。没有凭据时不会伪造签名。
