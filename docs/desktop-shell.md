<!--
SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
SPDX-License-Identifier: CC-BY-4.0
-->
# 桌面外壳：Tauri 2 + 三栏工作台

日期：2026-11-01。状态：外壳与前端已搭建；Tauri Rust 已通过 `cargo check`，并在完整宿主权限下成功启动窗口。打包与正式签名/公证尚未验收。

![桌面外壳](assets/desktop-shell.png)

## 1. 结构

```text
apps/desktop/
  package.json                # 只负责 Tauri 的 beforeDev/beforeBuild 委托
  src-tauri/
    Cargo.toml
    tauri.conf.json
    src/lib.rs                # Tauri 命令
    src/storage.rs            # SQLite 状态切换
    src/files.rs              # 文件权限、旧副本清理、导出
    src/legacy.rs             # 旧数据库的导入与核对
    src/main.rs
    capabilities/default.json
    icons/
src/
  desktop-shell.tsx           # 三栏外壳
  shell.css                   # 参考 inceptless 的暖纸面美术
  host.ts                     # Tauri invoke 桥；Web 预览时降级
```

- 前端：React 19 + TypeScript + Vite。
- 桌面宿主：Tauri 2 + Rust。
- 前端通过 `src/local-store.ts` 读取/写入本地状态：Tauri 下走 SQLite，Web 预览用 `localStorage`。

## 2. Rust 宿主

参数、返回值与状态定义见 [密码学架构](../security/CRYPTO-ARCHITECTURE.md) 第 3 节。

| command | 用途 |
| --- | --- |
| `host_info` | 平台、版本、app data 目录、数据库路径、文件 API 边界（不是 OS 沙箱）、含有文件的旧位置（`old_places`，不需要打开数据库） |
| `db_status` | SQLite 是否就绪、表数量、schema 版本 |
| `load_state` | 读取代际、模式、明文快照、密文信封、不可读行的原文（`unreadableRows`）、无法核对的旧位置（`unimported`），以及最近一次清理的结果（`leftovers`、`remnants`） |
| `commit_plain` | 写入明文快照；离开加密时在同一事务内删除密文 |
| `commit_vault` | 写入密文信封，并在同一事务内删除全部明文行 |
| `clear_state` | 删除数据库记录、`local-files`、旧目录与旧 WebView 存储，返回仍未删除的旧路径，以及当前数据库是否已清空（`remnants`） |
| `clear_web_data` | 让 WebView 删除它保存的全部数据（含 localStorage）；只在旧版本的记录已经移走后由前端调用，随后写回主题、语言等设置 |
| `write_export` | 把导出内容写入“下载”目录，返回实际路径 |

`commit_plain` 与 `commit_vault` 另有可选参数 `resolveConflict`；`leaveVault` 省略时为 `false`。`envelope` 是信封的 JSON 文本，不是对象。

命令出错时返回以下字符串，冒号后可能带细节：

| 错误 | 含义 |
| --- | --- |
| `generation_conflict` | 其他实例已写入，须重新读取 |
| `state_conflict` | 信封与明文行或旧密文并存（例如之后又运行过 v0.1.5）；只有 `resolveConflict=true` 才会丢弃信封以外的内容 |
| `vault_present` | 存在密文，但没有 `leaveVault=true` |
| `unsupported_envelope` | 已存的密文无法识别，拒绝覆盖；只有 `clear_state` 能删除它 |
| `invalid_envelope`、`invalid_<集合名>` | 提交的内容不符合格式 |
| `revision_rollback` | 同一保险库的 `revision` 未增大或 `keyEpoch` 减小 |
| `payload_too_large` | 明文超过 32 MiB，或信封超过相应的 Base64 长度加 64 KiB |
| `legacy_migration_failed` | 旧数据库导入失败，而当前数据库不存在或从未写入过；不会改为打开空数据库，下次调用会重试。细节以失败的文件路径开头；全部旧位置见 `host_info` 的 `old_places`。把失败的文件移走后重试，会导入下一个有记录的旧数据库 |
| `database_busy`、`disk_full`、`database_corrupt`、`database_error`、`file_error` | 数据库或文件错误 |
| `invalid_export_name`、`export_name_exhausted`、`download_dir_unavailable` | 导出失败 |

