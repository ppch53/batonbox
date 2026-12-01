# Batonbox API v2.3

生产界面和 API 同域部署。浏览器导入 `public/client.js` 并调用 `createClient()`。管理接口由登录 Cookie 鉴权（本地管理员通行密钥、Google 或 Linux.do 账号，或用邀请码注册的青春版账号）；青春版账号访问 `/api/handoffs`、`/api/accounts`、`/api/invites` 返回 403 `ACCOUNT_LIMITED`，也不能打开 Agent 授权页面；可选自动化令牌使用 `Authorization: Bearer <ADMIN_API_TOKEN>`。

## 路由

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/health` | 绑定与数据库结构就绪检查 |
| GET | `/api/session` | 登录状态、用户资料（青春版账号带 `limited: true`，本地管理员带 `local: true`）、上传配置、登录方式开关：`passwordLogin`（存在邀请码或账号）、`googleLogin`、`linuxdoLogin`、`passkeyLogin`、`setupRequired`（未设置且未配 Google/Linux.do）、`setupAvailable`（`SETUP_TOKEN` 已配置）、`canonicalOrigin`（站点规范地址，配置 `PUBLIC_BASE_URL` 时指向它） |
| GET | `/api/auth/google` | 浏览器整页跳转启动 Google 登录；`next` 可指定登录后回跳目标，仅接受本站 `/collaboration`、`/collaboration.html`、`/agent/authorize`、`/agent/grants` 开头的同源相对路径（否则按 `view`/`folder` 或首页处理）；未配置 Google 时 404 `GOOGLE_DISABLED` |
| GET | `/api/auth/google/callback` | Google 回调，成功或失败后重定向首页 |
| GET | `/api/auth/linuxdo` | 浏览器整页跳转启动 Linux.do 登录；`next`/`view`/`folder` 规则同 Google；未配置时 404 `LINUXDO_DISABLED`；非规范主机返回 303 `/?login_error=LINUXDO_USE_CANONICAL_ORIGIN` 且不写 Cookie |
| GET | `/api/auth/linuxdo/callback` | Linux.do 回调，成功或失败后重定向首页 |
| POST | `/api/auth/password` | 青春版账号登录，JSON `{ username, password }`；错误 401，尝试过多 429（带 `Retry-After`） |
| POST | `/api/auth/register` | 用邀请码注册并登录，JSON `{ code, username, password }`；201。400 `INVALID_INVITE` / `INVALID_USERNAME` / `INVALID_PASSWORD`，409 `USERNAME_TAKEN`，429 同上 |
| GET | `/api/accounts` | 仅主账号：`{ accounts: [{ username, createdAt }], invites: [{ code, createdAt, validUntil }] }` |
| POST | `/api/invites` | 仅主账号：生成一个一次性邀请码，7 天内有效；201 `{ code, createdAt, validUntil }` |
| DELETE | `/api/invites/:code` | 仅主账号：作废邀请码 |
| DELETE | `/api/accounts/:username` | 仅主账号：删除青春版账号，其会话立即失效 |
| POST | `/api/auth/passkey/options` | 通行密钥登录：返回 authentication options 并写入 5 分钟挑战 Cookie |
| POST | `/api/auth/passkey/verify` | 校验断言，成功建立会话；401 `PASSKEY_UNKNOWN` / `PASSKEY_INVALID` / `WEBAUTHN_STATE_INVALID` / `PASSKEY_CHANGED`（凭据并发变化），403 `ACCOUNT_NOT_ALLOWED` |
| POST | `/api/setup/passkey/options` | 首次设置/恢复：JSON `{ token, name? }`，返回 registration options；401 `INVALID_SETUP_TOKEN`，未配置 `SETUP_TOKEN` 时 404，429 限流同账号登录 |
| POST | `/api/setup/passkey/verify` | 校验注册响应，创建本地管理员（首次）并登记通行密钥，建立会话 |
| GET | `/api/passkeys` | 当前用户（非青春版）的通行密钥 `[{ id, label, createdAt, lastUsedAt }]` |
| POST | `/api/passkeys/options` / `/api/passkeys/verify` | 为当前登录用户登记新通行密钥；verify JSON `{ response, label? }` |
| DELETE | `/api/passkeys/:id` | 删除自己的通行密钥；本地管理员的最后一个返回 409 `LAST_PASSKEY` |
| DELETE | `/api/session` | 退出浏览器管理会话 |
| GET | `/api/folders` | 当前登录会话（不含仅 Bearer 令牌）可见的已有分组候选 `{ items: string[] }`：合并文件记录、共享剪贴板，管理员会话额外合并交接单分组与本人 OAuth 授权分组；去重排序，最多 50 项；未登录 401 |
| GET | `/api/dashboard?page=0&q=关键词&filter=all&sort=created_desc` | 管理页使用，每页 50 条，返回 items、hasMore 和全库 totals |
| GET | `/api/files?limit=50&cursor=...` | 列出私人文件，最多每页 100 条 |
| GET | `/api/files/:id` | 获取一个文件状态 |
| POST | `/api/uploads` | 创建分块上传任务 |
| PUT | `/api/uploads/:id/parts/:n` | 上传原始二进制分块，编号从 1 开始 |
| POST | `/api/uploads/:id/complete` | 合并分块、校验大小、生成文件记录 |
| DELETE | `/api/uploads/:id` | 取消上传并清理暂存数据 |
| PATCH | `/api/files/:id` | 设置有效期、下载限制、清零计数、访问密码 |
| DELETE | `/api/files/:id` | 删除并撤销链接，重复删除幂等 |
| GET / HEAD | `/d/:id/:filename` | 无需登录的下载路径，支持 Range；加密文件需解锁 |
| POST | `/d/:id/unlock` | 提交访问密码（form-urlencoded `password`，可选 `next`），成功 303 并写入 24 小时免密 Cookie |

`id` 与分页 `cursor` 为不透明字符串。下载始终使用返回对象中的 `url`。

## 返回格式

成功：`{"data": ...}`。SDK 已解包，直接返回 data。

失败：`{"error":{"code":"UNAUTHORIZED","message":"请先登录"}}`。SDK 抛出带有 `status`、`code`、`message` 的 ApiError。

文件示例：

```json
{
  "id": "服务端生成的ID",
  "name": "小说.epub",
  "folder": "待读",
  "size": 10485760,
  "contentType": "application/epub+zip",
  "createdAt": "2026-11-13T00:00:00.000Z",
  "expiresAt": "2026-11-20T00:00:00.000Z",
  "downloads": 1,
  "maxDownloads": 5,
  "passwordProtected": false,
  "remainingDownloads": 4,
  "status": "active",
  "url": "https://files.example.com/d/服务端ID/小说.epub"
}
```

真实 URL 的文件名部分由服务端编码。日期使用 ISO 8601 UTC；界面转换成设备本地时间。状态为 active / expired / exhausted / deleting。expiresAt 为 null 表示长期有效；maxDownloads 和 remainingDownloads 为 null 表示不限次数。

列表返回 `{items,nextCursor}`。未登录不提供私人文件列表。

## 上传

POST `/api/uploads`：

```json
{
  "name": "小说.epub",
  "size": 10485760,
  "contentType": "application/epub+zip",
  "folder": "待读",
  "ttlSeconds": 604800,
  "maxDownloads": 5
}
```

- folder 可省略，最多 160 个 UTF-8 字节。分组名精确匹配，空格和首尾斜线均保留；上传、协作与 Agent 授权使用相同标识，空字符串表示未分组。
- ttlSeconds 为 null 时长期有效；不传时使用服务默认值。
- 可额外传 expiresAt，精确到期时间优先于 ttlSeconds。
- maxDownloads 取 1～1000000 整数或 null；省略即不限。
- 可额外传 password（4～128 个字符）：访客下载需要输入该访问密码。盐与哈希只存服务端，任何接口都不会返回。

返回 `{id,partSize,partCount,expiresAt}`；这里的 expiresAt 为上传任务本身的 24 小时截止时间。

按 partSize 切分文件，逐块 PUT，成功返回 `{partNumber,etag}`。允许重试同一个分块。除最后一块外必须符合指定块大小。

合并请求：`{"parts":[{"partNumber":1,"etag":"上传返回的etag"}]}`，按编号递增。成功返回文件对象。空文件 parts 为 `[]`；重复提交已完成任务返回现有文件。

SDK：

```js
const api = createClient();
const record = await api.upload(file, {
  folder: '待读', ttlSeconds: 604800, maxDownloads: 5,
  onProgress: ({ loaded, total, percent }) => updateProgress(percent),
  signal: abortController.signal
});
```

进度是服务端已确认的字节数，不使用随机进度。取消时 SDK 会请求清理当前上传任务。

## 修改策略

PATCH `/api/files/:id` 支持：

- `{ttlSeconds:86400}`：从当前时刻设置 1 天有效。
- `{ttlSeconds:null}`：改为长期有效。
- `{extendSeconds:86400}`：在原未来截止时间上加 1 天，已过期则从现在起算。长期有效文件无需延期。
- `{expiresAt:"2026-11-20T08:00:00.000Z"}` 或 `{expiresAt:null}`：精确指定截止时间。
- `{maxDownloads:20}` 或 `{maxDownloads:null}`：设置总次数上限或不限次数。
- `{resetDownloads:true}`：管理员显式将累计次数清零。
- `{password:"新密码"}`：设置或更换访问密码（4～128 个字符）；`{password:null}` 移除。更换后之前的免密解锁立即失效。

expiresAt、ttlSeconds、extendSeconds 三选一，可与次数设置和清零操作组合。并发修改使用记录版本校验；冲突返回 409，应刷新后重试。批量操作由前端逐文件调用，分别报告成功和失败。

## 登录

Google / Linux.do 登录必须通过页面导航启动，不要用 fetch 获取授权页面。成功后 HttpOnly Cookie 自动保存，首页重新读取 session。失败后回到 `/?login_error=错误码`，例如 ACCOUNT_NOT_ALLOWED / OAUTH_STATE_INVALID / GOOGLE_LOGIN_CANCELLED，或 LINUXDO_ACCOUNT_NOT_ALLOWED（可带数字 `linuxdo_id`）/ LINUXDO_ACCOUNT_INACTIVE / LINUXDO_LOGIN_CANCELLED / LINUXDO_TOKEN_FAILED / LINUXDO_USERINFO_FAILED / LINUXDO_CODE_MISSING / LINUXDO_USE_CANONICAL_ORIGIN。前端显示对应中文提示。

Linux.do 会话用户形如 `{ sub: "linuxdo:<id>", provider: "linuxdo", username, name, epoch }`，不包含 email。浏览器客户端和 SDK 均提供 `linuxdoLogin(params = {}, origin = base)`，执行整页导航：`params` 可携带 `next` 或 `view`/`folder`，`origin` 可传入 `/api/session` 返回的 `canonicalOrigin`。例如 `client.linuxdoLogin({ next: "/agent/grants" }, session.canonicalOrigin)` 会从规范域名发起登录并保留回跳目标；无参数调用继续使用客户端的 base。

Cookie、Google Client Secret、Linux.do Client Secret、Session Secret 和自动化 API 令牌不写入 localStorage。浏览器本地只保存主题选择。

## 下载

直链 GET 无需管理会话；有效期和次数检查在后端执行。普通 GET 和包含第 0 字节的 Range GET 扣一次；最近一次扣次后 1 小时内，不含第 0 字节的 Range GET 不扣次，即使次数已用完也可继续，超过 1 小时则同样扣一次；若这样的分段先于开头到达并已扣次，随后包含第 0 字节的那一次请求不再重复扣。HEAD、304 和无效请求不扣。计次与上限判断在同一条 SQL 中执行。下载开始后中断不返还次数。

返回 200（完整文件）、206（字节范围）、404（不存在）、410（过期/次数耗尽）或 416（范围无效）。下载响应禁止缓存。浏览器收到 404/410 时显示中文页面，脚本请求返回 JSON 错误。

设有访问密码的文件，在任何计次或读取存储之前先校验凭证，满足其一即可下载：已登录的站点会话（Google 或青春版）；`Authorization: Basic`（用户名任意，密码匹配，例如 `curl -u ':密码'`）；`r2links_unlock` Cookie（浏览器在密码页验证成功后写入，24 小时有效，路径限定为该文件）；`?t=` 解锁参数（10 分钟有效，MCP `download_file` 对加密文件自动附加）。修改或移除密码会使所有已签发的解锁失效。无凭证时：浏览器 GET 收到 401 密码输入页，其他请求收到 401 JSON（`PASSWORD_REQUIRED`，带 `WWW-Authenticate: Basic`）；密码错误为 401 `INVALID_LINK_PASSWORD`。密码尝试按文件和 IP 限 15 分钟 10 次，超过返回 429 和 `Retry-After`，不影响账号登录的限流计数。解锁本身不计下载次数；通过校验后的计次规则与普通文件相同。

分享窗口、列表和可用性展示不得自动 GET 文件，以免消耗下载次数。

## 网页协作接口

这些接口沿用管理登录和同源写入检查，写入者身份由服务端确定。下表中的路径均可附带 `?folder=分组名`，省略表示未分组。文件选择器可使用 `GET /api/files?folder=...` 按记录中的精确分组名分页获取文件，此文件列表接口省略 folder 时列出全库。

| 方法和路径 | 请求或结果 |
|---|---|
| GET /api/handoffs | 支持 status、cursor、limit，返回 items（含 revision、hasAnnotations）、nextCursor；status 可选 pending、claimed、completed |
| POST /api/handoffs | 提交 instruction（交接单正文，最多 64 KiB，逐字保存不去除首尾空白）、可选 inputFileIds 与 authorLabel，返回 v1 交接单 |
| GET /api/handoffs/:id | 返回正文、版本号、当前修订记录（含局部批改原文基线）、状态、创建/修订/领取者、附件与时间 |
| PATCH /api/handoffs/:id | 在 pending 状态下修订交接单（传 expectedRevision 防覆盖；edits 定点批改动作含 find+replace 划掉/改写、before/after+insert 锚点新增、append 文末追加、replaceAll 整篇替换，也可传 instruction 整篇重写；summary 改动说明与单条 comment 旁注写入上限各 600 UTF-8 字节） |
| POST /api/handoffs/:id/finalize | 消除 pending 交接单的待定稿标识，保持当前版本号定格为纯净正式版 |
| GET /api/handoffs/:id/revisions | 按版本号倒序返回该单保留的历史版本快照（单张最多保留最近 20 版，完成后 7 天自动清理） |
| POST /api/handoffs/:id/claim | 原子领取待处理交接单；若带有修订记录，领取时自动收起并定格为正式版 |
| POST /api/handoffs/:id/return | 退回处理中交接单；传入 expectedClaimant 可在领取者已变更时返回 409 |
| POST /api/handoffs/:id/complete | 由领取者提交 resultFileIds 并完成，同时为历史快照写入 7 天自动清理截止时间 |
| GET /api/clipboard | 返回 text、version、folder、updatedAt、updatedBy，初始版本为 0 |
| PUT /api/clipboard | 提交 text 和整数 version，成功返回新版本，冲突返回 409 |

输入文件和结果文件均须在当前分组内。交接单保存文件引用，不复制文件字节。协作 MCP 工具从授权中获取分组，工具参数不能切换分组。MCP `update_handoff` 只接受 edits 定点批改与 summary，不提供整篇 instruction 参数（旧调用会收到迁移提示）；网页编辑和历史「恢复」走 REST PATCH 的 instruction 整篇保存。
