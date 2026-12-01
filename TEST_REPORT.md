# 验收记录

## v2.3.0 · 2026-12-01

- `npm run check` 和 120 项默认测试通过（0 失败，Node.js 22.23.4）。默认测试包含 11 项 Linux.do 后端 / workerd 覆盖：授权参数与 PKCE、state Cookie、回调错误、白名单与数字 Connect ID、会话续期和失效、通行密钥共存、MCP 主体校验、账号禁言/未激活、上游响应校验，以及从 `/agent/authorize` 到 OAuth consent、PKCE 换证和 `/mcp tools/list` 的闭环。workerd 撤销测试使用 Miniflare 持久资源并在 `setOptions()` 重配后复查，既有会话 Cookie 和 MCP bearer token 分别返回 401/403。
- 本机 Chrome headless 浏览器套件全部通过：`npm run test:agent-ui`、`npm run test:canonical-ui`、`npm run test:clipboard-ui`、`npm run test:history-ui`、`npm run test:passkey-ui`、`npm run test:linuxdo-ui`。Linux.do 套件覆盖唯一登录方式直达、Google/Linux.do 选择器、`next` 回跳、特殊分组名、注册后三按钮共存和 Linux.do 通行密钥登录、错误文案纯文本展示、规范域名跳转，以及非规范主机直开授权时不写 Cookie。审查截图生成在 `.wrangler/qa/linuxdo-login-desktop.png`、`.wrangler/qa/linuxdo-login-mobile.png`、`.wrangler/qa/linuxdo-account-mobile.png`。
- `npx wrangler deploy --dry-run --outdir dist` 通过（Wrangler 4.156.2，使用仓库中的占位绑定 ID），新 `LINUXDO_CLIENT_ID` / `ALLOWED_LINUXDO_IDS` vars 可解析。
- 复审补修（Node.js 24.22.3）：SDK 的 `linuxdoLogin(params, origin)` 已与网页客户端对齐。新增 2 项客户端回归测试，覆盖无参数兼容、默认 base、规范域名、Agent 授权 `next` 和带特殊字符的分组；`npm run check`、122 项默认测试（0 失败）及 Wrangler dry-run 通过。中英文 README 改为从 Connect 用户信息响应获取白名单 ID，并注明论坛编号的对应关系尚未核实。
- 本轮自动测试和浏览器验收中的 Linux.do Connect 与 Google 上游均为受控模拟。尚未验证真实 Linux.do Connect 在 Cloudflare Workers 上的行为；生产验收仍需检查 Connect 应用回调、真实白名单 ID、真实论坛状态和 Workers Logs。

## v2.2.1 · 2026-11-22

- `npm run check` 和 50 项默认测试通过（Node.js 24.21.0）。新增九项：邀请码只能注册一个账号，过期、作废或用过后失效，用户名不区分大小写且不能重复，密码以哈希保存；两个请求同时用同一个邀请码时只有一个成功；青春版账号可以上传、列表、下载、修改、删除和读写粘贴板，访问交接单、账号和邀请码接口返回 403，Agent 页面不认该会话，账号删除后会话失效；登录和注册尝试按 IP 和全站限次，过期计数和过期邀请码由定时清理删除；分段和续传下载只计一次、用完最后一次后仍能下完剩余分段、超过 1 小时后恢复计次或拒绝；并行分段与首段竞争最后一次时不失败；登录 Cookie 有效 400 天并在访问时续期，过期或被移出白名单的会话不会续期；次数用完的文件在保留期后被清理、调高上限后取消清理；清理查询的三个分支在 SQLite 查询计划中均命中索引。
- `wrangler deploy --dry-run`（Wrangler 4.156.2，使用仓库中的占位绑定 ID）可以解析含 `observability` 的配置并完成打包。
- 未在真实 Cloudflare 账号上验证：新索引在 D1 上的实际读取行数、定时清理和 Workers Logs 输出。邀请码和青春版账号只在本地预览里用无头 Chrome 走过一遍：生成邀请码、打开邀请链接注册、密码错误提示、登录后的首页、交接单页的拒绝提示和删除账号。