- **数据库**：app data 下的 `tacitweave.db`。明文在 `local_state`，信封与代际在 `vault_state`，其余在 `local_meta`。写入使用 `synchronous=FULL`、`secure_delete=ON`，在 macOS 上另用 `fullfsync`。
- **权限**：在 Unix 上，数据目录为 0700，数据库、日志与导出文件为 0600，启动时修复旧权限。Windows 依赖 AppData 的用户 ACL，未单独验证。
- **旧数据导入**：当前数据库不存在或从未写入过（`local_state` 没有任何行）时，从旧 bundle id 目录中第一个有记录的数据库导入：先做完整性检查，再在一个事务里写入全部行并读回核对；旧文件不动。只导入一个，不合并其余的。七个集合都在但为空时不导入，因为 v0.1.5 在用户逐条删完后就是这个状态。
- **旧数据清理**：启用加密时，只自动删除核对过的旧数据库文件（写入密文的同一事务中再次核对：每条旧记录都以相同内容存在于当前数据中，节点位置除外；或没有记录）和不含任何文件的旧目录。清理完成前若换成另一个保险库，或处理了数据冲突，之前的核对作废，旧数据库保留并报告。WebView 存储的内容不解析；v0.1.x 忽略数据库写入错误，所以它可能比数据库更新。它与 `local-files`（旧版导出的备份）及旧目录中的其他文件一律保留，由 `unimported` 报告。它们仍是明文；用户可按路径自行删除，或用“删除全部本机数据”连同当前数据一起删除。
- **常见升级**：从 v0.1.4 或 v0.1.5 开始使用的用户没有旧目录，只有存在 `local-files` 文件时才有提示。从 v0.1.0–v0.1.2 升到 v0.1.5 再升到本版的用户，会看到旧 WebView 存储的路径（macOS 为 `~/Library/WebKit/com.inceptless.familiweave`），有文件时另有 `local-files`；启用加密前后都会提示，直到这些位置被删除。旧数据目录（`~/Library/Application Support/com.inceptless.familiweave`）只有在含其他文件，或旧数据库中有记录不在当前数据中时才列出，例如导入后删除过记录；否则在启用加密时删除。如果当前数据已用 v0.1.5 的 PIN 加密，宿主无法核对密文里的记录，所以旧数据库含有明文记录时，旧数据目录通常会列出并保留，由用户确认后自行删除；旧数据库没有记录，或其中各行（包括密文）已在当前数据库中时，仍会删除。
- **符号链接**：旧数据库文件是链接时会读取它指向的数据库，但链接和目标都不删除，而是在 `leftovers` 中报告目标路径。旧位置本身是链接时保留并报告。例外是新旧位置互相链接、共用一个数据库的情况：指向当前数据库（或其目录）的链接、以及当前数据库实际所在的文件，都不是旧副本，不会被删除或报告；同一目录里的其他旧文件逐项报告。
- **清理**：启用加密后的清理若被中断，会在下次启动或保存时继续；`leftovers` 列出应删除但仍存在的旧路径，不包含当前数据库。VACUUM 失败时由 `remnants: traces` 单独报告，界面说明这个文件是当前数据、不要删除；下次启动或保存时重试。`commit_vault` 清理后会重新核对，同时更新它返回的和之后 `load_state` 返回的 `unimported`。
- **删除全部未能删净时**：立即列出仍存在的旧位置，之后与其他旧数据一样由 `unimported` 报告，不会在以后自动删除。当前数据库若是符号链接且无法打开，则不删除链接，也不删除它指向的文件，`remnants` 为 `linked`，由用户自行处理。
- **导入失败时**：界面列出全部旧位置，提示先复制它们再删除；当前数据库此时是空的，不会让用户去复制它。“删除全部本机数据”的确认框会列出将一并删除的旧位置。
- **导出**：只接受 ASCII 字母、数字、`-`、`_`、`.` 组成的 `.json` 或 `.txt` 文件名；重名时加数字后缀。macOS 可能会询问是否允许访问“下载”文件夹。
- **限制**：SSD 残留、文件系统快照和系统备份中的旧明文无法由应用清除。
- 没有暴露任意文件系统路径；没有 shell 插件。

## 3. 主题与语言

- 顶栏提供「明 / 暗」主题切换；默认跟随系统，选择写入 `tacitweave.theme`。
- 顶栏提供「中文 / English」切换；默认跟随浏览器语言，选择写入 `tacitweave.lang`。
- `index.html` 在 React 启动前写入 `data-theme`，避免深色主题闪白。
- 深色主题覆盖侧栏、工作区、上下文面板、卡片、身体地图、日记、关系表单与实验台。

## 4. 三栏工作台

Tacitweave 自己的默认布局不是文档编辑器，而是 **场域（Field）**：

- 中间：片段并置 + 关系节点；顶部视角切换 Juxtaposition / Body / Imagery / Relationship；底部时间轴。
- 节点可拖拽、缩放、重置；用户可主动连接节点，连接与位置写入 SQLite。
- 支持全部/近 30 天/近 90 天过滤，以及可删除的示例场域。
- 右侧：所选片段将送入空间的内容、事件流、下一步。
- 左侧：模式导航、最近片段、宿主状态。

视觉参考 inceptless 的中性纸面/墨色：

- **左侧**：新建、搜索、导航、最近片段、宿主状态。
- **中间**：新建捕获（身体地图/文字）或片段详情（总览/身体/意象/关系）。
- **右侧**：空间将收到的内容、隐私边界、进入空间按钮、事件流占位。
- 进入空间后，中间变成 symbolic 场景；右侧显示“当前空间”。

美术：

- 背景 `#f3f0e7` / 纸面 `#fbfaf6`
- 细边框 `#ded9cc`、`#e1dbcf`
- 标题用 Georgia/宋体，正文用系统 sans
- 胶囊按钮、少量朱砂色 `#8b5e54`

## 5. 运行

Web 预览：

