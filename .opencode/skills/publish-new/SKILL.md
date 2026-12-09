---
name: publish-new
description: >-
  自动发布项目到 GitHub 和 npm。根据 git diff 自动推断版本号（conventional commits）。
  适用场景：项目开发完成需要发布新版本。
  常见触发：发布新版本、发布到 npm、publish、发布到 github

trigger_keywords:
  - 发布新版本
  - 发布到 npm
  - publish
  - npm publish
  - github publish
  - release

version: 1.1
author: qtgcy
---

# 发布新版本 (publish-new)

## 功能说明

自动完成以下步骤：
1. 查看 git diff 分析变更内容
2. 根据 conventional commits 推断版本号（feat→minor, fix→patch, BREAKING CHANGE→major）
3. 提交到 GitHub（含 tag 与 Release 正文）
4. 发布到 npm（发布前必须核对打包清单）

## 工作流程

### 步骤 1：查看 git 状态和 diff

```bash
git status
git diff --stat
```

### 步骤 2：分析变更类型

根据 diff 内容判断：

| 变更类型 | 版本号规则 |
|----------|-----------|
| feat: xxx | patch 或 minor |
| fix: xxx | patch |
| BREAKING CHANGE | major |
| docs: xxx | 不更新版本号，跳过 npm 发布 |
| chore: xxx | 不更新版本号，跳过 npm 发布 |

如果 diff 有多种类型，按最高级别更新。

### 步骤 3：确定版本号

读取当前 package.json 的 version，根据变更类型自增：
- major: x.0.0
- minor: x.y.0
- patch: x.y.z
- 无功能变更: 不更新版本号

**日历版本号例外**：若项目用「月.日」表示版本（如 v3.7.12 = 7 月 12 日），
不要按 semver 自增，按目标日期确定；并在发布当天打 tag。

### 步骤 4：更新 package.json 版本号

如果有功能变更（feat/fix/BREAKING CHANGE），修改 package.json 中的 version 字段，
并同步 package-lock.json 中的两处（顶层与 packages[""]）。

如果没有功能变更，只提交 GitHub，不发布 npm。

### 步骤 5：生成 commit message

- `feat: add new feature` → `feat: add new feature`
- `fix: bug fix` → `fix: resolve issue`
- 多个变更合并为 `chore: release v{x.y.z}`

### 步骤 6：提交 GitHub

```bash
git add <明确的文件路径>     # 不用 -A，避免把导出产物带进提交
git commit -m "{commit message}"
git checkout master
git merge dev --no-ff -m "chore: release v{x.y.z}"
git tag -a v{x.y.z} -m "v{x.y.z}"
git push origin master && git push origin v{x.y.z} && git push origin dev
```

### 步骤 7：写 Release 正文（格式必须照抄历史 release）

**先读历史**：`gh api repos/{owner}/{repo}/releases --jq '.[].body'`，或逐个 tag 读。
本项目（MemFS）的历史 release 正文骨架固定为：

```markdown
## New Changes of v{x.y.z}
> {一句彩蛋或引言}

**{一句话概括：这一版是什么性质、跨越多少 commit / 多少文件 / +N/-M 行}**

---

### ✨ 新功能
- **{要点}** — {说明}

### 🐛 修复
- **{要点}** — {说明}

### 📖 文档
- **{要点}** — {说明}

### 🛠 工程
- **{要点}** — {说明}

### MCP 配置

**npx (stdio):**
```json
{ "mcpServers": { "memfs": { "command": ["npx", "-y", "@qty/memfs"],
  "args": ["--memory-dir", "~/.memory", "--git-autocommit", "--duplicates"] } } }
```

**Streamable HTTP (client):**
```json
{ "mcpServers": { "memfs": { "transport": "http",
  "url": "http://localhost:3100/mcp?token=your-token" } } }
```

**SSE (client):**
```json
{ "mcpServers": { "memfs": { "transport": "sse",
  "url": "http://localhost:3100/sse?token=your-token" } } }
```

## Changelog

[查看 v{上一版} → v{x.y.z} 完整变更](https://github.com/{owner}/{repo}/compare/v{上一版}...v{x.y.z})
```

要点：
- 标题用 `## New Changes of vX`；紧跟一行 `> 引言`；再一段粗体概括（含 commit/文件/行数统计）。
- 分节固定用 emoji 标题：✨ 新功能 / 🐛 修复 / 📖 文档 / 🛠 工程（可视化导出再加 🖼️）。
- 统计数字取自 `git rev-list --count`、`git diff --shortstat`，不估。
- 结尾必须是 `## Changelog` + compare 链接，不是 `**Full Changelog**`。

