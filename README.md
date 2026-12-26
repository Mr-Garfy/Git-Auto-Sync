# Git Auto Sync

[![Typora](https://img.shields.io/badge/Typora-plugin-4B8BF5)](https://typora.io/)
[![typora-community-plugin](https://img.shields.io/badge/typora--community--plugin-%E2%89%A5%202.10.0-6C5CE7)](https://github.com/typora-community-plugin/typora-community-plugin)

一个基于 [typora-community-plugin](https://github.com/typora-community-plugin/typora-community-plugin) 的 Typora 社区插件：填好远程仓库地址后，**Typora 启动时自动拉取（pull）**，**保存文件时自动提交并推送（add / commit / push）** 到指定分支，还支持多文件夹场景下只同步其中一部分目录。

A community plugin for Typora built on [typora-community-plugin](https://github.com/typora-community-plugin/typora-community-plugin): once you fill in a remote repository URL, it **pulls automatically when Typora starts** and **commits & pushes automatically when you save a file**, targeting a branch of your choice. It also supports syncing only part of a multi-folder workspace.

[中文文档](#中文文档) | [English Documentation](#english-documentation)

---

## 中文文档

### 简介

写 Typora 笔记时，最常见的需求是「本地自动云同步」：不想每次手动敲 `git add / commit / push`，也不想每次打开软件先记着 `git pull`。**Git Auto Sync** 把这两件事自动化了：

- 填入仓库地址（HTTPS / SSH / 本地路径），选好分支，其余交给插件；
- Typora 加载完成后自动从远程拉取；
- 保存文档后自动暂存、生成提交信息并推送到远程指定分支；
- 本地还不是 Git 仓库时自动初始化或克隆，远程是空仓库时首次保存自动建分支；
- 支持「只同步 `study-notes`、不同步 `work`」这类多文件夹范围控制。

插件本身不保存账号密码，直接复用系统 Git 的凭据管理器 / SSH 密钥。

### 功能特性

- **启动自动拉取**：Typora `load` 事件后执行 `git pull --rebase --autostash origin <分支>`，不会丢失本地未提交的修改
- **保存自动推送**：文件保存后（可配置延迟，期间的多次保存会合并），自动 `git add` → `git commit` → `git push origin HEAD:refs/heads/<分支>`
- **指定分支**：拉取与推送都针对设置中的目标分支；本地不在该分支时会自动切换 / 创建
- **提交信息模板**：支持 `{date}`、`{time}`、`{datetime}`、`{filename}`、`{branch}` 占位符
- **同步范围（多文件夹）**：可设置「仅同步这些目录 / 文件」和「不同步这些目录 / 文件」；范围外的文件保存时静默跳过，提交与推送时也只暂存、提交范围内的路径，忽略目录即使被手动 `git add` 也不会进入提交
- **自动初始化 / 克隆**：
  - 本地目录不存在且填了远程地址 → 自动 `git clone`
  - 本地目录存在但不是 Git 仓库且填了远程地址 → 自动 `git init` + 关联 `origin` + 拉取远程分支
  - 远程是空仓库 → 首次保存时自动创建远程分支
- **冲突保护**：初始化时本地与远端存在同名文件，保留本地文件，同时不删除远端独有的文件
- **推送被拒自动重试**：远端有新提交导致推送被拒时，自动 `pull --rebase --autostash` 后重试一次
- **不产生空提交**：没有变更且没有未推送的本地提交时直接跳过；推送失败留下的本地提交会在下次保存时自动补推
- **状态栏与命令面板**：状态栏显示同步状态（点击立即同步）；命令面板可手动同步、拉取、推送、初始化
- **中文错误提示**：认证失败、网络不可达、未配置 Git 身份、合并冲突、目录不是 Git 仓库等情况给出可操作的中文说明
- **安全执行**：所有 Git 命令通过 `spawn('git', args)` 直接传参（不经过 shell），并设置 `GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`，不会因等待账号密码输入而卡在 Typora 里

### 安装

#### 环境要求

- Typora 已安装 [typora-community-plugin](https://github.com/typora-community-plugin/typora-community-plugin)（核心版本 ≥ 2.10.0）
- 本机已安装 **Git**，并且 `git` 在 `PATH` 中（命令行执行 `git --version` 可验证）
- 支持 Windows / macOS / Linux

#### 通过脚本构建并安装（开发 / 本仓库方式）

```bash
npm install --registry=https://registry.npmmirror.com
npm run build
npm run install-plugin
```

`npm run install-plugin` 会：

1. 自动查找 typora-community-plugin 的插件数据目录（优先环境变量 `TYPORA_PLUGIN_DIR`，其次平台默认目录与 `~/.typora/community-plugins`）；
2. 把 `dist/main.js`、`dist/manifest.json` 复制到 `plugins/mr-garfy.git-autosync/`；
3. 在 `settings/plugins.json` 中把 `"mr-garfy.git-autosync"` 设为 `true`（启用插件），并自动移除旧版 id（`git-autosync`、`garfy.git-autosync`）的启用项。

安装完成后**完全退出并重新打开 Typora**，打开「设置 → 插件」，找到 **Git Auto Sync** 进行配置。

#### 手动安装

把 `dist/main.js` 和 `dist/manifest.json` 复制到插件数据目录的 `plugins/mr-garfy.git-autosync/` 下，并在 `settings/plugins.json` 中添加：

```json
{
  "mr-garfy.git-autosync": true
}
```

然后完全退出并重新打开 Typora。

### 快速上手

1. **配置 Git 提交身份**（只需一次，若已配置可跳过）：

   ```bash
   git config --global user.name "你的名字"
   git config --global user.email "你的邮箱"
   ```

2. **完成一次远程认证**（只需一次，若本机已保存过该仓库凭据可跳过）：在命令行进入仓库目录手动执行一次 `git pull` 或 `git push`，让系统 Git 凭据管理器或 SSH 密钥完成登录。插件不会弹账号密码窗口。

3. **打开 Typora → 设置 → 插件 → Git Auto Sync**，至少填写「远程仓库地址」，按需填写「推送分支」（默认 `main`）。如果希望使用另一个本地目录作为仓库，填写「本地仓库目录」；留空表示当前 Typora 打开的笔记文件夹。

4. **开始使用**：
   - 启动 Typora 后等待片刻，插件会自动拉取远程仓库（状态栏显示 `Git: 已同步 HH:mm` 即成功）；
   - 正常编辑并保存笔记（`Ctrl+S`），插件会自动提交并推送到目标分支；
   - 保存后看到右下角提示「已提交并推送到 origin/main」即完成云同步。

5. **手动操作**：按 `F1` 打开命令面板搜索「Git」，或点击状态栏的 `Git:` 状态项立即同步；也可以使用快捷键 `Ctrl+Alt+S`（立即同步）、`Ctrl+Alt+P`（提交并推送）。

### 设置项

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| 远程仓库地址 | 空 | HTTPS / SSH / 本地路径均可，例如 `https://github.com/you/notes.git`、`git@github.com:you/notes.git`；留空则沿用本地仓库已有的 `origin` |
| 本地仓库目录 | 空 | 留空表示直接使用当前 Typora 打开 / 笔记所在文件夹；也可以填任意本地目录（`~` 会展开为用户目录）；目录不存在且填了仓库地址时自动克隆 |
| 推送分支 | `main` | 拉取与推送的目标分支；留空则使用当前分支 |
| 仅同步这些目录 / 文件 | 空 | 每行一个（或用 `;` 分隔），相对本地仓库目录，例如 `study-notes`；留空表示整个仓库都同步 |
| 不同步这些目录 / 文件 | 空 | 每行一个（或用 `;` 分隔），相对本地仓库目录，例如 `work`；优先级高于「仅同步这些目录」 |
| 提交信息模板 | `docs: update {datetime}` | 每次自动提交使用的提交说明模板，可用占位符见下表 |
| 启动时自动拉取 | 开 | Typora 加载完成后自动拉取目标分支 |
| 保存时自动推送 | 开 | 保存文件后自动提交并推送 |
| 保存后延迟（毫秒） | `1200` | 保存事件触发时文件可能尚未写完，延迟后再推送，期间的多次保存合并为一次；范围 200 ~ 60000 |
| 启动拉取延迟（毫秒） | `1500` | 启动后等待多久再拉取，避免 Typora 尚未打开笔记文件夹；范围 0 ~ 60000；另有 5 秒兜底 |
| 显示通知 | 开 | 是否显示成功 / 提示类通知；错误通知始终显示 |

### 提交信息模板说明

「提交信息模板」决定每次自动提交时 `git commit -m "..."` 写入的说明，也就是你在 Typora 的 Git 历史、GitHub / Gitee 的 Commits 页面看到的每一条提交标题。它只影响提交记录的文字，不影响同步逻辑。

默认模板 `docs: update {datetime}` 会生成：

```
docs: update 2026-12-26 20:50:34
```

可用占位符：

| 占位符 | 示例值 | 说明 |
| --- | --- | --- |
| `{date}` | `2026-12-26` | 本地日期 |
| `{time}` | `18:40:05` | 本地时间 |
| `{datetime}` | `2026-12-26 18:40:05` | 日期 + 时间 |
| `{filename}` | `我的笔记` | 触发保存的文件名（不含目录与扩展名） |
| `{branch}` | `main` | 目标分支名 |

示例：

- `notes: {filename} ({date} {time})` → `notes: 我的笔记 (2026-12-26 18:40:05)`
- `更新 {filename}` → `更新 我的笔记`
- `sync {branch}` → `sync main`

模板留空或全是空白时会自动回退到默认模板 `docs: update {datetime}`；模板中的换行会被合并为空格。

### 命令与快捷键

在命令面板（`F1`）中搜索插件名或「Git」即可执行：

| 命令 | 快捷键 | 说明 |
| --- | --- | --- |
| 立即同步（拉取 + 提交 + 推送） | `Ctrl+Alt+S` | 先拉取再提交推送；等同于点击状态栏的 `Git:` 状态项 |
| 从远程拉取 | — | 只拉取目标分支 |
| 提交并推送到远程 | `Ctrl+Alt+P` | 只做 `add / commit / push` |
| 初始化 / 关联远程仓库 | — | 初始化、克隆或关联 `origin` 并切换到目标分支 |

> 快捷键可在 typora-community-plugin 的「设置 → 快捷键」中修改。

状态栏状态说明：`Git: 就绪`、`Git: 同步中…`、`Git: 已同步 HH:mm`、`Git: 同步失败`、`Git: 未配置仓库`；悬停可查看最近一次结果。

### 同步流程说明

**启动拉取**

1. 解析本地仓库目录（设置值，否则为当前 Typora 笔记文件夹）
2. 校验 / 初始化仓库、关联 `origin`、切换到目标分支
3. 执行 `git pull --rebase --autostash origin <分支>`（若目标分支尚不存在则安静跳过）
4. 成功时在状态栏显示「Git: 已同步 HH:mm」，并按设置弹出一条简短提示

**保存推送**

1. 保存事件触发时，先判断保存的文件是否在同步范围内；不在范围（例如 `work`、或仓库目录之外的文件）则直接跳过，不触发任何同步
2. 在范围内则等待「保存后延迟」，期间的多次保存会合并为一次推送
3. 只对范围内的路径执行 `git add -A -- <范围路径> :(exclude,literal)<忽略目录>`，范围外的改动不会被暂存或提交
4. 只检查范围路径是否有暂存改动；没有改动且没有未推送的本地提交 → 直接跳过（不产生空提交）
5. `git commit -m <渲染后的提交信息> -- <范围路径> ...`（范围外已手动暂存的内容保持原样留在本地）
6. `git push origin HEAD:refs/heads/<分支>`
7. 若被远端拒绝（远端有新提交）→ `git pull --rebase --autostash origin <分支>` → 再推一次

所有 Git 操作通过 `spawn('git', args)` 直接传参执行（不经过 shell，避免命令注入），并设置 `GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`，不会因为等待账号密码输入而卡住。启动拉取、自动推送与手动命令共用同一个串行队列，不会并发执行 Git 命令。

### 多文件夹只同步一部分（例如 study-notes 同步、work 不同步）

假设 Typora 里同时编辑 `study-notes` 和 `work`：

**情况一：本地仓库目录就是它们的父文件夹**（「本地仓库目录」留空或填父文件夹）

在插件设置里填任意一项即可（推荐两项都填，更明确）：

- 「仅同步这些目录 / 文件」填 `study-notes`
- 「不同步这些目录 / 文件」填 `work`

效果：

- 在 Typora 里打开 / 保存 `work` 下的文件：**静默跳过**，不提交、不推送，状态栏不变
- 保存 `study-notes` 下的文件：只暂存并提交 `study-notes`，即使 `work` 或根目录其他文件有改动也不会被带上去
- 手动「提交并推送」「立即同步」同样只处理 `study-notes`；`work` 保持本地未跟踪 / 未提交

**情况二：只有 study-notes 是 Git 仓库**

把「本地仓库目录」设为 `study-notes` 的路径（其余目录都在仓库之外）。保存 `work` 下的文件时因为不在仓库目录内会自动跳过，无需额外配置。

**注意：如果 `work` 之前已经被提交 / 推送过**

同步范围只能阻止「以后」再提交推送 `work`，已经进入 Git 跟踪的文件需要手动移出跟踪（本地文件会保留）：

```bash
cd <仓库目录>
git rm -r --cached work
```

然后在下一次保存时提交（或手动执行一次推送），远端就不再跟踪 `work`；如果不想远端删除已有的 `work`，也可以只执行上面的命令后把它加到 `.gitignore`，但远端历史里仍然留有以前推送过的内容。启动时拉取仍会更新分支里已跟踪的文件，因此让 `work` 彻底不参与同步的前提是它不再被 Git 跟踪。

### 注意事项与常见问题

- **需要本机已安装 Git**，并且 `git` 在 PATH 中。
- **认证信息**：插件不会保存账号密码或 Token，使用系统 Git 的凭据管理器 / SSH 密钥。若从未配置过该仓库的凭据，请先在命令行进入仓库目录手动执行一次 `git pull` 或 `git push` 完成登录；否则插件会提示「Git 认证失败」。
- **首次提交身份**：若从未配置 Git 提交者，请先执行 `git config --global user.name` 与 `git config --global user.email`。
- **更安全地排除文件**：默认对同步范围内的路径执行 `git add -A`（包括新增、修改、删除）。建议用 `.gitignore` 排除大附件、`node_modules` 等不需要同步的内容。
- **沿用已有仓库**：本地仓库目录默认就是当前 Typora 笔记文件夹；如果该文件夹本身已是 Git 仓库，也可以只把「远程仓库地址」留空来沿用已有的 `origin`。
- **合并冲突**：如果远端与本地出现无法自动解决的冲突，插件会中止 rebase 并在通知中提示；请到仓库目录用命令行手动解决后再保存。
- **认证失败 / 网络不可达 / 目录不是 Git 仓库**：插件会在通知和状态栏悬停提示中给出原因与建议；同一错误 60 秒内不会重复弹窗。
- **设置页没看到新选项**：升级插件后需要完全退出并重新打开 Typora；设置页较长时向下滚动查看。

### 开发与测试

```
src/main.ts              插件源码（单文件）
src/manifest.json        插件清单（id: mr-garfy.git-autosync，repo: Mr-Garfy/Git-Auto-Sync）
build.mjs                esbuild 构建脚本（输出 dist/main.js、dist/manifest.json）
scripts/pack.mjs         打包 dist 为 plugin.zip（根目录含 manifest.json、main.js）
scripts/install.mjs      安装并启用插件到本机 typora-community-plugin
.github/workflows/release.yml 推送版本 tag 时自动测试、打包并创建 GitHub Release
test/e2e.mjs             端到端测试（模拟核心环境 + 真实 git 仓库）
```

```bash
npm install --registry=https://registry.npmmirror.com
npm run build     # 构建到 dist/
npm run pack      # 构建并打包 plugin.zip（上传 Release 用）
npm test          # 15 个端到端测试
```

#### 发布新版本 / 更新到插件市场

1. 修改 `src/manifest.json` 中的 `version`（SemVer，如 `1.0.1`），提交并推送代码；
2. 打同名 tag 并推送：

   ```bash
   git tag 1.0.1
   git push origin main --tags
   ```

3. GitHub Actions（`.github/workflows/release.yml`）会自动校验 tag 与 manifest 版本一致、运行测试、执行 `npm run pack` 生成 `plugin.zip`，并创建同名 Release 上传 `plugin.zip`；
4. 等待约 1 分钟，在仓库 Releases 页面确认 `plugin.zip` 已作为资产上传（资产名必须是 `plugin.zip`）；
5. 首次上架或修改了 id / 仓库 / 名称 / 描述 / 支持平台时，前往 [typora-plugin-releases](https://github.com/typora-community-plugin/typora-plugin-releases) 提交 `community-plugins.json` 的 PR；仅升级版本时无需改动市场记录。

手动发布（不用 Actions）：`npm run pack` 后，在 GitHub 仓库创建一个与 `version` 同名的 tag 与 Release，并把根目录生成的 `plugin.zip` 上传为资产。

测试覆盖：设置页读写、初始化与启动拉取、保存推送、无变更不提交、启动拉取远端新提交、推送被拒自动 rebase 重试、指定分支推送、自动克隆、空远程仓库首次推送、同名文件冲突保护、未配置时静默、手动命令、无效远程地址错误提示、多文件夹只同步指定目录（保存范围外文件跳过、不提交忽略目录）、仅忽略目录、仓库目录外保存跳过、提交信息占位符。

构建产物 `dist/main.js` 不压缩，便于审查源码；打包时 `@typora-community-plugin/core` 与 Node 内置模块会被转换为插件运行时提供的 `window[Symbol.for("typora-plugin-core@v2")]` 与 `reqnode(...)`。

---

## English Documentation

### Introduction

**Git Auto Sync** is a community plugin for Typora (built on typora-community-plugin) that automates cloud syncing of your local Markdown notes through Git:

- Enter a remote repository URL (HTTPS, SSH, or a local path) and a branch, and the plugin handles the rest.
- When Typora finishes loading, it **pulls automatically** from the remote branch.
- When you **save a note**, it automatically stages, commits, and pushes the change to the configured branch.
- If the local folder is not a Git repository yet, it **initializes or clones** it automatically; if the remote is empty, the branch is created on the first push.
- You can **limit syncing to specific folders** (e.g. sync `study-notes` but ignore `work`).

The plugin never stores passwords or tokens; it relies on your system Git credential manager / SSH keys.

### Features

- **Auto pull on startup**: after Typora's `load` event, runs `git pull --rebase --autostash origin <branch>` without losing uncommitted local edits.
- **Auto push on save**: after a file is saved (with a configurable delay that coalesces rapid saves), runs `git add` → `git commit` → `git push origin HEAD:refs/heads/<branch>`.
- **Target branch**: pull and push both use the configured branch; the plugin switches to or creates it automatically if needed.
- **Commit message template**: supports `{date}`, `{time}`, `{datetime}`, `{filename}`, `{branch}` placeholders.
- **Sync scope for multi-folder workspaces**: configure "only sync these folders / files" and/or "do not sync these folders / files". Saving a file outside the scope is silently skipped; staging and commit only touch in-scope paths, and ignored folders are excluded even if you staged them manually.
- **Automatic init / clone**:
  - Local directory missing + remote URL given → `git clone`.
  - Local directory exists but is not a repo + remote URL given → `git init`, add `origin`, fetch the remote branch.
  - Empty remote repository → the remote branch is created on the first save.
- **Conflict protection during init**: if local and remote share a file name, the local file is kept and remote-only files are not deleted.
- **Retry on rejected push**: when the remote has new commits, the plugin runs `pull --rebase --autostash` and retries the push once.
- **No empty commits**: if there is nothing to commit and no local commit ahead of the remote, the push is skipped; unpushed local commits left by a failed push are pushed on the next save.
- **Status bar and command palette**: shows sync state in the status bar (click to sync now); commands for sync, pull, push, and init.
- **Clear error messages** (in Chinese): authentication failures, network errors, missing Git identity, merge conflicts, non-repository folders, etc. are reported with actionable guidance.
- **Safe execution**: Git is invoked with `spawn('git', args)` without a shell, and with `GIT_TERMINAL_PROMPT=0` / `GCM_INTERACTIVE=never` so Typora never hangs waiting for credentials.

### Installation

#### Requirements

- Typora with [typora-community-plugin](https://github.com/typora-community-plugin/typora-community-plugin) installed (core version ≥ 2.10.0)
- **Git** installed and available in `PATH` (verify with `git --version`)
- Windows, macOS, or Linux

#### Build and install via script (repository workflow)

```bash
npm install --registry=https://registry.npmmirror.com
npm run build
npm run install-plugin
```

`npm run install-plugin` will:

1. Locate typora-community-plugin's data directory (honoring `TYPORA_PLUGIN_DIR` first, then the platform default and `~/.typora/community-plugins`);
2. Copy `dist/main.js` and `dist/manifest.json` into `plugins/mr-garfy.git-autosync/`;
3. Enable the plugin by setting `"mr-garfy.git-autosync": true` in `settings/plugins.json` (legacy ids `git-autosync` and `garfy.git-autosync` are removed automatically).

Then **fully quit and reopen Typora**, go to **Settings → Plugins**, find **Git Auto Sync**, and configure it.

#### Manual installation

Copy `dist/main.js` and `dist/manifest.json` into `<plugin data dir>/plugins/mr-garfy.git-autosync/`, and set in `settings/plugins.json`:

```json
{
  "mr-garfy.git-autosync": true
}
```

Then fully quit and reopen Typora.

### Quick Start

1. **Configure your Git identity** (once, if not already configured):

   ```bash
   git config --global user.name "Your Name"
   git config --global user.email "you@example.com"
   ```

2. **Authenticate once** (once, if credentials are not already cached): run `git pull` or `git push` manually inside the repository directory from a terminal so the system credential manager or SSH key handles the login. The plugin never opens credential prompts.

3. **Open Typora → Settings → Plugins → Git Auto Sync**. Fill in at least **Remote repository URL** and, optionally, **Push branch** (default `main`). Leave **Local repository directory** empty to use the currently opened note folder, or set it to any local path.

4. **Day-to-day use**:
   - Shortly after Typora starts, the plugin pulls the remote branch (status bar shows `Git: 已同步 HH:mm` on success).
   - Edit and save a note (`Ctrl+S`); the plugin commits and pushes automatically to the target branch.
   - A success notice "已提交并推送到 origin/main" appears when the push completes.

5. **Manual controls**: press `F1`, search for "Git", or click the `Git:` status bar item to sync now. Shortcuts: `Ctrl+Alt+S` (sync now), `Ctrl+Alt+P` (commit & push).

### Settings

| Setting (UI label in Chinese) | Default | Description |
| --- | --- | --- |
| 远程仓库地址 — Remote repository URL | empty | HTTPS / SSH / local path, e.g. `https://github.com/you/notes.git` or `git@github.com:you/notes.git`. Leave empty to reuse the existing `origin` of the local repo. |
| 本地仓库目录 — Local repository directory | empty | Empty = the currently opened Typora note folder. Any local path is accepted (`~` is expanded). If it does not exist and a remote URL is given, the plugin clones it. |
| 推送分支 — Push branch | `main` | Target branch for pull and push. Empty = current branch. |
| 仅同步这些目录 / 文件 — Only sync these folders / files | empty | One entry per line (or separated by `;`), relative to the repo directory, e.g. `study-notes`. Empty = sync the whole repository. |
| 不同步这些目录 / 文件 — Do not sync these folders / files | empty | One entry per line (or separated by `;`), relative to the repo directory, e.g. `work`. Takes precedence over the include list. |
| 提交信息模板 — Commit message template | `docs: update {datetime}` | Template for automatic commit messages; see placeholders below. |
| 启动时自动拉取 — Pull on startup | on | Pull from the target branch after Typora loads. |
| 保存时自动推送 — Push on save | on | Commit and push automatically after a file is saved. |
| 保存后延迟（毫秒） — Push delay (ms) | `1200` | Wait before syncing after a save event, merging rapid saves. Range 200 – 60000. |
| 启动拉取延迟（毫秒） — Startup pull delay (ms) | `1500` | Wait after Typora loads before pulling. Range 0 – 60000, with a 5-second fallback. |
| 显示通知 — Show notifications | on | Show success / info notices; error notices are always shown. |

### Commit Message Template

The template controls the message passed to `git commit -m "..."` on every automatic commit — the line you see in the Git history inside Typora and on GitHub / Gitee's Commits page. It only affects the commit title text, not sync behavior.

The default `docs: update {datetime}` produces:

```
docs: update 2026-12-26 20:50:34
```

Placeholders:

| Placeholder | Example | Description |
| --- | --- | --- |
| `{date}` | `2026-12-26` | Local date |
| `{time}` | `18:40:05` | Local time |
| `{datetime}` | `2026-12-26 18:40:05` | Date + time |
| `{filename}` | `我的笔记` | Base name of the saved file (no directory or extension) |
| `{branch}` | `main` | Target branch name |

Examples:

- `notes: {filename} ({date} {time})` → `notes: 我的笔记 (2026-12-26 18:40:05)`
- `更新 {filename}` → `更新 我的笔记`
- `sync {branch}` → `sync main`

If the template is empty or whitespace-only, the plugin falls back to `docs: update {datetime}`. Newlines in the template are collapsed into spaces.

### Commands and Hotkeys

Open the command palette (`F1`) and search for the plugin name or "Git":

| Command (UI label in Chinese) | Hotkey | Description |
| --- | --- | --- |
| 立即同步（拉取 + 提交 + 推送）— Sync now (pull + commit + push) | `Ctrl+Alt+S` | Pull, then commit and push; same as clicking the `Git:` status bar item. |
| 从远程拉取 — Pull from remote | — | Pull the target branch only. |
| 提交并推送到远程 — Commit and push | `Ctrl+Alt+P` | Run add / commit / push only. |
| 初始化 / 关联远程仓库 — Initialize / link remote | — | Initialize, clone, or link `origin` and switch to the target branch. |

> Hotkeys can be changed in typora-community-plugin's "Settings → Hotkeys".

Status bar states: `Git: 就绪` (ready), `Git: 同步中…` (syncing), `Git: 已同步 HH:mm` (synced), `Git: 同步失败` (failed), `Git: 未配置仓库` (not configured). Hover to see the latest result.

### How Syncing Works

**Startup pull**

1. Resolve the local repository directory (the configured path, or the current Typora note folder).
2. Validate / initialize the repository, link `origin`, and switch to the target branch.
3. Run `git pull --rebase --autostash origin <branch>` (silently skipped if the remote branch does not exist yet).
4. On success, show `Git: 已同步 HH:mm` in the status bar and a short notice according to settings.

**Save and push**

1. When a save event fires, check whether the saved file is inside the sync scope. If not (e.g. `work`, or a file outside the repository directory), skip silently.
2. If in scope, wait for the configured push delay; multiple saves in that window are merged into one sync.
3. Run `git add -A -- <scope paths> :(exclude,literal)<ignored paths>` so only in-scope paths are staged.
4. Check staged changes within scope only. If nothing is staged and there is no local commit ahead of the remote, skip (no empty commit).
5. Run `git commit -m <rendered message> -- <scope paths> ...`; content you had staged manually outside the scope stays untouched in your local index.
6. Run `git push origin HEAD:refs/heads/<branch>`.
7. If rejected because the remote is ahead, run `git pull --rebase --autostash origin <branch>` and retry the push once.

All Git commands are executed via `spawn('git', args)` without a shell (avoiding command injection), with `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=never`. Startup pull, automatic push, and manual commands share a single serial queue, so Git operations never run concurrently.

### Syncing Only Part of a Workspace (e.g. study-notes yes, work no)

Suppose you edit both `study-notes` and `work` in Typora:

**Case 1: the repository root is their parent folder** (leave "Local repository directory" empty or set it to the parent folder)

Set either option (setting both is recommended for clarity):

- **Only sync these folders / files**: `study-notes`
- **Do not sync these folders / files**: `work`

Result:

- Saving a file under `work` is **silently skipped** — no commit, no push, no status change.
- Saving a file under `study-notes` stages and commits only `study-notes`; changes under `work` or other root files are not included.
- Manual "Commit and push" and "Sync now" follow the same scope; `work` stays untracked / uncommitted locally.

**Case 2: only `study-notes` is a Git repository**

Set **Local repository directory** to the path of `study-notes` (other folders live outside the repo). Saving files under `work` is skipped automatically because they are outside the repository directory — no extra configuration needed.

**Note: if `work` was already committed / pushed before**

Sync scope only prevents `work` from being committed or pushed *from now on*. Files already tracked by Git must be untracked manually (local files are kept):

```bash
cd <repo dir>
git rm -r --cached work
```

Commit on the next save (or run a manual push) to remove `work` from the remote. If you do not want the remote to delete existing `work` files, you can also add `work` to `.gitignore` after the command above, but content previously pushed remains in the remote history. Startup pull still updates tracked files in the branch, so the only way to keep `work` completely out of sync is to stop tracking it.

### Notes and Troubleshooting

- **Git is required** and must be in `PATH`.
- **Credentials**: the plugin does not store passwords or tokens; it uses your system Git credential manager or SSH keys. If you have never authenticated for this repository, run `git pull` or `git push` manually in the repository directory from a terminal once; otherwise the plugin reports a Git authentication failure.
- **First-time commit identity**: configure `git config --global user.name` and `git config --global user.email` if you have not done so.
- **Excluding files**: by default the plugin runs `git add -A` within the sync scope (including additions, modifications, and deletions). Use `.gitignore` for large attachments, `node_modules`, etc.
- **Reusing an existing repository**: leaving "Remote repository URL" empty reuses the existing `origin` of the local repository (the current note folder by default).
- **Merge conflicts**: if a pull/rebase produces conflicts that cannot be resolved automatically, the plugin aborts the rebase and reports it; resolve them manually in the repository directory and save again.
- **Authentication failures / network errors / not a Git repository**: shown in notices and the status bar tooltip; identical errors are throttled for 60 seconds.
- **New settings not visible**: fully quit and reopen Typora after upgrading the plugin, and scroll down in the settings page.

### Development and Testing

```
src/main.ts              Plugin source (single file)
src/manifest.json        Plugin manifest (id: mr-garfy.git-autosync, repo: Mr-Garfy/Git-Auto-Sync)
build.mjs                esbuild build script (outputs dist/main.js, dist/manifest.json)
scripts/pack.mjs         Packs dist/ into plugin.zip (manifest.json + main.js at zip root)
scripts/install.mjs      Installs and enables the plugin for typora-community-plugin
.github/workflows/release.yml  Runs tests, packs, and creates a GitHub Release on version tags
test/e2e.mjs             End-to-end tests (mocked core runtime + real git repositories)
```

```bash
npm install --registry=https://registry.npmmirror.com
npm run build     # build into dist/
npm run pack      # build and pack plugin.zip (for the GitHub Release asset)
npm test          # 15 end-to-end tests
```

#### Publishing a New Version / Updating the Marketplace

1. Bump `version` in `src/manifest.json` (SemVer, e.g. `1.0.1`), commit, and push.
2. Create and push a matching tag:

   ```bash
   git tag 1.0.1
   git push origin main --tags
   ```

3. The GitHub Actions workflow (`.github/workflows/release.yml`) verifies the tag matches the manifest version, runs the tests, runs `npm run pack` to build `plugin.zip`, and creates a Release with that tag and asset.
4. After about a minute, confirm on the repository's Releases page that `plugin.zip` is attached (the asset name must be exactly `plugin.zip`).
5. For the first listing — or when the id, repo, name, description, or platforms change — open a PR to [typora-plugin-releases](https://github.com/typora-community-plugin/typora-plugin-releases) editing `community-plugins.json`. Version-only upgrades need no marketplace record change.

Manual release (without Actions): run `npm run pack`, create a tag and GitHub Release named after the version, and upload the generated `plugin.zip` (from the repo root) as the release asset.

Test coverage: settings UI read/write, initialization and startup pull, push on save, no empty commit without changes, pulling new remote commits at startup, retry after rejected push, pushing to a specified branch, automatic clone, first push to an empty remote, same-name conflict protection, silent skip when unconfigured, manual commands, invalid remote URL error handling, multi-folder sync scope (skip out-of-scope saves and never commit ignored folders), ignore-only configuration, skipping saves outside the repository directory, and commit message placeholders.

The build output `dist/main.js` is left unminified for easier review; during bundling, `@typora-community-plugin/core` and Node built-in modules are transformed into the plugin runtime's `window[Symbol.for("typora-plugin-core@v2")]` and `reqnode(...)`.