```sh
pnpm dev
```

桌面：

```sh
pnpm tauri:dev
```

首次会编译 Tauri Rust 依赖（数百个 crate）。`beforeDevCommand` 会启动根目录 Vite；`frontendDist` 指向根 `dist`。

## 6. 验证记录

- `pnpm build`：通过
- `pnpm test`：51 项通过
- `cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml`：通过
- `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked`：54 项通过（2026-12-27，macOS），包括逐语句故障注入、并发实例、提交中途终止进程和 IPC 参数名
- `pnpm tauri:dev`：Vite 启动、Rust 编译完成；普通工作区权限下 WebKit 写入被拒绝。使用完整宿主权限重试后窗口进程成功启动，无 setup 错误。
- `pnpm tauri:build --bundles app`：成功生成 `Tacitweave.app`（约 10.45 MiB；无 Developer ID 签名），并应用自定义 Tacitweave 图标。
- `pnpm package:macos` 会构建、`strip -x`、ad-hoc 重签名并生成 zip；本机验证 app 约 8.4 MiB、zip 约 3.4 MB。
- 本机 Homebrew Rust 1.94 下必须显式设置 `CARGO_PROFILE_RELEASE_STRIP=none`，否则 Tauri CLI 的 strip 会破坏 proc-macro dylib；根脚本和 CI 已设置。
- 启动打包后的 App：成功创建 `~/Library/Application Support/com.inceptless.tacitweave/tacitweave.db`，包含 `local_meta` 与 `local_state` 表。
- 签名、公证与正式安装包尚未验收。
- Web 预览截图：见上方图片。

## 7. 签名、公证与分发边界

当前产物是 **ad-hoc 签名**，只适合本机验证；`spctl --assess` 会拒绝它。

本机 ad-hoc 签名（不用于分发）：

```sh
sh scripts/desktop-sign-adhoc.sh
```

真实分发需要：

1. Apple Developer Program 的 **Developer ID Application** 证书；
2. `codesign` 使用该 identity（Tauri 可用 `APPLE_SIGNING_IDENTITY`）；
3. 用 `notarytool` 提交公证，并 `stapler` 装订；
4. 在干净 macOS 用户环境做 Gatekeeper 验证。

本会话没有 Apple 证书与公证账号，因此只验证了：
- 未签名 `.app` 可以本地构建并启动；
- ad-hoc `codesign` 可以带上 hardened runtime entitlements；
- `spctl` 仍然拒绝（符合未公证预期）。

## 8. 下一步

1. 在正常 macOS 用户会话运行 `pnpm tauri:dev`，目视检查交通灯、拖拽区与三栏布局。
2. 迁移已完成基础链路；继续把信号摘要/BCI 时间轴也纳入 SQLite。
3. 在 Windows 与 Linux 上运行宿主测试，并验证“下载”目录导出。
4. 打包已能生成未签名 `.app`；下一步是签名/公证与正式安装包。

## 9. 应用图标

- 用户提供的单色源文件：`apps/desktop/src-tauri/icons/tacitweave-mono.svg`
- 带纸面圆角底的生成源：`apps/desktop/src-tauri/icons/icon-source.svg`
- 重新生成：

```sh
node_modules/.bin/tauri icon apps/desktop/src-tauri/icons/icon-source.svg \
  -o apps/desktop/src-tauri/icons
```

- 打包后的 `Tacitweave.app` 已包含新的 `icon.icns` / `icon.ico` 与 Windows/Linux PNG。


## 10. 安全与 BCI-3

- 发布版 CSP 只允许应用自身资源、Tauri IPC、GitHub 最新版本接口这一个地址，以及 `ws://127.0.0.1`（端口由用户填写）；`ws://localhost` 不可用。开发所需的例外在 `devCsp`。
- 应用锁：口令加密本地状态，算法与密钥层级见 [密码学架构](../security/CRYPTO-ARCHITECTURE.md)。它不是系统锁屏；口令与恢复密钥都丢失时，只能删除本机数据。
- BCI-3 bridge：`pnpm bci:bridge`，只监听 `127.0.0.1`，要求 token 与来源检查；协议见 [BCI-3](vision/bci-3-local-bridge.md)。
- 原始音频/原始神经数据不持久化；只保存摘要。

## 11. 跨平台构建

`.github/workflows/desktop-build.yml` 会在以下环境构建桌面产物：

| 平台 | Runner | 产物 |
| --- | --- | --- |
| Linux | ubuntu-22.04 | `.AppImage`、`.deb` |
| Windows | windows-latest | NSIS `.exe` |

- Linux 依赖：`libwebkit2gtk-4.1-dev`、`libayatana-appindicator3-dev`、`librsvg2-dev`、`patchelf` 等。
- 构建完成后，产物会以 workflow artifact 保留 7 天，并自动附加到对应 tag 的 GitHub Release。
- 当前产物未签名：macOS 为 ad-hoc，Windows/Linux 为未签名构建。
- 本地原机构建命令：

```sh
pnpm tauri:build --bundles appimage,deb   # Linux
pnpm tauri:build --bundles nsis           # Windows
```