创建与更新：
```bash
gh release create v{x.y.z} --title "v{x.y.z}" --notes-file notes.md
# 若 gh 走 GraphQL 报 EOF，改用 REST：
gh api --method POST repos/{owner}/{repo}/releases --input payload.json
gh api --method PATCH repos/{owner}/{repo}/releases/{id} --input payload.json
```

### 步骤 8：发布到 npm

**发布前必做：核对打包清单。**

```bash
npm pack --dry-run --registry https://registry.npmjs.org
```

看 `total files` 与 `package size`：本项目 3.8.1 基线是 44 个文件 / 小于 1 MB。
若出现几十 MB、出现 `export_coversation/`、`.docx`、`.npm-cache/`、会话 JSON，
说明本地产物混进了包——**必须先修好 `.npmignore` 再发**。

npm 不读 `.gitignore`（只有缺 `.npmignore` 时才回落去读它），所以 `.npmignore`
必须重复 `.gitignore` 的全部规则，再额外排除导出产物。仓库根目录已维护 `.npmignore`。

```bash
npm publish --registry https://registry.npmjs.org
```

## npmrc 与凭据（最容易踩坑的一节）

| 坑 | 现象 | 处理 |
|---|---|---|
| **npmrc 有两份** | `npm whoami` 报 ENEEDAUTH，但明明登录过 | 本机有两份：`%USERPROFILE%\\.npmrc` 与 MSYS HOME 下的 `C:\\msys64\\home\\<user>\\.npmrc`。用 `--userconfig` 显式指定凭据所在的那份 |
| **默认 registry 是镜像** | `npm view` 走 npmmirror，publish 也走了镜像 | 发布必须显式 `--registry https://registry.npmjs.org`；凭据按 registry 分键存 |
| **缓存目录 EPERM** | `npm view` 报 `EPERM ... npm-cache\\_cacache` | 沙箱内缓存目录不可写：`$env:npm_config_cache = Join-Path $env:TEMP 'memfs-npm-cache'` |
| **Web 登录 token 不能发** | `403 ... Two-factor authentication or granular access token with bypass 2fa enabled is required` | `npm login --auth-type=web` 拿到的令牌只能读。发布必须用 **granular access token**（权限限定到目标包 Read and Write + 勾选 bypass 2FA） |
| **令牌过期** | 同上 403 | granular token 有有效期，过期就重新申请 |

### 令牌怎么给 agent

**不要让用户把令牌贴进对话。** 安全做法是让值从生成它的进程直接落到磁盘：

```powershell
npm config set //registry.npmjs.org/:_authToken=npm_<token> --userconfig "<凭据所在 npmrc>"
```

agent 侧只验证 `npm whoami`（看用户名，不读令牌内容），不去 cat 令牌。

## 凭据记录

| Token | 创建日期 | 有效期 | 用途 |
|-------|---------|--------|------|
| npm_UI9N…（web login） | 2026-12-09 | 短期 | 仅 `npm whoami`，**无发布权** |
| npm_2c6z…（granular） | 2026-12-09 | 90 天 | 发布 @qty/memfs（Read and Write + bypass 2FA） |

**不要把完整令牌写进本文件**——只在需要时用 `npm config set` 从环境取。
Token 来源：npmjs.com → Access Tokens → Granular Access Token。

## 注意事项

- ⚠️ 发布前先运行测试（`npm test` 或对应 test_*.mjs）；派生子进程的用例在受限沙箱里可能 `spawn EPERM`，那是环境限制不是代码失败
- ⚠️ `git add` 用明确路径，不要 `-A`
- ⚠️ npm 发布后注册表异步处理，`npm view versions` 短时间仍看不到新版本，等几分钟再查
- ⚠️ 如果是首次发布，使用 `--access public`
- ⚠️ scoped 包默认 `latest` 标签会跟着新版本走；确认 dist-tags 与预期一致

## 输出格式

### 有功能变更（发布 npm）

```
✅ 已发布 v{版本号}
- GitHub: https://github.com/{owner}/{repo}/releases/tag/v{版本号}
- npm: https://www.npmjs.com/package/{package-name}
```

### 无功能变更（仅提交 GitHub）

```
✅ 已提交 GitHub
- GitHub: https://github.com/{owner}/{repo}
- npm: 无功能更新，跳过发布
```
