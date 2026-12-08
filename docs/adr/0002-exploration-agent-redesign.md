# 0002 探索 agent 重做：先查索引，再让模型判断，代码把关

状态：已采纳（2026-11-27）

## 2026-11-27 修订：自动审核与已上线配置

依据 CONSTITUTION.md，正文与本节冲突时，以本节为准。探索 agent 提交的变更单没过证据门时，由审核任务自动判定通过或驳回（见 ADR 0003 的两次修订）。来源用于追溯；外部参与者可留言提供纠错证据，由审核 agent 核实并处理。

当前上线情况：

- `EXPLORATION_DAILY_BUDGET` 为 200，每天最多探索 200 条需求。
- 哔哩哔哩和优酷的请求经香港出站代理。
- 平台原生搜索支持哔哩哔哩和爱奇艺。
- 仓库尚未实现第 6 节的探索评测。

## 背景

探索由需求触发（见 GLOSSARY「需求」「探索」）：API 调用方查某部媒体，发现它在某组命名空间里缺记录，
就记一条需求。例如豆瓣条目还没有 TMDB 编号（目录组），或者某一季还没有任何视频平台的合集（平台组）。

现有实现（`packages/core/src/exploration-scheduler.ts`、`exploration-agent.ts`）的问题：

- **覆盖面窄**：只有哔哩哔哩、爱奇艺两个适配器能搜索（Tier 3），腾讯视频、优酷、芒果 TV 从不被探索。
  目录组没有任何 Tier 3 适配器，目录组需求永远不会被调度。
- **模型从零搜索**：模型拿片名去平台搜，再自己挑候选，默认模型（Workers AI Llama 3.3 70B）的工具调用不可靠。
- **只要提交就算满足**：变更单一提交，需求就标为已满足；之后被驳回，需求也不会重新打开。
- **共用一个 60 秒预算**：一个任务里的所有平台共用同一个截止时间，后面的平台容易超时，
  整条需求因此算作临时失败重跑，已成功的平台可能重复提交（未验证）。
- **官网浏览也记需求**：官网服务端经 `InternalApi` 读媒体时同样记需求，挤占探索预算。

参考了两个已有项目：

