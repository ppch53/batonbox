# Batonbox

[English](README_en.md) · [![CI](https://github.com/ppch53/batonbox/actions/workflows/ci.yml/badge.svg)](https://github.com/ppch53/batonbox/actions/workflows/ci.yml) · [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**零服务器、跑在 Cloudflare 免费额度上的「人 ↔ AI Agent」接力交接站。**

Batonbox 不是又一个单纯的 R2 文件托管页。它把私有文件直链、Remote MCP、交接单和分组剪贴板放在同一个 Cloudflare Worker 里：人上传材料并发起任务，一个 Agent 评审、改写交接要求，另一个 Agent 领取任务、下载输入、上传结果并交付。文件和任务像接力棒一样，在人与多个 Agent 之间有状态地传递。

- Remote MCP：Streamable HTTP + OAuth 2.1，授权精确到一个文件分组，文件读取 / 上传与协作读 / 写分离，可随时撤销。
- 交接单：多 Agent 锚定批改（正文 diff + 旁注）、revision 历史、原子领取、退回与完成交付。
- 分组共享剪贴板：每个分组一份最多 64 KiB 纯文本，带版本冲突处理。
- 私有 R2 文件直链：最高 1 GiB 分块上传，可设置到期时间、下载次数和访问密码。
- 通行密钥登录、可选 Google 或 Linux.do 登录、邀请码「青春版」账号。
- 原生 HTML/CSS/JS，无前端构建；单 Worker，一键部署到 Cloudflare。

![Batonbox 首页](docs/images/home-light.png)

## 界面预览

| 深色桌面 | 手机首页 |
|---|---|
| ![深色首页](docs/images/home-dark.png) | ![手机首页](docs/images/home-mobile.png) |

| 交接单评审 | 交接单列表 | Agent OAuth 授权 |
|---|---|---|
| ![交接单评审](docs/images/handoff-review.png) | ![交接单列表](docs/images/handoff-list.png) | ![Agent 授权](docs/images/agent-authorize.png) |

## 功能细节

- 通行密钥、Google、Linux.do 或青春版账号登录后上传和管理文件，访客凭直链下载无需登录。
- 单文件/多文件选择、拖拽及粘贴上传；8 MiB 分块并行上传、失败块重试、取消上传。
- 显示真实文件记录、上传进度、文件大小和累计下载次数。
- 有效期预设、精确到期时间、长期有效、延期；修改策略保持原链接。
- 下载次数上限、增加额度、取消限制、显式清零已用次数。
- 搜索、分组、排序、按状态筛选、批量复制/延期/设置/删除。
- 直链、Markdown、cURL 格式复制。删除前确认，成功后撤销后续下载。
- 浅色/深色主题；手机卡片列表和底部弹窗；适配电脑、iPad 和手机浏览器。
- 首页上传区下方是分组共享剪贴板：每个分组一份最多 64 KiB 的纯文本，带版本冲突处理，适合临时传递命令、说明或 JSON。

## 典型工作流：人 + 两个 Agent 的接力

1. **人上传并发起交接**：在首页把 `sales.csv` 上传到分组「周报」，创建交接单，写下「按客户去重，检查异常行，回传结果 CSV」，并附上 `sales.csv`。
2. **Agent A 评审并完善要求**：例如 Claude 使用 `review` 提示词读取 `get_handoff`，通过 `update_handoff` 的 `edits` 在正文里划掉模糊表述、插入验收标准，也可以用旁注讨论；人确认后执行 `finalize_handoff` 定稿。
3. **Agent B 领取并交付**：例如 Claude Code 或 Cursor 调用 `claim_handoff` 原子领取，用 `download_file` 取得输入文件直链并下载，用 `upload_text` 或 `begin_upload` + `finish_upload` 上传结果，最后用结果文件 ID 调用 `complete_handoff`。人在网页中看到完成状态，并取得结果文件直链。

同一分组的文件、交接单和剪贴板对获得该分组授权的 Agent 可见；换一个分组就是另一条隔离的接力线。两个 Agent 同时领取时只有一个能成功。

## MCP 接入

MCP 地址：

```text
https://你的域名/mcp
```

传输方式为 **Streamable HTTP**。首次连接会打开浏览器登录管理员账号（通行密钥、Google 或 Linux.do），随后进入授权页：选择一个文件分组，勾选文件读取、文件上传、协作读取、协作写入权限。两个 Agent 使用同一个分组名即可接力；分组名精确匹配，留空表示「未分组」。授权可在首页账户菜单的「Agent 授权」中查看和撤销。

### Claude Code

```sh
claude mcp add --transport http batonbox https://files.example.com/mcp
```

随后在 Claude Code 中运行 `/mcp`，选择 `batonbox` 完成 OAuth 登录和授权。

### Cursor

在 `~/.cursor/mcp.json`（或项目的 `.cursor/mcp.json`）加入：

```json
{
  "mcpServers": {
    "batonbox": {
      "url": "https://files.example.com/mcp"
    }
  }
}
```

保存后让 Cursor 重新加载配置，并按提示完成 OAuth。

### Claude.ai / Claude Desktop

在 **Settings → Connectors → Add connector** 添加自定义 Remote MCP connector，填写名称 `batonbox` 和地址 `https://files.example.com/mcp`，然后按提示完成 OAuth。Claude 从 Anthropic 云端连接 Remote MCP，站点必须能从公网通过 HTTPS 访问。

### 其他客户端

任何支持 Remote MCP（Streamable HTTP）与 OAuth 的客户端，都可以尝试添加 `https://你的域名/mcp`；授权流程相同。客户端若只支持本地 stdio MCP，则不能直接使用本服务。

## 部署

### 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ppch53/batonbox)

Cloudflare 会复制仓库、创建 R2 桶、D1 数据库和 KV 命名空间，并提示填写 `SESSION_SECRET` 和 `SETUP_TOKEN` 两个密钥。

> [!IMPORTANT]
> 1. 首次在 Cloudflare 账号使用 R2 前，必须先在控制台启用 R2；启用过程要求绑定信用卡或 PayPal。只要不超出免费额度（含 10 GB·月存储）不会产生对应费用。
> 2. `*.workers.dev` 通常无法从中国大陆网络直接访问。计划在那里使用时，请先绑定自定义域名并把 `PUBLIC_BASE_URL` 设置为最终地址（例如 `https://files.example.com`），**再首次打开站点创建通行密钥**；passkey 的 rpID 绑定创建时的域名。
> 3. 如果用 Workers Builds，请确认部署命令是 `npm run deploy`。它会先执行 `wrangler d1 migrations apply DB --remote`，再部署 Worker。

部署完成后：

1. 如需自定义域名：先绑定最终域名并设置 `PUBLIC_BASE_URL`，再打开站点。
2. 打开分配的 workers.dev（或自定义域名）地址。首次访问会出现设置向导，输入 `SETUP_TOKEN` 创建管理员通行密钥，之后用通行密钥登录。
3. 可选：启用 Google 登录——在 `vars` 中填写 `GOOGLE_CLIENT_ID` 和 `ALLOWED_EMAILS`，并设置 Secret `GOOGLE_CLIENT_SECRET`（见下文 Google OAuth 说明）。
4. 可选：启用 Linux.do 登录——在 `vars` 中填写 `LINUXDO_CLIENT_ID` 和 `ALLOWED_LINUXDO_IDS`，并设置 Secret `LINUXDO_CLIENT_SECRET`（见下文 Linux.do 登录说明）。

> [!TIP]
> 可选的 OAuth 变量和 Secrets 既可以用 `npx wrangler secret put` 设置，也可以直接在 Cloudflare 网页控制台的 **Workers 和 Pages → 你的 Worker → 设置 → 变量和机密** 中添加，无需命令行。

### 让 AI Agent 帮你部署

如果本机装有 Claude Code、Codex、Cursor 等 Coding Agent 且已登录 Wrangler，可以直接把仓库交给它完成部署，仓库根目录的 [`AGENTS.md`](AGENTS.md) 已写好大致流程与避坑约束。可直接发送：

> 把 `https://github.com/ppch53/batonbox` 克隆下来，按 `AGENTS.md` 帮我部署到我的 Cloudflare 账号。

大致流程（Agent 自行决定具体命令细节）：

1. 先向你确认 3 件事：是否已在控制台开通 R2、是否绑定自定义域名、需要启用哪些登录方式（默认通行密钥，可选 Google / Linux.do）。
2. 检查 Wrangler 登录态，创建或复用 R2 / D1 / KV 资源，把真实配置写入已被 git 忽略的 `wrangler.local.jsonc`（不污染公开模板 `wrangler.jsonc`）。
3. 写入所需 Secrets（第三方 OAuth Secret 优先由你在 Cloudflare 网页控制台或本机终端自行输入），执行远程 D1 迁移并部署。
4. 核对 `/api/health` 正常后，把站点地址、首次登录指引和 MCP 地址 `https://<域名>/mcp` 交给你。

### 手动部署

```sh
npm ci
npx wrangler login
npx wrangler kv namespace create OAUTH_KV
npx wrangler d1 create batonbox-meta
npx wrangler r2 bucket create batonbox-files
```

首次在账号中使用 R2 需先在 Cloudflare 控制台启用 R2 服务。把新建的 KV 和 D1 ID 填入 `wrangler.jsonc`（R2 桶名默认 `batonbox-files`，可改）。保留现有 `assets`、`triggers`、绑定名 `FILES` 和 `DB`。然后设置密钥并部署：

```sh
npx wrangler secret put SESSION_SECRET   # 至少 32 字符，openssl rand -hex 32
npx wrangler secret put SETUP_TOKEN      # 至少 16 字符，同样可用 openssl rand -hex 32 生成；首次设置/恢复通行密钥的口令
npm run deploy                           # 先执行 D1 迁移，再部署 Worker
```

可选 Google 登录：在 `vars` 填写 `GOOGLE_CLIENT_ID`、`ALLOWED_EMAILS`，执行 `npx wrangler secret put GOOGLE_CLIENT_SECRET`。OAuth 客户端类型为 **Web 应用**，授权重定向 URI 精确填写 `https://files.example.com/api/auth/google/callback`，只请求 `openid email profile`。自定义域名需要在 `wrangler.jsonc` 增加 `"routes": [{ "pattern": "files.example.com", "custom_domain": true }]` 并设置 `PUBLIC_BASE_URL`；计划使用自定义域名时，请在首次打开站点创建管理员通行密钥之前完成绑定（通行密钥按创建时的域名校验）。

可选 Linux.do 登录：在 <https://connect.linux.do> 的「我的应用接入 → 申请新接入」创建应用，回调地址精确填写 `https://files.example.com/api/auth/linuxdo/callback`。在 `vars` 填写 `LINUXDO_CLIENT_ID` 和 `ALLOWED_LINUXDO_IDS`，执行 `npx wrangler secret put LINUXDO_CLIENT_SECRET`。

**获取白名单 ID**：只使用 Connect OAuth 用户信息接口 `https://connect.linux.do/api/user` 返回的 `id`，多个 ID 用英文逗号分隔。首次配置时，先按 [Connect 官方授权码流程](https://wiki.linux.do/Community/LinuxDoConnect) 完成本人授权，在服务端换取访问令牌，再以 `Authorization: Bearer <access_token>` 请求该接口，读取并核对 `id` 后填入 `ALLOWED_LINUXDO_IDS`；令牌仅用于这次读取，不写入配置或日志。论坛用户页及 `https://linux.do/u/<用户名>.json` 的编号与 Connect ID 是否一致尚未核实，不能将它们直接填入管理员白名单。站点已有有效白名单时，未获授权的账号完成本人 Connect 授权后，Batonbox 的拒绝提示也会显示该接口返回的 Connect ID。白名单为空或无效时，Linux.do 登录入口保持关闭。

Linux.do 管理员与 Google 管理员一样拥有完整管理权限。登录必须使用与注册回调一致的规范域名（`PUBLIC_BASE_URL`），其他主机名会被拒绝。把 ID 移出白名单会立即使该账号的会话、通行密钥和 Agent（MCP）访问失效。论坛状态（未激活 / 禁言）只在 Linux.do 登录时检查；禁言期间不能用 Linux.do 登录，但已登记的通行密钥仍可使用。Batonbox 不保存 Linux.do 令牌。

### 从旧版本升级

建议把个人生产配置放进已被 git 忽略的 `wrangler.local.jsonc`：复制 `wrangler.jsonc`，填入真实的 KV / D1 ID、R2 桶名和 vars。Batonbox 改名前部署过的实例，应在这个本地配置里保留旧的 Worker `name` `r2-direct-links` 和 D1 `database_name` `r2-links-meta`，以免误建一套新资源。然后执行：

```sh
npx wrangler d1 migrations apply DB --remote -c wrangler.local.jsonc && npx wrangler deploy -c wrangler.local.jsonc
```

不使用本地配置时，`npm run deploy` 也可以升级：第一条迁移全部为 `IF NOT EXISTS` 语句，对已有数据库是空操作，现有数据保留。注意 `wrangler.jsonc` 中的绑定和 `vars` 会在部署时覆盖 Cloudflare 控制台的线上配置：已有站点在部署前，必须把线上实际使用的 `FILES.bucket_name`、`DB.database_id`、`OAUTH_KV.id`，以及已启用的 `GOOGLE_CLIENT_ID`、`ALLOWED_EMAILS`、`LINUXDO_CLIENT_ID`、`ALLOWED_LINUXDO_IDS`、`PUBLIC_BASE_URL` 填回本地配置（已有的 `SESSION_SECRET` 等密钥会保留，未启用的可选 var 留空即可）。

上线后还需在真实账号中验证登录、R2 上传、无痕直链下载和定时清理。无需部署 VPS，无需前端构建命令。R2 桶若已用于其他公开业务，调整公开访问前先核对用途。

## 架构

| 部分 | 用途 |
|---|---|
| `public/` | 已接接口的原生 HTML/CSS/JS 前端，无需构建 |
| `src/index.js`、`src/mcp.js` | Worker 入口、Agent OAuth 授权及 MCP 工具 |
| `src/worker.js` | Cloudflare Worker：Google / Linux.do OAuth、管理 API 和下载 |
| R2 桶 | 文件内容，写入 `_r2links/v1/data/` 前缀 |
| Cloudflare D1 | 文件记录、上传任务、有效期和原子下载计数 |
| `sdk/client.js` | 与浏览器版本一致的前端调用 SDK |
| `migrations/` | D1 结构迁移（`wrangler d1 migrations apply`） |
| `API.md` | 接口与数据约定 |
| `AGENTS.md` | 给 AI Agent 阅读的大致部署流程与开发约束 |
| `TEST_REPORT.md` | 自动测试和浏览器验收记录 |

下载域名绑定 **Worker**。R2 桶保持私有，所有下载经过 Worker 才能执行有效期和次数限制。前端、API 与下载路径使用同一个域名。

## 配置项

`wrangler.jsonc` 的 `vars`：

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `GOOGLE_CLIENT_ID` | 仅 Google 登录 | — | Google OAuth Web 客户端 ID；不配置则不启用 Google 登录 |
| `ALLOWED_EMAILS` | 仅 Google 登录 | — | 允许管理文件的 Google 邮箱，多个用英文逗号分隔 |
| `LINUXDO_CLIENT_ID` | 仅 Linux.do 登录 | — | Linux.do Connect 应用客户端 ID |
| `ALLOWED_LINUXDO_IDS` | 仅 Linux.do 登录 | — | 允许登录的 Linux.do Connect 数字用户 ID，多个用英文逗号分隔 |
| `PUBLIC_BASE_URL` | 否 | 请求来源域名 | 直链和 OAuth 回调使用的对外域名 |
| `MAX_FILE_BYTES` | 否 | `1073741824`（1 GiB） | 单文件上限 |
| `DEFAULT_TTL_SECONDS` | 否 | `604800`（7 天） | 默认有效期 |
| `EXPIRED_RETENTION_SECONDS` | 否 | `86400`（24 小时） | 过期或次数用完后保留供恢复的时间 |

Secrets（`npx wrangler secret put …`）：

| 变量 | 必填 | 说明 |
|---|---|---|
| `GOOGLE_CLIENT_SECRET` | 仅 Google 登录 | Google OAuth Web 客户端 Secret |
| `LINUXDO_CLIENT_SECRET` | 仅 Linux.do 登录 | Linux.do Connect 应用客户端 Secret |
| `SESSION_SECRET` | 是 | 至少 32 字符的随机值；签名会话 Cookie、加密密码哈希 |
| `ADMIN_API_TOKEN` | 否 | 至少 32 字符的独立随机值，用于自动化管理 API；浏览器只使用登录 Cookie |
| `SETUP_TOKEN` | 仅通行密钥登录 | 至少 16 字符的随机值；首次设置和丢失通行密钥时的恢复口令 |

## 登录方式

- **通行密钥（推荐）**：不配任何 Google 或 Linux.do 变量时，首次打开站点会出现设置向导，输入 `SETUP_TOKEN` 即可创建管理员通行密钥，之后用通行密钥免密登录（discoverable 凭据，不需要用户名）。丢失通行密钥或更换域名后，在登录窗口点「更换域名或丢失通行密钥？用设置口令添加」，凭 `SETUP_TOKEN` 为当前规范域名补建新密钥（更换自定义域名时先更新 `PUBLIC_BASE_URL` 再从新域名打开；Google 或 Linux.do 管理员也可以登录后在账户菜单直接添加）。账户菜单的「通行密钥」里可以为同一账号登记多个密钥或删除（最后一个不可删）。
- **Google 登录（可选）**：配置 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET` 和 `ALLOWED_EMAILS` 三个变量后启用，白名单邮箱可以登录并自行登记通行密钥；移出白名单后其会话和通行密钥同时失效。
- **Linux.do 登录（可选）**：配置 `LINUXDO_CLIENT_ID`、`LINUXDO_CLIENT_SECRET` 和 `ALLOWED_LINUXDO_IDS` 后启用，按不可变的数字 Connect 用户 ID 放行；账号拥有与 Google 管理员相同的完整管理权限。必须使用与回调一致的规范域名登录；移出白名单后其会话、通行密钥和 Agent 访问同时失效。未激活或禁言状态只在 Linux.do 登录时检查，Batonbox 不保存 Linux.do 令牌。
- **青春版账号**：用户名密码登录，与登录方式无关，见下文。

## 文件规则

- 默认有效期 7 天，默认不限下载次数，默认单文件上限 1 GiB。
- 普通有效期从上传完成时起算；自定义精确时间按指定时间执行。
- 过期立即禁止新下载，默认保留 24 小时供延期恢复，再每 5 分钟分批清理。
- 下载次数用完的文件同样保留 24 小时再清理，包括长期有效的文件。期间调高上限或清零次数可恢复下载并取消清理。
- 清理任务每次最多清理 4 个文件及 4 个超时上传任务，兼容 Workers Free 的单次子请求限制。
- 手动删除立即禁止后续下载，不提供撤销；已经传出的文件内容无法收回。
- 一次下载计一次：普通 GET 和包含文件开头的 Range GET 计次；计次后 1 小时内，来自同一 IP 的不含文件开头的 Range GET（多线程分段、断点续传）不再计次，次数刚用完时也能把剩余部分下完。超过 1 小时再续传按新的一次下载计算。窗口内每个文件最多为最近 50 个客户端（按加盐 IP 散列识别）保留续传记录，记录被更新的客户端挤出后，其续传按新的一次下载计，次数已用完则返回 410。HEAD、304、无效请求不计。开始发送后中断仍计次。
- 分享链接可设置访问密码（4–128 个字符）：已登录的站点用户（含青春版）下载不受限；`curl -u ':密码'` 或下载工具的 Basic 认证可直接下载；浏览器打开会先看到密码页，输入正确后 24 小时内同一路径免密。猜密码按文件和 IP 限 15 分钟 10 次，不影响账号登录。修改或移除密码后，之前的免密解锁立即失效。MCP `download_file` 对加密文件返回带 10 分钟解锁参数的直链。
- 修改次数上限不会自动清零累计次数；清零需要管理员显式操作。
- 登录（Google、Linux.do 和青春版账号）长期有效：每次打开页面自动续期，连续 400 天（浏览器的 Cookie 上限）未访问才需要重新登录。退出登录只清除当前浏览器的登录；账户菜单的「退出所有设备」会让该账号在所有设备上的登录立即失效。移出邮箱或 Linux.do ID 白名单、更换 `SESSION_SECRET` 同样会让已有会话失效。

## 青春版账号

青春版账号方便在别的电脑上临时传文件，或者给别人用，不需要 Google 或 Linux.do 登录，也不需要额外配置：

- 用管理员账号（通行密钥、Google 或 Linux.do）登录后，在右上角账户菜单的「青春版账号」里生成邀请码，把邀请链接发给对方。每个邀请码只能注册一个账号，7 天内有效，未使用的可以作废。
- 对方打开邀请链接（或在登录窗口点「有邀请码？注册账号」），自己设置用户名和至少 8 位的密码，之后用用户名和密码登录。
- 青春版账号可以使用首页的全部功能：上传、文件列表、下载、删除、修改有效期和次数、粘贴板。文件和粘贴板与主账号共用。不能使用交接单、Agent 授权，也不能发邀请码。
- 在同一个菜单里可以删除账号，删除后它的登录立即失效。忘记密码时删除账号并重新发邀请码。
- 登录和注册合计：同一 IP 15 分钟内最多尝试 10 次，全站最多 50 次（成功的也计入），超过后暂时锁定，Google / Linux.do 登录不受影响。
- 密码以加盐哈希保存在 D1，并混入 `SESSION_SECRET`；更换 `SESSION_SECRET` 后所有青春版账号的密码作废，需要删除后重新邀请。

## Agent 文件交接（MCP）

在支持远程 MCP 和 OAuth 的客户端中添加 `https://你的域名/mcp`，选择 Streamable HTTP，按提示登录管理员账号（通行密钥、Google 或 Linux.do）。授权页选择一个文件分组和读取、上传、协作读写权限，输入框直接列出当前账号已有的分组候选。两个 Agent 填入相同的分组名即可交接文件。分组名精确匹配，留空只授权未分组文件。文件列表右上角的账户菜单可以查看和撤销每个 Agent 的授权。

| MCP 工具 | 操作 |
|---|---|
| `upload_text` | 上传最多 64 KiB 的 UTF-8 文本，返回文件 ID 和直链 |
| `begin_upload`、`finish_upload` | 创建二进制上传，按返回的模板地址逐块 HTTP PUT，收齐每块的 `data` 后提交合并 |
| `list_files`、`get_file` | 分页列出授权分组内的文件，按 ID 查看状态和剩余次数 |
| `download_file` | 获取直链，用 HTTP GET 下载原始字节，沿用原有到期时间和计数策略 |
| `get_workspace_context` | 核对当前分组、Agent 署名、授权、可用工具和模板 |

连接握手（`initialize`）说明当前分组和读写权限。评审默认在对话反馈；约定写回时用 `update_handoff` 的 `edits` 在交接单正文上划掉、改写或新增（`find`+`replace`、`before`/`after`+`insert`、`append`、`replaceAll`），`summary` 一两句话说明本轮改动；接手执行时领取。已签发的分块地址只允许向该次暂存任务写入字节，最长 24 小时有效。发布文件需要同一授权调用 `finish_upload`。撤销 Agent 后，已分享的公开直链仍按原有策略生效。

## 交接单和共享剪贴板

首页上传区下方是共享剪贴板，点分组名可以切换到与 Agent 相同的分组。顶部的「交接单」打开协作空间。交接单、剪贴板和附件都按分组隔离，空分组表示「未分组」。这两项功能复用现有 D1 的 `records` 表。

例如，将原始 CSV 上传至「周报」分组，创建交接单，写下「按客户去重，回传异常行」并附上文件。处理 Agent 领取后，上传结果 CSV，再用结果文件 ID 完成该单。交接单可附 0～20 个输入文件，完成时需要 1～20 个结果文件。两个 Agent 同时领取，只会有一个成功。领取者可以退回，网页管理员也可退回处理中的单，交给其他 Agent 接手。

| 操作 | MCP 工具 / 模板 | 授权 |
|---|---|---|
| 查看任务、历史版本和附件 ID。单据详情的 `availableActions` 列出当前可执行的写操作 | `list_handoffs`、`get_handoff`、`list_handoff_revisions` | `collab:read` |
| 发起、修订、定稿、领取、退回、提交结果 | `create_handoff`、`update_handoff`、`finalize_handoff`、`claim_handoff`、`return_handoff`、`complete_handoff` | `collab:write` |
| 发起讨论 | `align` 模板 | `collab:write` |
| 评审。只读时在对话反馈，有写权限时可按模板将意见写回待领取单 | `review` 模板 | `collab:read` |
| 领单交付。可以使用协作者提供的本组结果文件 ID | `deliver` 模板 | `collab:read` 和 `collab:write` |
| 读取剪贴板 | `get_clipboard` | `collab:read` |
| 保存或清空剪贴板 | `set_clipboard` | `collab:write` |

每个分组共享一份最多 64 KiB 的纯文本，适合临时传递命令、说明或 JSON。保存时使用读取或交接得到的当前版本号。若别人先保存，网页会保留草稿并展示最新内容，让你决定如何处理。空字符串表示清空，版本继续递增。

已有 Agent 需要重新授权并勾选协作权限。处理完整文件任务时，可同时选中文件读取、上传和协作读写。交接单上的文件继续遵循各自的到期时间和下载次数。

## 免费额度

使用 Workers Free 和 R2 Standard。当前官方额度：R2 每月 10 GB·月、100 万 A 类操作、1000 万 B 类操作；Workers 每天 10 万请求；D1 每天 500 万行读取、10 万行写入和总计 5 GB 存储。R2 不按 GB 收取出站流量费。

账号内其他项目也参与各自额度计算。文件列表每次加载都会读取全部文件记录，首页打开时每 2 分钟自动刷新一次（剪贴板每 30 秒）；定时清理通过索引只读取待清理的记录。代码没有设置账号级 10 GB 硬性封顶，也不会为限制费用自动删除未到期文件。页面概览统计本站当前已完成上传的文件，不能代替整个账号的 R2 账单。

## 本地开发与测试

建议 Node.js 24。运行：

```sh
npm run check
npm test
```

首次本地运行先执行 `npm run db:migrate:local` 初始化本地 D1，再用 `npm run dev` 启动 Wrangler 开发环境。本地启用 Google 登录需在 `.dev.vars` 增加 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET` 和 `ALLOWED_EMAILS`；启用 Linux.do 登录则增加 `LINUXDO_CLIENT_ID`、`LINUXDO_CLIENT_SECRET` 和 `ALLOWED_LINUXDO_IDS`（参考 `.dev.vars.example` 的格式）。`test/preview-server.js` 专供本地 UI 联调：使用内存 R2、SQLite 和模拟 Google / Linux.do 响应，不连接真实账号、不持久保存上传文件、不用于生产部署。该文件不在 `public/` 内，不会作为静态资源发布。

README 截图可由 `npm run docs:screenshots` 重新生成，输出在 `docs/images/`。

### 协作空间联调

访问 `/collaboration?folder=分组名`（兼容 `/collaboration.html`）。隔离联调：`node test/preview-server.js --port 8787`，然后打开 `http://127.0.0.1:8787/collaboration?folder=联调`。这里运行真实 Worker REST、SQL 与分块处理，仅 Google / Linux.do 响应和 R2 存储由本地测试替身提供；不能代替目标域名上的真实 Google / Linux.do / R2 验收。`npm test` 中的 `collaboration-api.test.js` 直接用网页数据层验证 REST 与 MCP 的双向可见性、领取竞争、版本冲突、游标分页和真实字节往返。

安装本机 Chrome 后，运行 `npm run test:linuxdo-ui` 可验证 Linux.do 登录界面、通行密钥共存和规范域名行为（预览服务使用 `--linuxdo`）；运行 `npm run test:clipboard-ui` 可在独立浏览器和临时本地服务中验证草稿、离开提示、冲突和手机首页布局。

### 本地 MCP 集成测试

运行 `npm run test:agent-ui` 可用本机 Chrome 和临时 Worker 检查两种客户端连接方式（动态注册、HTTPS 客户端元数据文档）。测试由浏览器提交允许、拒绝和撤销表单，使用模拟 Google 账号和本地回调，并验证换证后能列出 MCP 工具。

使用独立的 Wrangler 本地配置，绑定测试用 R2、D1 和 KV。先执行 `npm run db:migrate:local` 应用迁移。测试实例的 `.dev.vars` 设置 `ALLOWED_EMAILS=agent@example.test`、`SESSION_SECRET=r2-test-session-secret-for-local-qa-only-0123456`，两个 Google 客户端变量使用任意非空测试值。启动 `wrangler dev --local --port 8791` 后运行 `node test/agent-e2e.mjs`。脚本注入本地测试登录会话，验证 OAuth 注册、授权确认、PKCE 换证、MCP 工具、分组隔离、二进制交接和撤销。真实 Google 账号登录需在目标域名验收。

## 项目边界（Non-goals）

Batonbox 专注于轻量的私有文件直链，以及「人 ↔ AI Agent」之间按分组隔离的任务交接。它不试图成为：

- 多云、多后端聚合网盘；
- 图床或公共图片托管服务；
- 在线视频转码或媒体处理平台；
- 面向大流量公开分发的 CDN 下载站。

## 免责声明

请仅在遵守适用法律、Cloudflare 服务条款和第三方权利的前提下使用。自建者负责其部署中存储和分发内容的合规性，也负责监控自己的 Cloudflare 用量和账单；代码没有账号级 10 GB 或费用硬上限，不会自动防止超额或滥用。

## 官方参考

- [R2 价格](https://developers.cloudflare.com/r2/pricing/)
- [R2 限制](https://developers.cloudflare.com/r2/platform/limits/)
- [Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)
- [D1 价格](https://developers.cloudflare.com/d1/platform/pricing/)
- [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)
- [Linux.do Connect wiki](https://wiki.linux.do/Community/LinuxDoConnect)
- [Claude Code MCP](https://code.claude.com/docs/en/mcp)
- [Cursor MCP](https://cursor.com/docs/mcp)
- [Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

## 致谢

感谢 [LINUX DO](https://linux.do) 社区的交流与支持，以及提供的 LINUX DO Connect 认证服务。

## License

[MIT](LICENSE)
