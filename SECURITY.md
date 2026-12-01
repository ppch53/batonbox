# 安全政策 / Security Policy

## 中文

### 报告漏洞

请**不要**通过公开 Issue 报告安全漏洞。请使用 GitHub Private Vulnerability Reporting 私下提交：

<https://github.com/ppch53/batonbox/security/advisories/new>

请附上受影响版本或 commit、复现步骤、影响范围，以及是否已在真实部署中验证。不要在报告中包含你的 `SESSION_SECRET`、访问令牌、通行密钥数据或他人文件内容。

### 支持的版本

仅支持 `main` 分支的最新版本。自建者应及时合并或 rebase 到最新 `main` 并重新部署。

### 安全边界

Batonbox 的设计边界包括：

- R2 桶保持私有；文件下载必须经过 Worker，由 Worker 执行到期时间、下载次数、删除状态和访问密码检查。
- 登录会话使用 HttpOnly、Secure、SameSite 的 `__Host-` Cookie，并用 `SESSION_SECRET` 签名。
- 非 GET/HEAD 的管理接口执行 Origin / Fetch Site 同源检查。
- MCP 使用 Remote MCP（Streamable HTTP）和 OAuth 授权；授权按单个文件分组隔离，可分别授予文件读取、文件上传、协作读取、协作写入 scope，并可在网页中撤销。
- OAuth 授权确认和撤销表单也要求同源 Origin。
- Linux.do 登录按不可变的数字 Connect 用户 ID 白名单放行；上游令牌从不保存，账号未激活或禁言状态只在 Linux.do 登录时检查。
- 通行密钥（passkey）的 rpID 绑定到站点规范域名；更换域名后需要在新域名重新登记。
- 直链访问密码使用加盐哈希保存，错误尝试按文件和 IP 限流；修改或移除密码会使既有免密解锁失效。
- 青春版（邀请码）账号只能使用文件和共享剪贴板，不能访问交接单、Agent 授权、账号或邀请码管理接口。

### 自建者责任与范围外事项

- 直链本质上是 bearer URL：任何持有有效直链的人，都可以在链接仍符合到期时间、次数和密码策略时下载文件。请只把直链发给预期接收者。
- 已经被下载或复制出去的字节无法召回；删除文件只能阻止后续下载。
- 请妥善保管 `SESSION_SECRET`、`SETUP_TOKEN`、`ADMIN_API_TOKEN`、Google OAuth Secret、`LINUXDO_CLIENT_SECRET` 和 Cloudflare 账号凭证，并开启 Cloudflare 账号的强认证。
- `SESSION_SECRET` 同时参与会话签名和密码哈希；更换它会使现有会话与青春版账号密码失效。
- 代码没有账号级 10 GB 或账单硬上限。请自行监控 Cloudflare 用量、账单提醒和异常流量。
- Cloudflare Workers、R2、D1、KV、浏览器和 MCP 客户端本身的安全性不在本项目边界内。

## English

### Reporting a vulnerability

Please do **not** report security vulnerabilities in public issues. Report them privately through GitHub Private Vulnerability Reporting:

<https://github.com/ppch53/batonbox/security/advisories/new>

Include the affected version or commit, reproduction steps, impact, and whether the issue was verified against a real deployment. Never include your `SESSION_SECRET`, access tokens, passkey data, or other people's file contents in a report.

### Supported versions

Only the latest version of the `main` branch is supported. Self-hosters should update to the latest `main` and redeploy promptly.

### Security boundaries

Batonbox is designed around the following boundaries:

- The R2 bucket remains private. Downloads must pass through the Worker, which enforces expiry time, download count, deletion state, and optional link-password policy.
- Login sessions use signed `__Host-` cookies with HttpOnly, Secure, and SameSite attributes.
- Non-GET/HEAD administrative endpoints enforce same-origin Origin / Fetch Site checks.
- MCP uses Streamable HTTP with OAuth. Grants are scoped to one file folder, with separate file-read, file-write, collaboration-read, and collaboration-write scopes, and can be revoked from the web interface.
- Passkeys are bound to the canonical site domain through their rpID.
- Linux.do sign-in is allowlisted by immutable numeric Connect user IDs. Upstream tokens are never stored, and inactive/silenced forum status is checked only during Linux.do sign-in.
- Link passwords are stored as salted hashes, wrong guesses are rate-limited per file and IP, and changing or removing a password invalidates prior unlocks.
- Invite-based “lite” accounts can use files and the shared clipboard only; they cannot use handoffs, Agent grants, account administration, or invitations.

### Operator responsibilities and out-of-scope items

- Direct links are bearer URLs. Anyone holding a valid link can download while its expiry, count, and password policy still permit it. Share links only with intended recipients.
- Bytes that have already been downloaded or copied cannot be recalled; deletion only prevents future downloads.
- Keep `SESSION_SECRET`, `SETUP_TOKEN`, `ADMIN_API_TOKEN`, Google OAuth secrets, `LINUXDO_CLIENT_SECRET`, and Cloudflare credentials secret, and protect the Cloudflare account itself with strong authentication.
- Changing `SESSION_SECRET` invalidates existing sessions and lite-account passwords.
- The code does not enforce an account-level 10 GB or billing hard cap. Operators are responsible for Cloudflare usage monitoring, billing alerts, and abuse response.
- The security of Cloudflare Workers, R2, D1, KV, browsers, and MCP clients themselves is outside this project's boundary.
