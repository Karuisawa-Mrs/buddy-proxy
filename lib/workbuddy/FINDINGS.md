# WorkBuddy 的上游：踩过的坑与查出来的东西

这里记的是「上游到底怎么做事」——查出来的事实，和它是怎么查出来的。
记下来是为了两件事：以后别再花一遍时间查；这些结论要能被别人复核。

## 渠道校验（业务码 11128）

上游 WorkBuddy 有一道渠道校验：请求看起来不是它自己的官方客户端发来的，它就拒。

- HTTP **400**，正文里的业务码 **11128**；
- 英文：`Illegal API invocation from an unapproved channel`；
- 中文提示「请求被拦截，请重新发送」；
- tips：「这次调用没通过渠道校验，可能不是官方客户端发出的。请用官方版本重新发送。」

那次答复录下来了：[`test/fixtures/workbuddy-channel-check-11128.json`](../../test/fixtures/workbuddy-channel-check-11128.json)，
回归在 [`test/workbuddy/identity.ts`](../../test/workbuddy/identity.ts) 里。

放行的那次也录了：[`test/fixtures/workbuddy-channel-check-accepted.json`](../../test/fixtures/workbuddy-channel-check-accepted.json)。
两份是对照 —— 同一个账号、同一套请求头、同一个模型、同一个问题，**只差系统提示词开头那句**：

| fixture | 开头那句 | 上游的答复 |
|---|---|---|
| `workbuddy-channel-check-accepted.json` | `You are CodeBuddy Code.` | 200，流式答复（`data:` 帧 + `[DONE]`） |
| `workbuddy-channel-check-11128.json` | `You are Claude Code, Anthropic's official CLI for Claude.` | 400，业务码 11128 |

两份 fixture 各自记着当时发出去的**整个请求体**（`requestBody`）—— 「只差开头那句」这句话
因此能被机械地比对：把被拦那次请求体里的开头那句换成放行那次的那句，两个请求体完全相等
（模型、参数、user 那句话，一个字都没差）。回归断的就是这个。

请求头只记了**名字**（`requestHeaderNames`），没记值 —— 值里有令牌与每次请求随机的 id；
名字够证明两次用的是同一套请求头。

### 它认的是每条消息开头那句自报家门

请求头是模拟端写死的，不是判据。判据是**消息的第一行那句自我介绍**。

2026-12-20 对真的 WorkBuddy 上游又打了一轮（同一个账号、同一个模型），结论是：

| 改动 | 上游的反应 |
|---|---|
| 首行大小写不同 | 一样拦 |
| 首行前面有空格 | 一样拦 |
| 同一段里的第二行、空行之后 | 放行（只看第一行） |
| 第一行前面有别的字 | 放行（只认行首） |
| 出现在 user 消息里 | 放行（user 消息不看） |
| 出现在 assistant 消息第一行 | 拦（同 11128） |
| 出现在 tool 消息里 | 别的码，不是 11128 |
| 首行换成别的客户端的（Cursor / Codex / OpenCode / pi / Kimi / Qwen……） | 一样放行 |

被认出来的开场白有：

- `You are Claude Code, Anthropic's official CLI for Claude.`
- `You are an AI agent powered by DeepSeek Harness.`（DSH 自己的身份说明）
- `You are an agent working with the user toward their goals, using your own judgment along the way. Use the instructions below and the tools available to you to assist the user.`（DSH 的 claude-code 预设）

第二个是这次修 CN 时发现的：DSH 的系统提示词第一行就是它，所以 DSH 的请求到了
CN 会被同一个 11128 拒掉（`agent=dsh` 的 400 就是这么来的）。整句一字不差就行，
后面带不带句号、带别的字都一样拦。

第三个是 2026-12-21 补上的：DSH 的默认预设是 `claude-code`（profile 里
`selectedDefault: claude-code`，来自随包的 `dsh-claude-preset`）。这个预设不写
harness identity 那句，而是把 `CLAUDE_CODE_PROMPT` 注册成
`deployment:persona-prefix`，它的第一行就是上面那整句（见预设的
`prompt-text.js`）。DSH 的会话记录里，打到网关的那次 `deepseek-v4.1-flash`
请求的系统消息首行与预设原文一致；网关把它原样发给 WorkBuddy CN，上游答的仍是
400 / 11128（所以 `identity.ts` 把它也列入改写）。改写只换这句自报家门，后面的
行为提示词原样保留。这一条是从会话记录与网关已有日志对出来的，没有再打真上游做
对照实验（上游额度很小）。

