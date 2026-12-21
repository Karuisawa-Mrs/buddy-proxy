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
400 / 11128（所以 `identity.ts` 把它也列入改写）。

**但只换首行不够。** 2026-12-21 中午对真实 CN 逐个发送了同一份失败会话的
第一轮系统提示词（57,597 字，尚未带任何 assistant 历史，也没有发用户原文），
结果如下：

| 发给真实 CN 的内容 | 上游 |
|---|---|
| 官方首句 + 无工具 + `max_tokens: 256` | 200，正常 `OK` |
| 官方首句 + 约 5.8 万字的普通填充文本 | 200（所以不是长度阈值） |
| DSH claude-code 的人设正文（首句已换官方）单独发 | 200 |
| 官方首句 + 其余运行时段落 | 400 / 11128 |
| 官方首句 + 搜索工具说明、后台任务/目标/工作流派生说明、桌面控制说明、MCP/UI 说明 | 各 200 |
| 官方首句 + DSH 的 `@` 路径约定段 | 400 / 11128 |
| 官方首句 + 含 `DeepSeek Harness` 的运行时上下文、GUI 两段 | 400 / 11128 |
| 同一完整系统提示词，改掉下面两处指纹后 | 200，`prompt_tokens=12645` |
| 上一条的改写结果，再加 94 个真实工具声明、`max_tokens/max_completion_tokens=128000`、`reasoning_effort=max`、`reasoning_summary=auto`、`verbosity=high`、`store=false` | 200，正常返回 `OK` |

两处额外指纹的具体范围：

1. **自指 `DeepSeek Harness`**。把两段里的这个短语换成普通称呼就放行；同一批
   文本里的 `DSH`、`dsh-ui`、`__DSH_BOOT__`、`dsh web` 都不是触发点，**不要
   清掉这些代码标识符**。工具声明里也有这些字样，但上表最后一行证明工具声明
   可以原样带着走。
2. **DSH 的 `@` 路径约定整段**（从 `Tokens prefixed with @ ...` 到
   `@"..." quotes a path containing spaces.`）。它看起来像普通工具说明，实测
   却是组合指纹：前三句分别单独发都 200，前两句连发就 400，整段配官方首句也
   400。换成含义相同的普通写法后，配合第 1 条，完整系统提示词通过。

历史消息的边界也单独探过（官方短系统提示词，assistant 历史里带一段内容，再问
`Reply with OK.`）：

| assistant 历史里放什么 | 上游 |
|---|---|
| 正常答复 `This project is about DeepSeek Harness ...` | 200，放行 |
| 正常答复里原样引用整段 `@` 路径约定 | 400 / 11128 |
| `reasoning_content` 里写 `DeepSeek Harness` | 200，放行 |
| `reasoning_content` 里放整段 `@` 路径约定 | 200，放行 |

DSH 的 pi-ai 确实会把历史思考放进 `reasoning_content` 回传（会话的 replay 块
`thinkingSignature` 就是这个名字），但实测它既不被品牌词触发，也不被路径段
触发。所以**不要为了让日志好看去洗思考字段**：`reasoning_content` / `reasoning`
原样保留，避免改坏模型的思考连续性或前缀缓存。

因此 `buildChatBody` 对 **CN** 副本的规则是：

- `system` / `developer` 的 `content`：换掉自报家门，清 `DeepSeek Harness`
  自指与 `@` 路径约定（`developer` 随后仍改成 `system`）；
- `assistant` 的 `content`：保留提到 `DeepSeek Harness` 的正常答复，只清 `@`
  路径约定（真实 CN 会因此 11128）；已知禁用开场白仍由原有规则替换；
- `user`、`tool`、`tool_calls` 参数、工具声明：不动；`reasoning_content` /
  `reasoning`：不动。

路径约定用 `replaceAll` 清同一字段里的每一份，诊断计数也按实际份数算；它只认
当前 DSH 版本逐字原文，换行或改写变体尚未实测。全球区保持原有改写不动——它一直
能用带这些内容的 DSH 请求正常答复。

上一轮修复曾把“用带新开场白的小请求打到网关得到 200”当作验证通过；那条实际由
`workbuddy-global` 答出，CN 从未成功。**验证 CN 修复必须看到真实 CN 的 200 和
`usage_event.upstream_id = workbuddy-cn`，不能拿 global 的成功代替。**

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