## v2.2.0 · 2026-11-20

- 语法检查和 26 项默认测试通过，覆盖并发领取、归还与重派、重复提交结果、分组隔离、剪贴板版本冲突和 UTF-8 容量边界。
- 本地 Wrangler 的 MCP 集成测试通过。不同 agent 用独立授权创建、领取和完成交接单，网页与 MCP 读写同一份分组剪贴板。原有文件授权继续通过文件交接测试。
- Chromium 桌面及手机尺寸验证通过，覆盖首页入口、附件选择和下载、管理员退回重派、双页面编辑冲突、保留草稿、复制到系统剪贴板与清空。打开交接单没有消耗附件下载次数。
- 以上使用本地测试数据和账号会话。生产域名及真实 Google 账号仍需上线后验收。

## 原始 v2 记录

验收日期：2026-11-13（北京时间）。本次验收时尚未部署到自建者的 Cloudflare 账号。

## 自动测试

Node.js 24.22.1；生产 SQL 在实际 SQLite 上执行。R2 为内存接口替身，Google 服务响应为受控测试替身。

17 项通过、0 项失败，覆盖：权限与公开下载、到期与延期、并发下载上限、HEAD/304/Range 计次、修改次数上限、删除幂等、跨块字节完整性、空文件与输入校验、列表分页、来源检查、Google OAuth PKCE/state/账号白名单/会话、过期清理、暂存上传清理、SDK 全流程、分组与精确时间及计数清零、未配置时前端加载、浏览器下载错误页。

前后端 JavaScript 语法检查通过。

## 浏览器联调

Chromium，生产前端通过实际 Worker fetch 处理逻辑联调；存储和 Google 外部服务使用上述测试替身。

| 场景 | 结果 |
|---|---|
| 登录按钮 → 回调 → 管理界面 | 通过；Google 外部响应模拟 |
| 中文文件名、分组、多文件上传 | 通过 |
| 9 MiB 文件跨 8 MiB 分块上传 | 通过 |
| 刷新页面后读取后端文件记录 | 通过 |
| 浏览器实际下载与内容校验 | 通过 |
| 退出登录后仍凭直链下载 | 通过 |
| 下载 1 次后显示次数耗尽 | 通过 |
| 延期、增加次数、保持原链接 | 通过 |
| 删除确认 → 文件从后端列表移除 | 通过 |
| 390 px 手机布局和设置弹窗 | 通过，无页面横向溢出 |
| 768 px iPad 布局 | 通过，无页面横向溢出 |
| 桌面布局 | 通过 |

浏览器测试发现并修正了手机顶部按钮、筛选栏撑宽页面的问题。筛选标签可在自身区域横向滚动。

## 界面精简回归

本轮仅调整前端布局与交互；后端沿用上述 17 项自动测试通过的版本。更新后的全部 JavaScript 再次通过语法检查。

390 px 手机、768 px iPad 和桌面布局已复核；手机与 iPad 无页面横向溢出。上传设置默认折叠、零数量标签隐藏、一行统计、更多菜单边界、深浅主题均通过检查。中文文本实际上传、复制直链、浏览器下载、修改下载上限和延期已通过本地 Worker 联调。修正了页面重新获得焦点刷新列表时关闭刚打开菜单的问题。

## 文件完整性

上传源文件与浏览器下载文件的 SHA-256 一致：

| 文件 | 字节数 | SHA-256 |
|---|---:|---|
| 中文文本验收文件 | 64 | e447e394e9d5b2ff2fda01c4892ed3e4fd9c5281e92e433c4917e4422e047a8d |
| 分块二进制验收文件 | 9437184 | b8b5dabaa3454f7fa46a97c51cec9ccd118ffc0d61df6e46d845ef200a2fd1bb |

## 上线时仍需验证

真实 Google OAuth 客户端授权、自建者的 Cloudflare R2/D1 绑定、域名解析和 TLS、云端分块上传与下载、Cron 实际执行。当前验收不代替这些账号与部署验证。