DSH 的 `openai-completions` 走的是 pi-ai：对 `api.openai.com` 以外的
`baseUrl`，`supportsDeveloperRole` 默认是 `false`，模型即使带 `reasoning: true`
也把系统提示词发成 `system` 角色；`proxy` 路由没配 `compat.supportsDeveloperRole`，
所以 DSH 打到网关的是 `system`，不是 `developer`（`developer` 那条改写仍保留，
别的调用方会用）。

还有一个独立的触发条件：**OpenAI 的 `developer` 角色**。上游只收官方客户端会发的
`system`，任何 `developer` 消息（内容是什么都一样）都被同一个 11128 拒。所以模拟端
把 `developer` 改成 `system` 发出去。

扫描范围（2026-12-20 实测）：

- 看 `system`、`developer`、`assistant` 三种角色的消息，**每条都看**，不只是第一条；
- `user` 消息不看；
- 一条消息的内容分成多段（content 数组）时，**每一段各自算一次开头**；
- 只认第一行。

所以模拟端把每种被看的消息的第一行那句自报家门换成官方那句
（`You are CodeBuddy Code.`），后面的内容原样保留。

assistant 的历史也在内，这是有意的取舍：模型某一次答复（或 prefill、content 数组
的某一段）如果恰好以上面那几句开场白之一开头，回传给上游时会被换成官方那句，模型看到
的历史与客户端手里的原文就不一样了。但不换的话这类请求本来就会被 11128 拒掉；而且
改的只是外发的那一份，不落库，`aggregateStream` 交给客户端的答复也不经过改写，
下一轮客户端重发的还是原文，不会累积。

### 模拟端自己那一句是什么

不能猜 —— 模拟端的指纹要跟官方客户端逐字一致。

查的是装在这台机器上的官方客户端（WorkBuddy 4.24.5），三个地方都写着同一句：

- `cli/product.json` 里 `prompts` 数组中名为 `cli-agent-prompt` 的那条，模板开头就是
  `You are CodeBuddy Code.`；
- 上游自己发的产品配置（客户端数据目录下的 `cache/acc-product-config-v3-*.json`）里同名的那一条；
- 客户端自己的日志里也是这一句。

注意它没被换成 WorkBuddy：品牌替换（`replaceBrandName`）只作用在「随包的技能」上，
产品配置里的提示词模板是上游原样下发的。

所以模拟端的默认开场白就是 `You are CodeBuddy Code.`（见 `lib/workbuddy/identity.ts`）。
别的客户端的开场白在开头那句被换成这一句，**剩下的提示词（工具约定、行为规则、上下文）原样送出去**，
一句不改。

### 11128 是「请求本身的问题」，不是账号的问题

它跟用哪个账号无关（换账号还是这个码），也不降级、不冷却：降了级也是白降，
下一个账号一样被拦。分类在 `lib/route/provider-selection/failure.ts` 的 `REQUEST_CODES` 里。

## 缓存命中数：两个字段都报，一个常常是 0

上游的用量里，命中缓存的输入有两个地方：

- `prompt_tokens_details.cached_tokens` —— 常常是 **0**；
- `prompt_cache_hit_tokens` —— 真的那个数。

所以取的是**第一个非零的**，不是第一个存在的：用 `??` 会拿到那个 0，缓存率看着像全 miss，
其实命中了 99.8%。口径在 `lib/dialect/cache.ts`。

放行那次录下来的 usage 把上游真的形状留住了（`workbuddy-channel-check-accepted.json`）：
`prompt_tokens_details.cached_tokens`、`prompt_cache_hit_tokens`、`prompt_cache_miss_tokens`、
`cache_read_input_tokens`、`cache_creation_input_tokens`、`prompt_cache_write_tokens`、
顶层的 `cached_tokens` —— 一次答复里这些都报。回归里盯着前两个都在。

（那份样本问的是「say ok」，没什么可缓存的，所以两个字段的值都是 0 —— 它证明的是
「字段在」，不是「取第一个非零」那条口径。那条口径由 `test/core/dialect-cache.ts`
拿真数字断。）

两种方言的算法本身也不一样：OpenAI 的 `prompt_tokens` 是**全部**输入；Anthropic 的
`input_tokens` 只算**没命中缓存**的余量，命中读到的（`cache_read_input_tokens`）与
写进去的（`cache_creation_input_tokens`）要另外加起来才是全部输入。来回转换时，
「写进去的那部分」也不能丢 —— 丢一次就从「写进去」变成「没命中」。