- [douban-bridge](https://github.com/baranwang/douban-bridge) 的 agent 匹配（豆瓣 → TMDB）。
  可取：候选封闭集合（模型不能编造 ID）、唯一的结论出口、首轮预填资料、租约加比较写入、
  把运行失败和「确实没有」分开。不可取：只凭模型自报置信度自动写入，补充核对可省略。
- [rex-widget](https://github.com/baranwang/rex-widget) 的 `scraper-kit` 和 TMDB 映射 agent。
  可取：通过 **360 影视索引**和**豆瓣「在哪看」**拿到各平台播放链接（不依赖被封的平台搜索），
  五个平台的分集接口、网址解析（含爱奇艺 `v_` 编号解码），以及「提交前必须实际拉过该合集分集」的证据门。

## 决定

### 1. 范围

只探索需求，不主动探索榜单或线索。需求只来自 API 调用方：官网经 `InternalApi` 的读取不再记需求。
两组都要覆盖：

- **平台组**：为某部媒体（某一季）找各视频平台上的合集，提交平台关联。
- **目录组**：为缺少权威目录编号的媒体找 TMDB 等编号（douban-bridge 做的事）。

### 2. 流程：发现 → 判断 → 把关

1. **发现（不调用模型）**：确定性地收集候选。
   - 平台组：豆瓣「在哪看」（豆瓣条目可经 IMDb 编号或已有豆瓣关联得到）、360 影视剧集级索引、
     能用的平台原生搜索（哔哩哔哩、爱奇艺、芒果 TV）。播放链接统一经适配器解析成合集 ID。
     同媒体（含并入它的媒体）、同季、同平台此前提交过、只因与作品身份无关的原因（`season_finale_unverified`、
     `evidence_unavailable`、`catalog_not_found`、`concurrent_association_write`）被驳回的合集，也回到候选集合，
     来源记为 `previous_submission`；因类型、年份、片名、集数或分段被驳回的不回来（#346）。
   - 目录组：IMDb 编号 → TMDB `/find`，TMDB、Trakt 搜索。
   - 所有候选登记进本任务的**候选集合**，模型只能从这里选。
2. **快速通道**：只有一个候选，且片名、年份、季、集数都对得上时，直接进入把关，不调用模型。
3. **判断（调用模型）**：其余平台（包括发现阶段一个候选都没有的）放进同一个会话，交给模型。
   模型可以自己查（见 3.1），结束时每个平台各调用一次 `submit_mapping` 或 `mark_not_found`。
   一个候选都没有、又没有站内搜索的平台（芒果 TV）判为未找到时，需求照常退避，但不写 `platform_checks`：
   这个平台其实没查过（#346）。
4. **把关（代码）**，依次：
   - 候选必须在候选集合里；
   - **证据门**：提交的合集必须在本任务里实际拉过（发现阶段或 `get_collection`），
     集范围必须落在拉到的正片分集之内；
   - 再走现有取证关卡（`evidence-gate.ts`）。通过即自动生效，没通过先交审核 agent（见 ADR 0003），它不能放行的再转审核员。
   - 目录组编号额外要求身份链条：IMDb 编号一致，或片名、年份、导演三项都对得上。不接受只凭模型置信度写入。

### 2.1 目录组编号由 agent 直接写入

这是对 ADR 0001「整部媒体的权威目录编号只由同步或审核员维护」的补充。探索 agent 为媒体找到的
TMDB 等编号，过了上面的把关后直接写成外部编号（`is_external_id = true`），不经变更单：

- 新增来源 `source = "agent"`（迁移放宽 `associations.source` 的 `CHECK`），和 `sync`、`reviewer`、
  `submission` 区分开，审核员可以按来源筛查、回退。
- 只补空位：媒体在该命名空间已有外部编号时不覆盖，已锁定（`locked`）的更不动。编号已属于另一部媒体时
  不写入，改为提出审核告警（可能需要合并媒体）。
- 写入时同时记录取证内容（命中的身份链条、候选来源），供回溯。
- 不会把来自不同作品的编号拼到一起：IMDb、Trakt 等编号只取自同一个已核实的 TMDB 条目。

### 2.2 综艺

综艺不需要单独的匹配方式。TMDB 按集编号，平台的「第1期上」「第1期下」就是第 1、2 集，标题叫什么无关紧要，
照普通剧集逐集对应即可。

麻烦只在平台的列表：加更、纯享、陪看、训练室、超前企划这类条目，平台照样标成正片（芒果 `isIntact = 1`、
B 站无角标），会让后面的集号整体错位。所以由适配器统一筛正片（`adapters/variety.ts`）：

- 合集里至少两条的标题形如「第N期」（可带上/中/下、（上）、上(一)，后接冒号、空格或结尾），就认定按期编排，
  只保留这类条目，并按顺序重新编号；另一个标题前缀是纯享、加更、训练、沉浸等的也排除。
- 不是按期编排的合集（普通剧集）原样不动。
- 腾讯以前只认数字标题，综艺一条正片都拿不到，现在也接受「第N期」标题。
- 爱奇艺综艺专辑的普通分集接口没有正片，改从签名的 `lw/base_info` 里 `source_selector_bk` 取该专辑（按年份分组）的列表。

2026-11-26 用五个平台的真实综艺验证过（乘风2025、再见爱人第四季、喜人奇妙夜、新说唱2025、说唱新世代、
这！就是街舞第六季），录下的标题列表放在 `packages/core/tests/fixtures/variety/`。先导片、超前企划这类
不在白名单里，如果 TMDB 把它们算作一集，会错开一位，交给取证关卡的集数核对兜底。

### 3. 模型

经香港机器上的 magpie（`HK` 绑定加 `x-hk-service: magpie` 请求头），OpenAI Responses 格式，
pi 流式调用。配置：`AI_MODEL=group/auto`，密钥 `MAGPIE_GATEWAY_KEY`；没有密钥时退回
AI Gateway（`AI_GATEWAY_ID`，chat completions 格式）。同一任务的所有调用带同一个会话编号，保持路由和提示缓存不变。
每轮回复原样存下 pi 的消息，下一轮照原样发回，上游返回的加密推理（`store: false` 下只有带
`encrypted_content` 的能回放）因此跨轮保留。请求带 `x-magpie-response-model: member`，回复里的
`model` 才是实际作答的模型，token 按它上报。

### 3.1 开放工具

模型自己找候选，可用的工具：

- `search_catalog`：TMDB、Trakt、豆瓣（frodo 搜索，按 IP 限流）、360 影视按片名搜索；
- `get_catalog_entry`：按编号精确查询 TMDB、Trakt、豆瓣条目（豆瓣条目带「在哪看」链接）；
- `search_platform`：平台原生搜索，目前只有哔哩哔哩和爱奇艺能用；
- `resolve_link`：平台或豆瓣链接换成命名空间和合集编号；
- `get_collection`：拉取一个合集和它的正片分集，唯一能把合集放进候选集合的工具；
- `get_catalog_season`：基准目录的季与集；
- `search_web`：一次单独的模型调用，带 Responses 内置的 `web_search` 工具（`allowed_domains`
  用它的 `filters`），token 计入上报，不占任务的 token 预算；不走 magpie 的搜索 MCP，因为那边
  自己调模型，token 不会返回。`fetch_web_page`：magpie 搜索 MCP 的 `web_fetch`，不耗模型 token。
  模型看到的名字和内置工具不同，免得重名（#341）。主模型自己的 `web_search` 也开着，一个坏了还有另一个。

搜索结果和网页只是线索，提交前必须用 `get_collection` 拉过。每个任务最多 64 步、5 分钟、
200 万 token（输入加输出，`EXPLORATION_MAX_TASK_TOKENS`）。步数或 token 用完时，没结论的平台
按未找到退避，不会马上重跑。

当天按模型的用量累计在 `exploration_daily_budget.pi_usage`（UTC 日）。配了 `TOKENS_API_TOKEN` 时，
每次会话后把当天的累计提交到 tokens.ci，客户端记为 pi，设备名 MediaRef（和 douban-bridge 同一格式）。
tokens.ci 对同一设备、同一天只保留最新值，所以每次都要提交当天全量，不能只报增量。

2026-11-26 用平台方向 6 个样本冒烟：上一轮的命中都还在，另外找到一部片名不同的
（《血意少年》在 B 站叫《热血少年》）；每个样本约 10 次调用、3–4 万 token、30 秒。

### 4. 抓取能力

从 rex-widget 移植到 `packages/core/src/adapters`，按现有适配器写法改写，不引入新依赖：

- 网址解析和合集编号（五个平台）；
- 分集列表：哔哩哔哩 `pgc/view/web/ep/list`、腾讯 `GetPageData`、爱奇艺签名 `base_info`、
  优酷 openapi `shows/videos`、芒果 `variety/showlist`；
- 发现源：360 影视 `api.so.360kan.com/index`、豆瓣 `rexxar movie/{id}` 的 `vendors`；
- 芒果搜索 `mobileso.bz.mgtv.com`。

不移植：弹幕、优酷 mtop 签名、人人视频。每个任务新建适配器实例，不共享可变的 cookie 和请求头。

### 5. 运行

- 先在 Cloudflare 上直接跑。逐个接口实测从 Workers 出口能否访问；不通的接口先不用。
  之后可以按命名空间接出站代理（`OUTBOUND_PROXY_CONFIG`），例如国内朋友的 Tailscale 出口节点。
- 一个任务共用一个时限和步数；平台按结果分别记账，已提交的平台不会因为别的平台失败而重跑。
- 需求在变更单**生效后**才标为已满足；变更单被驳回或被取证关卡打回时，需求回到待探索并退避。
- 每日预算按需求条数（`EXPLORATION_DAILY_BUDGET`）和模型 token（`EXPLORATION_DAILY_TOKEN_BUDGET`，
  默认 10 亿）双重限制；当天 token 用到上限就不再派新任务。

### 5.1 出口实测（2026-11-26）

同一份探测脚本分别从开发机和 Cloudflare 边缘（`wrangler dev --remote`，机房 LAX）各跑一遍，
Cloudflare 上跑了两轮。每个接口只测了一个样本。

| 接口                                             | 开发机       | Cloudflare                          |
| ------------------------------------------------ | ------------ | ----------------------------------- |
| 360 影视搜索 `api.so.360kan.com/index`           | 通           | 通                                  |
| 豆瓣「在哪看」`rexxar movie/{id}`                | 通           | 通                                  |
| 豆瓣搜索 `rexxar search`                         | 通           | 通                                  |
| 豆瓣 IMDb→条目 `api.douban.com/v2/movie/imdb`    | 通           | 通                                  |
| 哔哩哔哩 合集、分集、搜索（`api.bilibili.com`）  | 通           | **HTTP 412，被拦**                  |
| 腾讯 分集 `GetPageData vsite_episode_list`       | 通           | 通                                  |
| 腾讯 搜索 `MbSearch`                             | `ret=20607`  | `ret=20607`                         |
| 爱奇艺 签名分集 `prelw/tvg/v2/lw/base_info`      | 通           | 通                                  |
| 爱奇艺 视频信息 `pcw-api`                        | 通           | 通                                  |
| 爱奇艺 搜索 `search.video.iqiyi.com/o`           | 通           | 通                                  |
| 优酷 openapi 分集、视频→剧                       | 通           | 通                                  |
| 优酷 搜索页 `so.youku.com`                       | 验证码       | 验证码                              |
| 芒果 搜索 `mobileso.bz.mgtv.com/msite/search/v2` | **HTTP 403** | HTTP 403                            |
| 芒果 分集 `episode/list`、`variety/showlist`     | 通           | 通（`variety/showlist` 第一轮超时） |

结论：

- **发现源都能用**：360 影视和豆瓣在 Cloudflare 上都通，不依赖平台搜索就能拿到候选，这条路线成立。
- **分集都能拿，除了哔哩哔哩**：腾讯、爱奇艺、优酷、芒果的分集接口在 Cloudflare 上都通。
- **哔哩哔哩按 IP 拦截 Cloudflare 出口**：同样的请求头开发机能通。这也意味着线上现有的哔哩哔哩适配器
  （探索搜索和人工提交的取证）从 Worker 发出时同样会失败，需要优先接出站代理。
- **平台搜索只剩爱奇艺**：腾讯、优酷、芒果的搜索在哪都不通（芒果这个接口 rex-widget 当时能用，现在开发机也 403）。
- Cloudflare 上延迟 1–5 秒，开发机 0.2–0.9 秒，单平台计时要按秒级留余量。
- 只测了 LAX 一个机房和每个接口一个样本；其他机房、优酷多集剧的分页、芒果按月分页都没测。

香港机器（绿云香港，Leaseweb HK 机房 IP，已在 Tailscale 网内）用 curl 跑同一份探测两轮：

- **哔哩哔哩在香港全通**（合集、分集、搜索，约 0.1 秒），说明 412 是针对 Cloudflare 出口，
  香港出口可以作为哔哩哔哩的出站代理。
- 其余结果和 Cloudflare 一致：腾讯、优酷、芒果的搜索照样不通，分集接口都通。
- 偶发失败：360 影视第一轮 11 秒超时、爱奇艺搜索第二轮连接失败、芒果 `variety/showlist`
  第一轮 15 秒超时，第二轮都恢复。豆瓣、360 影视从香港走反而比 Cloudflare 慢（2–13 秒）。
- 所以代理只给需要的命名空间配（目前只有 `bilibili`），其余继续从 Cloudflare 直连；所有抓取都要带超时和重试。

### 5.2 香港出站代理（已上线基础设施，2026-11-26）

- 隧道按机器命名为 `greencloud-hk`（原 `media-ref-db-hk` 改名，编号不变），cloudflared 单独一个 stack
  `/opt/stacks/greencloud-hk-tunnel`，以外部网络接入各服务的网络。
- 代理是单独的 Caddy 容器（`/opt/stacks/egress-proxy`），只在 `greencloud-egress` 网络上，不映射端口。
  调用方用 `x-egress-host` 指定目标域名，代理以 HTTPS 转发；拒绝 IP 字面量、单段名和内网后缀。
- Cloudflare 侧是 HTTP 类型的 VPC 服务 `greencloud-hk-gateway`（原名 `greencloud-hk-egress`），Worker 以 `HK` 绑定使用。
  同一个 Caddy 也按 `x-hk-service: magpie` 把请求转给香港机器上的 magpie（模型网关和搜索）。
  `OUTBOUND_PROXY_CONFIG` 里设 `{"bilibili":{"mode":"egress"}}` 的命名空间走它，重定向在代码里逐跳经代理跟随。
- 部署用的 build token 需要 Connectivity Directory Bind 权限才能发布带 VPC 绑定的版本。

### 6. 评测

用 douban-bridge 导入的映射和已确认的关联做标注集，离线重放「发现 → 判断 → 把关」，
记录命中率、误判率和每条花费。改提示词或换模型前先跑评测。

## 实施顺序

每步一个 PR；全程 `EXPLORATION_DAILY_BUDGET` 保持 `"0"`，评测结果确认后再开。

1. 需求生命周期：内部读取不记需求；提交后需求进入 `awaiting_review`，变更单生效才 `fulfilled`，
   全部被驳回则回到 `open` 并按未找到退避（`change_requests.demand_id` 关联）。
2. 发现源：360 影视、豆瓣「在哪看」、爱奇艺搜索 → 候选集合。
3. 新执行器（平台组）：快速通道、模型判断、证据门；调度器改为按发现源排平台。
4. 目录组，两类缺口：目录组需求现在要求同时有 TMDB 外部编号和已确认的豆瓣或 Bangumi 关联。
   - 缺 TMDB 外部编号：按 IMDb 编号查 TMDB `/find`，同类型恰好一条且该条目的 IMDb 编号一致才写入，
     `source = "agent"`，只补空位；TVDB、Trakt 只取自同一条目。编号已属另一部媒体时不写，提审核告警
     `agent_external_id_conflict`。第一版只用 IMDb 链条，没有 IMDb 编号的媒体先不处理。
   - 缺豆瓣关联：经豆瓣 IMDb 接口找条目作为候选，走和平台相同的拉取、快速通道、模型判断和变更单。
     Bangumi 还没有候选来源，暂不探索。
5. 综艺：适配器只把「第N期」条目算作正片，之后和剧集走同一条路（见 2.2）。
6. 评测，确认后开启。

## 后果

- 新增五个平台的分集和网址解析能力，也会让人工提交的取证更准。
- 依赖多个非官方接口和写死的密钥，随时可能失效，需要出站探测和告警。
- 自动生效依赖证据门和取证关卡的严格程度，评测集是放宽或收紧规则的依据。
