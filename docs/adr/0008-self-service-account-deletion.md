# 0008 自助删除账号：贡献改挂到「已注销用户」

状态：已采纳（2026-12-09）

## 背景

上架 App Store 要求能在应用或网站内删除账号；宪法第一条又不允许「发邮件给维护者删除」这种要人处理的流程。账号删除必须由用户自己发起、自动完成。

难点是公开贡献。变更单、评论、线索、失效报告都引用 `"user"`：`change_requests.submitter_user_id` 是 `ON DELETE RESTRICT`，`change_request_comments.author_user_id`、`leads.reporter_user_id`、`invalidation_reports.reporter_user_id` 没有删除规则，都会挡住删除。这些贡献是公开的修改历史，审核 agent 和证据门也还在处理其中未结束的变更单，不能随账号删掉。

## 考虑过的做法

**外键改成可空并 `SET NULL`。** 三列是 `NOT NULL`，`invalidation_reports` 还有「`reporter_type = 'user'` 时 `reporter_user_id` 非空」的检查约束；proto、核心记录类型、网站都把提交者当成必有的字符串，改动要穿过所有层。评论列表按作者 `inner join "user"` 取名字，也要改成 left join 加兜底文案。

**外键改成 `ON DELETE SET DEFAULT`，默认值指向占位用户。** 删除是原子的，但要给这些列加默认值：漏写这一列的插入会悄悄算到占位用户名下。`invalidation_reports.reporter_user_id` 可空，Kysely 会忽略值为 `undefined` 的字段，这种漏写在现有代码里就可能发生。

## 决定

**贡献改挂到占位用户 `system:deleted-user`（名字「已注销用户」）。** 和审核 agent、探索 agent 一样是一行系统用户，没有登录方式；删除时按需插入，不用迁移。它的邮箱填的是 `system:deleted-user`，不是合法地址，注册和第三方登录都占不到，否则有人先注册这个邮箱，之后每次删除都会撞上邮箱唯一约束。外键不动：

- 删除走 Better Auth 的 `POST /api/auth/delete-user`（`user.deleteUser`）。它要求请求带密码，或者会话在 15 分钟内建立（`session.freshAge`）；用 GitHub、Trakt 登录、没有密码的账号退出后重新登录即可。网站入口在「API 密钥」页底部。
- 删除用户之前（`beforeDelete`，`apps/api/src/account-deletion.ts`）在一个事务里：把上面四列从该用户改成占位用户；删除该用户的全部 `apikey`（MCP 授权也是密钥，见 ADR 0006）；删除 `verification` 里值是该用户 id 的行，以及属于他的 MCP 授权码、刷新令牌和已用刷新令牌记录。随后 Better Auth 删除用户，`session`、`account` 级联删除；`association_revisions.actor_user_id`、`change_requests.reviewer_user_id`、`review_alerts.resolved_by_user_id` 本来就是 `SET NULL`。
- 其他引用 `"user"` 的外键保持 `RESTRICT` / `NO ACTION`，当作护栏：新加的引用没在 `releaseAccountData` 里处理，删除就会失败，而不是悄悄留下关联。测试会列出所有既不级联也不置空的外键，和已处理的四列对比。
- 系统用户（`system:` 开头）不能删除。

## 后果

- 删除账号后，贡献仍然公开，署名是「已注销用户」；评论列表照常显示。变更单上的 `submitter_key_id`、线索和失效报告上的 `reporter_key_id` 留着已删除密钥的 id，它们不再指向任何账号。
- 未结束的变更单照常经过证据门和审核 agent，结果照常写入，没有人需要接手。
- 多个已删除账号的失效上报会算成同一个上报人，统计「不同上报人数」时只会偏少：拿不准就不触发。
- 两步不在一个事务里：改挂贡献之后、删用户之前，若同一用户又写了新贡献，删除会因外键失败，用户重试即可。
- 已删除密钥最多 75 秒内失效（与吊销相同）。Cloudflare Analytics Engine 里的用量统计以用户 id 为索引，无法逐条删除，按保留期限自动过期；隐私政策照此说明。
