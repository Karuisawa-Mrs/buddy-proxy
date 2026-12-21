// test/workbuddy/transport.ts — WorkBuddy 请求体的形状、会话 id、200 里的错信封。
//
//   node --experimental-strip-types test/workbuddy/transport.ts
//
// 离线：不连上游（错信封那一段是本地造的一个 200 答复）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish } from "../shared/harness.ts";

// 库第一次被问的时候才打开自己的文件，所以数据目录要指到临时的那份。
process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "workbuddy-transport-"));

const { buildChatBody, conversationIdFor, aggregateStream } = await import("../../lib/workbuddy/transport.ts");

const model = {
  id: "hy3",
  display_name: "Hy3",
  credits: 0,
  context: 1000000,
  maxOutput: 32000,
  vision: false,
  tools: true,
  reasoning: true,
  onlyReasoning: false,
  efforts: ["low", "high", "max"],
  temperature: 0.9,
  topP: 1,
};

const noTools = { ...model, id: "no-tools", tools: false, efforts: [] as string[] };
console.log("");
console.log("the request body");

const body = buildChatBody(
  { model: "hy3", messages: [{ role: "user", content: "hi" }], reasoning_effort: "medium", temperature: 0.1 },
  model,
);
check("the thinking level is clamped", body.reasoning_effort === "low", String(body.reasoning_effort));
check("the caller's temperature is kept", body.temperature === 0.1);
check("the model carries no field the client does not send", !("cache_retention" in body));
check("the stream is asked for", body.stream === true);
check("the usage is asked for", body.stream_options?.include_usage === true);

