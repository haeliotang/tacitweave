<!--
SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
SPDX-License-Identifier: CC-BY-4.0
-->
# 不用应用恢复数据

适用于应用打不开，或应用拒绝打开已加密数据的情况。需要 Node 24.8 以上，以及口令或恢复密钥；两者都丢失时无法恢复。

工具是 [`scripts/envelope-reference.mjs`](../scripts/envelope-reference.mjs)，一个不依赖其他包的文件，不联网。请先保留原文件的副本。

## 1. 准备文件

新建一个文件夹，放入 `envelope-reference.mjs` 和以下任意一种文件：

| 文件 | 来源 |
| --- | --- |
| `tacitweave-raw-state.json` | 锁定界面或存储问题界面的“导出原始数据（不解密）” |
| `tacitweave-encrypted-backup.json` | 设置中的“导出加密备份” |
| `tacitweave.db` | 应用完全无法启动时，退出应用后**复制**数据库；同目录若有 `tacitweave.db-journal`，一并复制 |

数据库目录：

- macOS：`~/Library/Application Support/com.inceptless.tacitweave/`
- Linux：`~/.local/share/com.inceptless.tacitweave/`
- Windows：`%APPDATA%\com.inceptless.tacitweave\`

## 2. 解密

以下命令用于 bash 或 zsh，在该文件夹中运行。输入口令时屏幕不显示字符，按回车结束。口令不进入命令历史，也不出现在进程参数中。

原始数据，用口令：

```sh
read -rs SECRET; printf '%s' "$SECRET" | node envelope-reference.mjs tacitweave-raw-state.json --out restored.json; unset SECRET
```

原始数据，用恢复密钥：

```sh
read -rs SECRET; printf '%s' "$SECRET" | node envelope-reference.mjs tacitweave-raw-state.json --recovery --out restored-by-key.json; unset SECRET
```

加密备份，用备份口令（备份没有恢复密钥）：

```sh
read -rs SECRET; printf '%s' "$SECRET" | node envelope-reference.mjs tacitweave-encrypted-backup.json --out restored-backup.json; unset SECRET
```

数据库副本，先取出密文，再解密：

```sh
node -e "const { DatabaseSync } = require('node:sqlite'); console.log(new DatabaseSync('tacitweave.db').prepare('SELECT envelope FROM vault_state WHERE id = 1').get().envelope)" > vault.json
read -rs SECRET; printf '%s' "$SECRET" | node envelope-reference.mjs vault.json --out restored-database.json; unset SECRET
```

- 成功时显示 `opened: …`，说明打开的是哪一份、第几次修订。没有这一行就是没有成功。
- 原始数据可能含多份密文：`unsaved`（锁定时没能写入的修改，最新）、`main`（主存储）、`browser`（浏览器副本）。工具按这个顺序打开第一份能打开的，并列出其余的；用 `--pick main` 等指定其中一份。
- `wrong secret`：口令或密钥不对。换过口令后，旧文件只能用当时的口令或密钥打开。
- `--out` 不会覆盖已有文件。

## 3. 之后

得到的 JSON 可以在应用中导入。它**没有加密**，用完请删除。

## 范围

- 只读取当前的 v2 密文。v0.1.5 的旧密文（4 位 PIN 或旧加密备份）需要用应用打开。
- 原始数据中未加密的记录本来就可读，工具不处理。
- 以上命令由 `src/crypto/restore.test.ts` 逐条执行验证（macOS / Linux 的 bash）；Windows 上未测试。
