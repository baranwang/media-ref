# 0007 移动 App：公共读取密钥，登录只管写

状态：已采纳（2026-12-08）

## 背景

iOS App（`apps/mobile`，Expo）要搜索、看热门、看媒体详情。公开的读取 RPC（`MediaService`、`BrowseService`）都要一把有 `read` 权限的 API 密钥。网站不需要：它在服务端通过服务绑定走 `InternalApi`，不带密钥，API 按转发来的访客 IP 限流，且不记录需求。App 只能从公网访问 API。

## 考虑过的做法

**读取也要求登录。** 用户以后要登录（补充关联、同步「我的平台」），但把读取也挂在登录上不行：App Store 审核指南 5.1.1(v) 要求和账号无关的功能不登录也能用，查公开数据库正是这种功能；Siri 拉起 App 时也会撞上登录页。另外 `authorizePublicRead` 目前不认会话。

**公开入口直接允许不带密钥的读取。** 和网站同等待遇，但「公开 API 不需要密钥」会改变对外的约定，文档、限额和 MCP 都按「有密钥」来写。

**每个安装领一把密钥。** 要做设备注册和防刷，现在没有必要。

## 决定

**一把随 App 发布的公共读取密钥。** 它不是 `apikey` 表里的密钥，而是 Worker 的 secret `PUBLIC_API_KEY`（`ApiConfig.publicApiKey`），App 构建时以 `EXPO_PUBLIC_MEDIAREF_API_KEY` 打进安装包。它本来就会被人从安装包里拿到，所以服务端把它当作「没带密钥」：

- `authorizePublicRead` 遇到它直接放行，和网站的内部读取一样，只受按 IP 的读限额（`limitRpcByIp`，App 直连 API，`cf-connecting-ip` 就是用户的 IP）。
- 不记录需求，不记用量：需求只由真正的密钥持有者产生（`media.ts` 里由 `!runtime.internal` 改为 `apiKey`），否则任何人都能拿这把密钥刷需求表。
- 只能读：写入类 RPC 走 `requireApiKeyAuth`，表里没有这把密钥，一律 `INVALID_API_KEY`。

密钥存在 GitHub Actions secret `MEDIAREF_PUBLIC_API_KEY`。`deploy.yml` 部署 API 时用 `wrangler deploy --secrets-file` 把它和代码放进同一个版本；secret 缺失时部署失败，不会写入空值。轮换：改 GitHub secret、重新部署 API，再发布带新密钥的 App；旧版 App 会在此时失效，所以轮换要等新版本铺开后再做。

## 登录的方向（尚未实现）

登录只用于写和个人数据，不影响读取。用 Better Auth 的 Expo 集成：App 端 `createAuthClient` + `@better-auth/expo/client`，会话存在 `expo-secure-store`；服务端加 `expo()` 插件，`trustedOrigins` 加 `mediaref://`。全部在 App 内原生完成，不跳网页：

- **通过 Apple 登录**：`expo-apple-authentication` 拿 idToken，交给 `signIn.social({ provider: "apple", idToken })`。服务端加 Apple provider。
- **邮箱验证码**：加 Better Auth 的 `emailOTP` 插件，App 内输入邮箱和验证码，省掉密码和邮件里的验证链接。
- **不在 App 里提供 GitHub/Trakt**：它们没有原生 SDK，只能走网页授权；不提供第三方登录，也就不受审核指南 4.8 的约束。网站老用户靠邮箱自动关联到同一账号（`accountLinking`），Apple 隐藏邮箱的用户需要另想关联方式。

登录后的写入类 RPC 已经接受会话（`resolveKeyOrSession`），无需改动。