const withTools = buildChatBody(
  { model: "no-tools", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function" }] },
  noTools,
);
check("a model without tools is sent no tools", !("tools" in withTools));

const defaults = buildChatBody({ model: "hy3", messages: [{ role: "user", content: "hi" }] }, model);
check("the model's own temperature is sent when the caller has none", defaults.temperature === 0.9);
check("the model's own top_p is sent when the caller has none", defaults.top_p === 1);

console.log("");
console.log("the channel check inside a 200");

// 上游有时用 200 回一个错。正文是 JSON 信封（业务码 + 说明），不是 SSE。
// 非流式那条路要认出它 —— 当成正常的帧的话，客户端收到一个空的 200 答复，
// 看着像模型答了个空，理由也没有（2026-11-03，作者复查发现）。
{
  const { aggregateStream } = await import("../../lib/workbuddy/transport.ts");
  const envelope = JSON.stringify({
    code: 11128,
    msg: "Illegal API invocation from an unapproved channel",
    requestId: "00000000-0000-4000-8000-000000000000",
  });
  const response = new Response(`data: ${envelope}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
  let caught: (Error & { hint?: unknown }) | null = null;
  try {
    await aggregateStream(response, "hy3");
  } catch (e) {
    caught = e as Error & { hint?: unknown };
  }
  check("它报错了", caught !== null, String(caught));
  check("报的是上游拒了", String(caught?.message ?? "").includes("rejected"), String(caught?.message));
  const { businessCodeOf } = await import("../../lib/upstream/status.ts");
  check("业务码是 11128", businessCodeOf(caught) === 11128, String(businessCodeOf(caught)));
  check("理由留给客户端看", String(caught?.hint ?? "").includes("unapproved channel"), String(caught?.hint));
}
console.log("");
console.log("the conversation id");

const messages = [
  { role: "system", content: "You are CodeBuddy Code." },
  { role: "user", content: "the first question" },
];
const first = conversationIdFor(messages);
const grown = conversationIdFor([...messages, { role: "assistant", content: "an answer" }, { role: "user", content: "another" }]);
check("the id is the same for the same conversation", first === grown);
check("a different conversation gets a different id", first !== conversationIdFor([{ role: "user", content: "other" }]));
check("the id looks like a uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(first), first);
check("a client that brings its own id keeps it", conversationIdFor(messages, "client-id") === "client-id");

console.log("");
console.log("the thinking summary");

check("a model that thinks is asked for a summary", defaults.reasoning_summary === "auto", String(defaults.reasoning_summary));
check("a model that thinks is asked for a verbose answer", defaults.verbosity === "high", String(defaults.verbosity));

const noThinking = buildChatBody({ model: "plain", messages: [{ role: "user", content: "hi" }] }, {
  ...model,
  id: "plain",
  reasoning: false,
});
check("a model that does not think is asked for no summary", !("reasoning_summary" in noThinking));
check("a model that does not think is asked for no verbosity", !("verbosity" in noThinking));

console.log("");
console.log("the client went away");

// 插件只许报「这条流被掐断了」这个原始事实：认出「是客户端走了、不该记冷却」
// 是核心层的事（lib/upstream/forward/client-gone.ts 的 clientGoneOf）。下面钉
// 两件事：抛出来的是 abort 形状（核心层才认得出），而且不是核心层的那个错误
// —— 插件自己造一个的话，核心层就再也分不清真假。
{
  const { aggregateStream } = await import("../../lib/workbuddy/transport.ts");
  // 核心层那个错误：这里只用来证明「插件没有造它」，判据不从它取。
  const { ClientGoneError } = await import("../../lib/upstream/forward/context.ts");
  const cut = new AbortController();
  cut.abort();
  const nothing = new Response(new ReadableStream<Uint8Array>({ start: (c) => c.close() }), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
  let gone: unknown = null;
  try {
    await aggregateStream(nothing, "hy3", cut.signal);
  } catch (e) {
    gone = e;
  }
  check("a stream read for a client that left reports the cut", gone !== null, String(gone));
  check(
    "the plugin reports it in the abort shape, not as its own verdict",
    (gone as { name?: unknown } | null)?.name === "AbortError",
    String((gone as Error | null)?.name),
  );
  check("the plugin does not build the core's client-gone error", !(gone instanceof ClientGoneError), String(gone));

  // 流读到一半客户端走了：上游那一帧的错不该被当成上游的失败报出去 ——
  // 报出去的还是「掐断了」，由核心层决定这意味着什么。
  const middle = new AbortController();
  const cutMidway = new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        // 这一读先以「上游的流出错」失败，信号在下一拍才掐断：catch 里
        // signal.aborted 已经为真，走的就是「掐断了」那条路。两件事的顺序
        // 不能反 —— 先掐断的话，读会以 done 收场，根本到不了那个 catch。
        c.error(new Error("socket closed"));
        queueMicrotask(() => middle.abort());
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
  let midway: unknown = null;
  try {
    await aggregateStream(cutMidway, "hy3", middle.signal);
  } catch (e) {
    midway = e;
  }
  check("a stream cut midway reports the cut", midway !== null, String(midway));
  check(
    "a cut midway is still the abort shape",
    (midway as { name?: unknown } | null)?.name === "AbortError",
    String((midway as Error | null)?.name),
  );
  check("a cut midway is not the core's client-gone error", !(midway instanceof ClientGoneError), String(midway));
}

console.log("");
console.log("CN 的真实序列化路径：按账号区域清洗，假上游收到的就是外发报文");

{
  const { startFakeUpstream } = await import("../shared/fake-upstream.ts");
  const { setSecret } = await import("../../lib/store/index.ts");
  const { addAccount } = await import("../../lib/platform/providers.ts");
  const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
  ensureSimulatedPlatform("workbuddy-cn");
  ensureSimulatedPlatform("workbuddy-global");

  const cnAccount = addAccount({ platform: "workbuddy-cn" });
  const globalAccount = addAccount({ platform: "workbuddy-global" });
  const cnId = String(cnAccount.id ?? "");
  const globalId = String(globalAccount.id ?? "");
  check("CN 与全球区测试账号都建出来了", Boolean(cnId && globalId), `${JSON.stringify(cnAccount)} / ${JSON.stringify(globalAccount)}`);
  for (const [id, region] of [[cnId, "cn"], [globalId, "global"]] as const) {
    setSecret(`session:provider:${id}`, "session", {
      accessToken: "access_TESTONLY_workbuddy_transport", // privacy:allow — 编造的样例，只发到本地假上游
      refreshToken: "refresh_TESTONLY_workbuddy_transport", // privacy:allow — 编造的样例，只发到本地假上游
      expiresAtMs: Date.now() + 24 * 3600 * 1000,
      refreshExpiresAtMs: Date.now() + 7 * 24 * 3600 * 1000,
      generation: 1,
      uid: `TESTONLY-${region}`, // privacy:allow — 编造的样例，只发到本地假上游
      nickname: "test", // privacy:allow — 编造的样例
      domain: "127.0.0.1",
      region,
      loginAtMs: Date.now(),
      refreshedAtMs: Date.now(),
    });
  }

  const fake = await startFakeUpstream(() => ({
    status: 200,
    headers: { "content-type": "text/event-stream" },
    body: "data: [DONE]\n\n",
  }));
  process.env.WORKBUDDY_CHAT_BASE = fake.url;
  const pathHint =
    'Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root; absolute paths identify files or directories on the host. A trailing slash marks a directory: list it when its contents matter. Anything else is a file: use the read tool when its contents are needed, and do not claim to have inspected it before reading. @"..." quotes a path containing spaces.';
  const raw = {
    model: "deepseek-v4.1-flash",
    messages: [
      {
        role: "system",
        content: `You are an agent working with the user toward their goals, using your own judgment along the way. Use the instructions below and the tools available to you to assist the user.\n\n${pathHint}\nThe runtime context names the DeepSeek Harness implementation checkout.`,
      },
      { role: "user", content: `Keep my DeepSeek Harness question and this sample:\n${pathHint}` },
      {
        role: "assistant",
        content: `I will check DeepSeek Harness.\n${pathHint}`,
        reasoning_content: `First line of thinking.\nThe runtime is DeepSeek Harness.\n${pathHint}`,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"@src/index.ts","note":"DeepSeek Harness"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: `Tool result mentions DeepSeek Harness and:\n${pathHint}` },
    ],
    tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
  };
  const original = JSON.stringify(raw);
  try {
    const { workbuddyChat } = await import("../../lib/workbuddy/transport.ts");

    const cn = await workbuddyChat(raw as any, { providerId: cnId, model });
    await cn.response.body?.cancel();
    const sentCn = JSON.parse(fake.requests.at(-1)!.body);
    const sys = String(sentCn.messages[0].content);
    check("假上游收到 CN 的 POST /v2/chat/completions", fake.requests.at(-1)!.url === "/v2/chat/completions", fake.requests.at(-1)!.url);
    check("序列化后的 CN system 已换成官方身份并去掉自指与路径指纹", sys.startsWith("You are CodeBuddy Code.") && !/deepseek harness/i.test(sys) && !sys.includes(pathHint) && sys.includes("An @-prefixed token"), sys.slice(0, 220));
    check("序列化后的 CN user 原文保留", sentCn.messages[1].content === raw.messages[1].content, String(sentCn.messages[1].content));
    check("序列化后的 CN reasoning_content 原样保留", sentCn.messages[2].reasoning_content === raw.messages[2].reasoning_content, String(sentCn.messages[2].reasoning_content));
    check(
      "序列化后的 CN assistant 正常提及品牌词保留，只替换路径约定",
      String(sentCn.messages[2].content).includes("I will check DeepSeek Harness.") && !String(sentCn.messages[2].content).includes(pathHint) && String(sentCn.messages[2].content).includes("An @-prefixed token"),
      String(sentCn.messages[2].content),
    );
    check("序列化后的 CN assistant tool_calls 保留", sentCn.messages[2].tool_calls[0].function.arguments === raw.messages[2].tool_calls?.[0]?.function.arguments, JSON.stringify(sentCn.messages[2]));
    check("序列化后的 CN tool 结果保留", sentCn.messages[3].content === raw.messages[3].content, String(sentCn.messages[3].content));
    check("CN 外发仍带工具声明", sentCn.tools?.[0]?.function?.name === "read", JSON.stringify(sentCn.tools));
    check("CN 改写后调用方原文没变", JSON.stringify(raw) === original);

    const global = await workbuddyChat(raw as any, { providerId: globalId, model });
    await global.response.body?.cancel();
    const sentGlobal = JSON.parse(fake.requests.at(-1)!.body);
    check("全球区不应用 CN 的额外清洗", String(sentGlobal.messages[0].content).includes("DeepSeek Harness") && String(sentGlobal.messages[0].content).includes(pathHint), String(sentGlobal.messages[0].content).slice(0, 220));
    check("全球区的 reasoning_content 原样保留", sentGlobal.messages[2].reasoning_content === raw.messages[2].reasoning_content, String(sentGlobal.messages[2].reasoning_content));
  } finally {
    await fake.close();
    delete process.env.WORKBUDDY_CHAT_BASE;
  }
}

finish();
