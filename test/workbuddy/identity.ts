// test/workbuddy/identity.ts — WorkBuddy 模拟端的身份：官方那句开头，以及把别的客户端那句抹掉。
//
//   node --experimental-strip-types test/workbuddy/identity.ts
//
// 离线：不连上游。两段录下来的真请求（放行的那次与被渠道校验拦下的那次）是凭据：
// 两次只差开头那句。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish } from "../shared/harness.ts";
import type { Json } from "../../lib/core/json.ts";
import type { Usage } from "../../lib/dialect/cache.ts";

process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "workbuddy-identity-"));

const { buildChatBody } = await import("../../lib/workbuddy/transport.ts");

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
console.log("");
console.log("the identity of the caller");

// The upstream's channel check reads the first line of every system, developer
// and assistant message and refuses the request when it names a client that is
// not theirs (code 11128).
const foreign = "You are Claude Code, Anthropic's official CLI for Claude.";
const systemOf = (b: Json): string => String(b.messages[0]?.content ?? "");

// The simulated client's own opening line has to be the official client's,
// byte for byte (AGENTS.md: 模拟端的指纹要跟上游的封闭客户端对齐).
// The official one is "You are CodeBuddy Code." — the first line of the
// cli-agent-prompt template in the client's product.json and in the product
// config the upstream itself serves.
const { DEFAULT_SYSTEM } = await import("../../lib/workbuddy/identity.ts");
check("the simulated client's line is the official one", DEFAULT_SYSTEM === "You are CodeBuddy Code.", DEFAULT_SYSTEM);

const rewritten = buildChatBody(
  { model: "hy3", messages: [{ role: "system", content: `${foreign}\n\nThe rest of the prompt.` }, { role: "user", content: "hi" }] },
  model,
);
check("the foreign opening line is gone", !systemOf(rewritten).startsWith(foreign), systemOf(rewritten).slice(0, 80));
check("no half sentence is left behind", !systemOf(rewritten).includes("Anthropic's official CLI"), systemOf(rewritten).slice(0, 80));
check("the rest of the prompt is kept", systemOf(rewritten).includes("The rest of the prompt."));
check("the simulated client's own line is used", systemOf(rewritten).startsWith(DEFAULT_SYSTEM), systemOf(rewritten).slice(0, 40));

const lowercase = buildChatBody(
  { model: "hy3", messages: [{ role: "system", content: foreign.toLowerCase() }, { role: "user", content: "hi" }] },
  model,
);
check("the check does not care about the case", !systemOf(lowercase).toLowerCase().includes("claude code"), systemOf(lowercase));

// The upstream counts leading spaces as the opening too (measured).
const spaced = buildChatBody(
  { model: "hy3", messages: [{ role: "system", content: `  ${foreign}` }, { role: "user", content: "hi" }] },
  model,
);
check("leading spaces do not hide the opening", !systemOf(spaced).toLowerCase().includes("claude code"), systemOf(spaced));

const inside = buildChatBody(
  { model: "hy3", messages: [{ role: "system", content: `${DEFAULT_SYSTEM}\n${foreign}` }, { role: "user", content: "hi" }] },
  model,
);
check("a line that is not the opening one is left alone", systemOf(inside).includes(foreign), systemOf(inside));

const plain = buildChatBody(
  { model: "hy3", messages: [{ role: "system", content: DEFAULT_SYSTEM }, { role: "user", content: "hi" }] },
  model,
);
check("an ordinary system prompt is untouched", systemOf(plain) === DEFAULT_SYSTEM, systemOf(plain));

const inUser = buildChatBody(
  { model: "hy3", messages: [{ role: "user", content: foreign }] },
  model,
);
check("the line in a user message is left alone", String(inUser.messages[1]?.content) === foreign);

// The system prompt in parts (the OpenAI dialect's content array): the opening
// is the first part.
const inParts = buildChatBody(
  { model: "hy3", messages: [{ role: "system", content: [{ type: "text", text: foreign }, { type: "text", text: "more" }] }, { role: "user", content: "hi" }] },
  model,
);
const parts = inParts.messages[0]?.content as Array<{ text?: string }>;
check("the first part of a system prompt in parts is rewritten", !String(parts?.[0]?.text ?? "").toLowerCase().includes("claude code"), String(parts?.[0]?.text));
check("the other parts are kept", String(parts?.[1]?.text ?? "") === "more", String(parts?.[1]?.text));

// 多段系统提示词里，第一段就是一段纯文本的时候，那段文本就是开头。
{
  const plainParts = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: [foreign, "more"] }, { role: "user", content: "hi" }] },
    model,
  );
  const first = (plainParts.messages[0]?.content as unknown[])?.[0];
  check("a plain first part is rewritten too", !String(first ?? "").toLowerCase().includes("claude code"), String(first));
  check("the rest is kept", String((plainParts.messages[0]?.content as unknown[])?.[1]) === "more");
}

// The caller's body must not be touched: the same body goes to the other
// upstreams of a published model, one after the other.
const shared = { model: "hy3", messages: [{ role: "system", content: foreign }, { role: "user", content: "hi" }] };
buildChatBody(shared, model);
check("the caller's body is not rewritten", String((shared.messages[0] as any).content) === foreign, String((shared.messages[0] as any).content));
console.log("");
console.log("the two recorded channel checks");

// 同一句请求，只差系统提示词开头那句自报家门 —— 一次放行，一次被拦。两次
// 都对着真的 WorkBuddy 上游打的，答复都录下来了（fixtures 里）。
//
// 这两条对照是「渠道校验认的是开头那句」这件事的凭据。两个 fixture 都记着
// 当时发出去的**整个请求体**：把被拦那次的开头那句换成放行那次的那句，两个
// 请求体就完全相等 —— 别的（模型、参数、user 那句话）一个字都没差。
//
// 用「整个请求体」而不是手抄几个字段：抄错一个字符没有人会发现。
{
  const { readFixture } = await import("../shared/fixture-name.ts");
  const { businessCodeOfBody } = await import("../../lib/upstream/status.ts");
  const { DEFAULT_SYSTEM, rewriteSystemContent } = await import("../../lib/workbuddy/identity.ts");
  const { aggregateStream } = await import("../../lib/workbuddy/transport.ts");
  const { cachedInputOfOpenAI } = await import("../../lib/dialect/cache.ts");

  const accepted = readFixture("workbuddy-channel-check-accepted.json");
  const rejected = readFixture("workbuddy-channel-check-11128.json");

  check("放行的那次录下来了", Boolean(accepted), "fixture missing");
  check("被拦的那次录下来了", Boolean(rejected), "fixture missing");
  check("它们打的是同一个上游", accepted?.upstream === rejected?.upstream, `${accepted?.upstream} / ${rejected?.upstream}`);

  // 两次的请求体：把开头那句换掉，两个请求体应当完全相等。
  const acceptedBody = accepted?.requestBody as any;
  const rejectedBody = rejected?.requestBody as any;
  const systemOf = (body: Json): string => String(body?.messages?.[0]?.content ?? "");
  const firstLineOf = (body: Json): string => systemOf(body).split("\n")[0];

  check("放行那次录下了请求体", Boolean(acceptedBody), "no request body");
  check("被拦那次录下了请求体", Boolean(rejectedBody), "no request body");
  check("两次的请求头一样", JSON.stringify([...(accepted?.requestHeaderNames ?? [])].sort()) === JSON.stringify([...(rejected?.requestHeaderNames ?? [])].sort()), `${accepted?.requestHeaderNames?.length} / ${rejected?.requestHeaderNames?.length}`);

  // 把被拦那次的开头那句换成放行那次的那句 —— 两个请求体应当完全相等。
  // 这一条把「别的都一样」变成机械的比对。
  const rewritten = JSON.parse(JSON.stringify(rejectedBody));
  rewritten.messages[0].content = systemOf(rejectedBody).replace(
    firstLineOf(rejectedBody),
    firstLineOf(acceptedBody),
  );
  check("换掉开头那句之后，两个请求体完全相等", JSON.stringify(rewritten) === JSON.stringify(acceptedBody), JSON.stringify(rewritten));
  check("开头那句本来不一样", firstLineOf(acceptedBody) !== firstLineOf(rejectedBody), `${firstLineOf(acceptedBody)} / ${firstLineOf(rejectedBody)}`);

  // 放行的那次：200，流式答复，里面有正常的帧。
  check("放行的那次是 200", accepted?.status === 200, String(accepted?.status));
  check("放行的那次是流", String(accepted?.headers?.["content-type"] ?? "").includes("event-stream"), String(accepted?.headers?.["content-type"]));
  check("放行的那次有收尾帧", (accepted?.body ?? "").includes("data: [DONE]"), (accepted?.body ?? "").slice(-120));

  // 「不是错误信封」用生产解析器证明：aggregateStream 见到信封会抛错，跑通
  // 本身就是它不是信封的证据，同时说明整条流能被解析成一次答复。
  let aggregated: { choices?: { message?: { content?: unknown } }[]; usage?: Usage } | null = null;
  let aggregateError: unknown = null;
  try {
    aggregated = await aggregateStream(
      new Response(accepted?.body ?? "", { headers: { "content-type": "text/event-stream" } }),
      "hy3",
    );
  } catch (e) {
    aggregateError = e;
  }
  check("放行那次能解析成一次答复", aggregateError === null, String(aggregateError));
  check("放行那次答了话", aggregated?.choices?.[0]?.message?.content === "ok", String(aggregated?.choices?.[0]?.message?.content));
  check("放行那次报了用量", Boolean(aggregated?.usage), JSON.stringify(aggregated?.usage ?? {}));

  // 缓存命中数在上游的 usage 里报了两次：prompt_tokens_details.cached_tokens
  // 与 prompt_cache_hit_tokens。这份样本两个都是 0（问的是「say ok」，没什么
  // 可缓存的），所以这里只断「两个字段都在」；「取第一个非零」那条口径由
  // test/core/dialect-cache.ts 用真数字断。
  check("缓存命中数报了两次", aggregated?.usage?.prompt_tokens_details?.cached_tokens !== undefined && aggregated?.usage?.prompt_cache_hit_tokens !== undefined, JSON.stringify(aggregated?.usage ?? {}));
  // 少了 `?.` 是故意的：usage 不在的时候这句要炸（空过不算过），而不是
  // 悄悄当成 0。
  check("取出来的是 0（这份样本没命中）", aggregated?.usage ? cachedInputOfOpenAI(aggregated.usage) === 0 : false, String(cachedInputOfOpenAI(aggregated?.usage)));

  // 被拦的那次：400，业务码 11128，正文说的是渠道校验。
  check("被拦的那次是 400", rejected?.status === 400, String(rejected?.status));
  check("被拦的那次业务码是 11128", businessCodeOfBody(rejected?.body ?? "") === 11128, String(businessCodeOfBody(rejected?.body ?? "")));
  check("被拦那次正文里说的是渠道校验", (rejected?.body ?? "").includes("unapproved channel"), (rejected?.body ?? "").slice(0, 120));
  check("被拦那次正文里没有账号标识", !(rejected?.body ?? "").includes("@") && !(rejected?.body ?? "").includes("user_id"), (rejected?.body ?? "").slice(0, 120));

  // 录下来的时候各自用的开头那句。
  check("放行那次开头是官方那句", firstLineOf(acceptedBody) === DEFAULT_SYSTEM, firstLineOf(acceptedBody));
  check("被拦那次开头是 Claude Code 那句", firstLineOf(rejectedBody).startsWith("You are Claude Code"), firstLineOf(rejectedBody));

  // 关键的那一条：把被拦那次用的开头那句改写掉，得到的就是放行那次用的那句。
  // 模拟端做的正是这件事（rewriteSystemContent）。
  check(
    "改写被拦那次的那句，得到的是放行那次的那句",
    rewriteSystemContent(firstLineOf(rejectedBody)) === firstLineOf(acceptedBody),
    String(rewriteSystemContent(firstLineOf(rejectedBody))),
  );
}

// developer 角色：上游的渠道校验也拒它（同一个 11128），官方客户端只发 system。
// 同一件事的新名字，所以改成 system 发出去；原数组不动（同一个 body 会依次交给
// 好几个上游）。
{
  const input: Json = {
    messages: [
      { role: "system", content: "You are CodeBuddy Code." },
      { role: "developer", content: "Be concise." },
      { role: "user", content: "hi" },
    ],
  };
  const out = buildChatBody(input, model);
  const roles = (out.messages as Json[]).map((m) => m.role);
  check("developer 改成 system 发出去", roles.join(",") === "system,system,user", roles.join(","));
  check("developer 的内容原样保留", (out.messages as Json[])[1].content === "Be concise.", String((out.messages as Json[])[1].content));
  check("调用方的原数组没被改", (input.messages as Json[])[1].role === "developer", String((input.messages as Json[])[1].role));

  const first = buildChatBody({ messages: [{ role: "developer", content: "Be concise." }, { role: "user", content: "hi" }] }, model);
  const firstRoles = (first.messages as Json[]).map((m) => m.role);
  check("developer 在最前面时也不会留下 developer", !firstRoles.includes("developer"), firstRoles.join(","));
}

console.log("");
console.log("DSH 的开场白也过不了渠道校验（2026-12-20 实测）");

// 模拟端自己是 DSH 的调用方时，系统提示词的第一行是 DSH 自己的身份说明：
//   "You are an AI agent powered by DeepSeek Harness."
// 上游把它当成「不是官方客户端」，回 400 / 11128（与 Claude Code 那句同一个码）。
// 实测（对真实的 WorkBuddy 上游）：
//   · 只认第一行；同一段里的第二行、空行之后都不算；
//   · 每条 system、developer、assistant 消息都看；
//   · 一条消息拆成多段时，每一段各自算一次开头；
//   · 整句一字不差就拦，后面带不带句号、带不带别的字都一样。
{
  const dsh = "You are an AI agent powered by DeepSeek Harness.";
  const official = DEFAULT_SYSTEM;

  const head = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: dsh }, { role: "user", content: "hi" }] },
    model,
  );
  check("DSH 那句开场白被换掉", systemOf(head) === official, systemOf(head));
  check("DSH 那句不在开头就原样保留", (() => {
    const b = buildChatBody(
      { model: "hy3", messages: [{ role: "system", content: `${official}\n\n${dsh}` }, { role: "user", content: "hi" }] },
      model,
    );
    return systemOf(b).includes(dsh);
  })());

  // 大小写、前面的空格、后面的尾巴。断言写的是实测出来的规则：换掉的只有
  // 开场白本身，前导空格原样留着，后面的尾巴一字不动。
  for (const [name, text, expected] of [
    ["小写", dsh.toLowerCase(), official],
    ["前面有空格", `  ${dsh}`, `  ${official}`],
    ["前面有制表符", `\t${dsh}`, `\t${official}`],
    ["后面没有句号", dsh.replace(/\.$/, ""), official],
    ["后面带别的字", `${dsh} Extra.`, `${official} Extra.`],
    ["后面带叹号", dsh.replace(/\.$/, "!"), `${official}!`],
  ] as const) {
    const b = buildChatBody(
      { model: "hy3", messages: [{ role: "system", content: text }, { role: "user", content: "hi" }] },
      model,
    );
    check(`DSH 那句（${name}）被换成官方那句，其余不动`, systemOf(b) === expected, systemOf(b));
  }

  // 换行不能被当成前导空白吃掉：上游只认第一行，首行为空、开场白在第二行的
  // 文本是放行的，原文不动。
  const afterNewline = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: `\n${dsh}` }, { role: "user", content: "hi" }] },
    model,
  );
  check("换行之后的开场白不算开头，原文不动", systemOf(afterNewline) === `\n${dsh}`, JSON.stringify(systemOf(afterNewline)));

  // 只看第一行：第二行、空行之后都不算开头（实测放行），所以不动它们。
  const second = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: `You are a helpful assistant.\n${dsh}` }, { role: "user", content: "hi" }] },
    model,
  );
  check("DSH 那句不在第一行就不动", systemOf(second) === `You are a helpful assistant.\n${dsh}`, systemOf(second));

  // assistant 消息也看（实测：assistant 开头是 DSH 那句、是 Claude Code 那句，
  // 都被拦；assistant 正常的回话不动）。
  const assistant = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: official }, { role: "assistant", content: dsh }, { role: "user", content: "hi" }] },
    model,
  );
  check("assistant 开头的 DSH 那句被换掉", String(assistant.messages[1]?.content) === official, String(assistant.messages[1]?.content));
  const assistantCC = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: official }, { role: "assistant", content: foreign }, { role: "user", content: "hi" }] },
    model,
  );
  check("assistant 开头的 Claude Code 那句被换掉", String(assistantCC.messages[1]?.content).startsWith(official), String(assistantCC.messages[1]?.content));
  const assistantPlain = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: official }, { role: "assistant", content: "Sure, here is how." }, { role: "user", content: "hi" }] },
    model,
  );
  check("assistant 正常的回话不动", String(assistantPlain.messages[1]?.content) === "Sure, here is how.", String(assistantPlain.messages[1]?.content));

  // user 消息不看（实测：user 里就是 DSH 那句、Claude Code 那句，都放行）。
  const inUserDSH = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: official }, { role: "user", content: dsh }] },
    model,
  );
  check("user 消息里的 DSH 那句不动", String(inUserDSH.messages[1]?.content) === dsh, String(inUserDSH.messages[1]?.content));

  // 多段：每一段各自算开头（实测：DSH 那句放在第二段照样被拦）。
  const partsBoth = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: [{ type: "text", text: official }, { type: "text", text: dsh }] }, { role: "user", content: "hi" }] },
    model,
  );
  const partsBothArr = partsBoth.messages[0]?.content as Array<{ text?: string }>;
  check("system 的第二段开头的 DSH 那句也被换掉", String(partsBothArr?.[1]?.text ?? "").startsWith(official), String(partsBothArr?.[1]?.text));

  const partsAssistant = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: official }, { role: "assistant", content: [{ type: "text", text: "ok" }, { type: "text", text: dsh }] }, { role: "user", content: "hi" }] },
    model,
  );
  const partsAssistantArr = partsAssistant.messages[1]?.content as Array<{ text?: string }>;
  check("assistant 的第二段开头的 DSH 那句也被换掉", String(partsAssistantArr?.[1]?.text ?? "").startsWith(official), String(partsAssistantArr?.[1]?.text));

  // developer 消息：先按被看的角色改写内容，再改成 system 发出去。
  const developerDSH = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: official }, { role: "developer", content: dsh }, { role: "user", content: "hi" }] },
    model,
  );
  check("developer 那条也改写成 system 且开场白被换掉", developerDSH.messages[1]?.role === "system" && String(developerDSH.messages[1]?.content) === official, `${String(developerDSH.messages[1]?.role)} / ${String(developerDSH.messages[1]?.content)}`);
}

console.log("");
console.log("不该动的东西一动不动");

// 会被扫描的角色里，不匹配开场白的形状原样通过：assistant 的 tool_calls 与
// null content、content 数组里的非文本段、别的角色、缺 role 的消息。
{
  const dsh = "You are an AI agent powered by DeepSeek Harness.";
  const official = DEFAULT_SYSTEM;

  const toolCall = buildChatBody(
    {
      model: "hy3",
      messages: [
        { role: "system", content: official },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", content: "file body", tool_call_id: "call_1" },
        { role: "user", content: "hi" },
      ],
    },
    model,
  );
  const assistant = toolCall.messages[1] as Json;
  check("assistant 的 null content 原样保留", assistant.content === null, String(assistant.content));
  check("assistant 的 tool_calls 原样保留", JSON.stringify(assistant.tool_calls) === JSON.stringify([{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } }]), JSON.stringify(assistant.tool_calls));
  check("tool 消息原样保留", toolCall.messages[2]?.role === "tool" && toolCall.messages[2]?.content === "file body", JSON.stringify(toolCall.messages[2]));

  const parts = buildChatBody(
    {
      model: "hy3",
      messages: [
        { role: "system", content: official },
        {
          role: "assistant",
          content: [
            { type: "image_url", image_url: { url: "https://example.invalid/x.png" } },
            { type: "text" },
            null,
            42,
            { type: "text", text: "ok" },
          ],
        },
        { role: "user", content: "hi" },
      ],
    },
    model,
  );
  const partsOut = parts.messages[1]?.content as unknown[];
  check("content 数组里非文本的段原样保留", JSON.stringify(partsOut?.[0]) === JSON.stringify({ type: "image_url", image_url: { url: "https://example.invalid/x.png" } }), JSON.stringify(partsOut?.[0]));
  check("没有 text 字段的对象段原样保留", JSON.stringify(partsOut?.[1]) === JSON.stringify({ type: "text" }), JSON.stringify(partsOut?.[1]));
  check("null 段原样保留", partsOut?.[2] === null, String(partsOut?.[2]));
  check("数字段原样保留", partsOut?.[3] === 42, String(partsOut?.[3]));
  check("文本段原样保留（不匹配开场白）", JSON.stringify(partsOut?.[4]) === JSON.stringify({ type: "text", text: "ok" }), JSON.stringify(partsOut?.[4]));

  const oddRoles = buildChatBody(
    {
      model: "hy3",
      messages: [
        { role: "system", content: official },
        { content: dsh },
        { role: null, content: dsh },
        { role: "user", content: "hi" },
      ],
    },
    model,
  );
  check("缺 role 的消息不抛错也原样保留", oddRoles.messages[1]?.content === dsh, String(oddRoles.messages[1]?.content));
  check("role 为 null 的消息原样保留", oddRoles.messages[2]?.content === dsh, String(oddRoles.messages[2]?.content));

  // 调用方的嵌套结构（content 数组与 part 对象）不被就地改写。
  const nested = { model: "hy3", messages: [{ role: "system", content: official }, { role: "assistant", content: [{ type: "text", text: dsh }, { type: "text", text: "keep" }] }, { role: "user", content: "hi" }] };
  const nestedPartBefore = JSON.stringify((nested.messages[1] as { content: unknown[] }).content);
  buildChatBody(nested, model);
  check("调用方的 content 数组与 part 对象没被改", JSON.stringify((nested.messages[1] as { content: unknown[] }).content) === nestedPartBefore, JSON.stringify((nested.messages[1] as { content: unknown[] }).content));
}

console.log("");
console.log("同一条系统提示词里的别的客户端开场白（2026-12-20 实测）");

// 实测：别的客户端（Cursor、Codex、OpenCode、pi、Kimi、Qwen、Cline、Aider、
// Crush、Gemini CLI、Kilo Code、Roo、trae、MiniMax Code、Qoder、以及
// "You are a helpful assistant." 这些）的开场白上游都放行，所以原样送出去。
for (const [name, opener] of [
  ["OpenCode", "You are OpenCode, a coding agent."],
  ["Codex", "You are Codex, a coding agent."],
  ["Kimi", "You are Kimi, an AI assistant."],
  ["Cursor", "You are a helpful assistant."],
] as const) {
  const b = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: opener }, { role: "user", content: "hi" }] },
    model,
  );
  check(`${name} 的开场白原样保留`, systemOf(b) === opener, systemOf(b));
}

console.log("");
console.log("DSH 的 claude-code 预设开场白（2026-12-21 从 DSH 会话记录对出来的）");

// DSH 装的是 `dsh-claude-preset`：它把自己的系统提示词注册成
// deployment:persona-prefix，开头是下面这句（预设的 prompt-text.js 里
// CLAUDE_CODE_PROMPT 原文），并遮蔽了 DSH 默认的 harness:identity 那句。
// 失败的那次 DSH 请求因此带着这句自报家门出去；网关把它原样发给 WorkBuddy，
// 上游答的是 400 / 11128。
const ccPreset = "You are an agent working with the user toward their goals, using your own judgment along the way. Use the instructions below and the tools available to you to assist the user.";
const ccPresetSelfIntro = "You are an agent working with the user toward their goals, using your own judgment along the way.";
{
  const official = DEFAULT_SYSTEM;
  const head = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: `${ccPreset}\n\nThe rest of the prompt.` }, { role: "user", content: "hi" }] },
    model,
  );
  check("claude-code 预设那句被换掉", !systemOf(head).includes("toward their goals"), systemOf(head).slice(0, 80));
  check("换成了官方那句", systemOf(head).startsWith(official), systemOf(head).slice(0, 60));
  check("后面的提示词原样保留", systemOf(head).includes("The rest of the prompt."), systemOf(head).slice(-60));

  for (const [name, text, expected] of [
    ["小写", ccPreset.toLowerCase(), official],
    ["前面有空格", `  ${ccPreset}`, `  ${official}`],
    ["后面带别的字", `${ccPreset} Extra.`, `${official} Extra.`],
    ["只有第一句（带句号）", ccPresetSelfIntro, official],
    ["只有第一句（不带句号）", ccPresetSelfIntro.replace(/\.$/, ""), official],
    ["整句后面没有句号", ccPreset.replace(/\.$/, ""), official],
    // 只换了自报家门那一句：第二句（工具说明）也属于开场白，一起换掉；
    // 若它被调用方挪到下一行，就只能动第一行，换行与第二句原样保留。
    ["第二句在下一行", `${ccPresetSelfIntro}\n${ccPreset.slice(ccPresetSelfIntro.length + 1)}\n\nBody.`, `${official}\nUse the instructions below and the tools available to you to assist the user.\n\nBody.`],
  ] as const) {
    const b = buildChatBody(
      { model: "hy3", messages: [{ role: "system", content: text }, { role: "user", content: "hi" }] },
      model,
    );
    check(`claude-code 预设那句（${name}）被换成官方那句，其余不动`, systemOf(b) === expected, systemOf(b));
  }

  // 不切在单词中间：自报家门那句后面粘着字母（wayward / users）就不是这句了。
  const wayward = ccPreset.replace("along the way.", "along the wayward.");
  const waywardBody = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: wayward }, { role: "user", content: "hi" }] },
    model,
  );
  check("第一句粘着字母（wayward）：原文不动", systemOf(waywardBody) === wayward, systemOf(waywardBody).slice(0, 90));
  const users = ccPreset.replace("assist the user.", "assist the users.");
  const usersBody = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: users }, { role: "user", content: "hi" }] },
    model,
  );
  check(
    "第二句粘着字母（users）：只换第一句，不切在单词中间",
    systemOf(usersBody) === `${official} Use the instructions below and the tools available to you to assist the users.`,
    systemOf(usersBody),
  );

  // 只认行首与第一行：不是开头的、在第二行/换行之后的都不动。
  const second = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: `${official}\n\n${ccPreset}` }, { role: "user", content: "hi" }] },
    model,
  );
  check("DSH claude-code 那句不在开头就原样保留", systemOf(second).includes(ccPreset), systemOf(second).slice(0, 80));
  const afterNewline = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: `\n${ccPreset}` }, { role: "user", content: "hi" }] },
    model,
  );
  check("换行之后的不算开头，原文不动", systemOf(afterNewline) === `\n${ccPreset}`, JSON.stringify(systemOf(afterNewline)));
  const inUser = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: official }, { role: "user", content: ccPreset }] },
    model,
  );
  check("user 消息里的 claude-code 预设那句不动", String(inUser.messages[1]?.content) === ccPreset, String(inUser.messages[1]?.content));
  const parts = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: [{ type: "text", text: official }, { type: "text", text: ccPreset }] }, { role: "user", content: "hi" }] },
    model,
  );
  const partsArr = parts.messages[0]?.content as Array<{ text?: string }>;
  check(
    "多段里第二段开头的 claude-code 预设那句整段换成官方那句，第一段不动",
    String(partsArr?.[1]?.text ?? "") === official && String(partsArr?.[0]?.text ?? "") === official,
    String(partsArr?.[1]?.text),
  );
  const assistant = buildChatBody(
    { model: "hy3", messages: [{ role: "system", content: official }, { role: "assistant", content: ccPreset }, { role: "user", content: "hi" }] },
    model,
  );
  check("assistant 开头的 claude-code 预设那句也被换掉", String(assistant.messages[1]?.content) === official, String(assistant.messages[1]?.content));
}

console.log("");
console.log("CN 的额外指纹：DSH 自指与 @ 路径约定（2026-12-21 真实 CN 分段实测）");

{
  const pathHint =
    'Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root; absolute paths identify files or directories on the host. A trailing slash marks a directory: list it when its contents matter. Anything else is a file: use the read tool when its contents are needed, and do not claim to have inspected it before reading. @"..." quotes a path containing spaces.';
  const dshSystem = [
    ccPreset,
    "The user referenced @src/index.ts.",
    pathHint,
    pathHint,
    "Keep dsh-ui and window.__DSH_BOOT__ as code identifiers.",
    "The runtime context names the DeepSeek Harness implementation checkout.",
    "You are interacting with the user through the DeepSeek Harness Web GUI.",
    "You are also a creator for DeepSeek Harness (DSH).",
  ].join("\n");
  const raw = {
    model: "deepseek-v4.1-flash",
    messages: [
      { role: "system", content: dshSystem },
      { role: "user", content: `User text keeps DeepSeek Harness and:\n${pathHint}` },
      {
        role: "assistant",
        content: `Normal answer about DeepSeek Harness.\n${pathHint}`,
        reasoning_content: `You are Claude Code, Anthropic's official CLI for Claude.\nDeepSeek Harness\n${pathHint}`,
        reasoning: `Thinking about DeepSeek Harness.\n${pathHint}`,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"@src/index.ts","note":"DeepSeek Harness"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: `Tool output keeps DeepSeek Harness and:\n${pathHint}` },
      { role: "developer", content: `Developer note about DeepSeek Harness.\n${pathHint}` },
    ],
  };
  const original = JSON.stringify(raw);
  const { channelMarkers, neutralizeDshFingerprint } = await import("../../lib/workbuddy/identity.ts");

  const cn = buildChatBody(raw, model, { region: "cn" });
  const cnMessages = cn.messages as any[];
  const sys = String(cnMessages[0].content);
  check("CN 先换掉 DSH 预设开场白", sys.startsWith(DEFAULT_SYSTEM), sys.slice(0, 90));
  check("CN 外发系统提示词不含 DeepSeek Harness（忽略大小写）", !/deepseek harness/i.test(sys), sys.match(/.{0,30}DeepSeek Harness.{0,30}/i)?.[0] ?? "");
  check("CN 把自指改成普通称呼并保留句意", sys.includes("the agent runtime implementation checkout") && sys.includes("the agent runtime Web GUI"), sys.slice(-420));
  check("CN 把 DSH 的 @ 路径约定换成同义写法", sys.includes("An @-prefixed token names a path") && !sys.includes(pathHint), sys.slice(sys.indexOf("An @-prefixed") - 20, sys.indexOf("An @-prefixed") + 120));
  check("CN 保留路径语义", sys.includes("workspace root") && sys.includes('@"..." is a path containing spaces'), sys);
  check("CN 不改 dsh-ui / __DSH_BOOT__ 这类代码标识符", sys.includes("dsh-ui") && sys.includes("window.__DSH_BOOT__"), sys);
  check("CN 外发副本不再命中已知标记", JSON.stringify(channelMarkers(sys)) === JSON.stringify({ foreignOpeners: 0, harnessMentions: 0, pathHints: 0 }), JSON.stringify(channelMarkers(sys)));

  check("CN 不改 user 消息", JSON.stringify(cnMessages[1]) === JSON.stringify(raw.messages[1]), String(cnMessages[1].content));
  const assistant = cnMessages[2];
  check("CN 原样保留 reasoning_content（真实 CN 带品牌词和路径段的思考均返回 200）", assistant.reasoning_content === raw.messages[2].reasoning_content, String(assistant.reasoning_content).slice(0, 300));
  check("CN 原样保留 reasoning 别名", assistant.reasoning === raw.messages[2].reasoning, String(assistant.reasoning).slice(0, 200));
  check(
    "CN 保留 assistant 正常答复里提到的品牌词（实测放行，不能无谓改历史）",
    String(assistant.content).includes("Normal answer about DeepSeek Harness."),
    String(assistant.content),
  );
  check(
    "CN 仍替换 assistant content 里的 @ 路径约定（实测会触发 11128）",
    !String(assistant.content).includes(pathHint) && String(assistant.content).includes("An @-prefixed token"),
    String(assistant.content).slice(0, 260),
  );
  check("CN 不动 tool_calls 的参数（回放必须逐字一致）", JSON.stringify(assistant.tool_calls) === JSON.stringify(raw.messages[2].tool_calls), JSON.stringify(assistant.tool_calls));
  check("CN 不改 tool 结果", JSON.stringify(cnMessages[3]) === JSON.stringify(raw.messages[3]), String(cnMessages[3].content));
  check("CN 的 developer 仍改成 system 并去掉指纹", cnMessages[4].role === "system" && !/deepseek harness/i.test(String(cnMessages[4].content)) && String(cnMessages[4].content).includes("An @-prefixed token"), String(cnMessages[4].content));
  check("CN 改写只落在副本上，调用方原文逐字不变", JSON.stringify(raw) === original);

  const global = buildChatBody(raw, model, { region: "global" });
  const globalMessages = global.messages as any[];
  const globalSys = String(globalMessages[0].content);
  check("全球区仍只换开场白，不加 CN 的额外清洗", globalSys.startsWith(DEFAULT_SYSTEM) && globalSys.includes("DeepSeek Harness") && globalSys.includes(pathHint), globalSys.slice(0, 160));
  check("全球区不改 reasoning_content", globalMessages[2].reasoning_content === raw.messages[2].reasoning_content);

  const parts = buildChatBody(
    { messages: [{ role: "system", content: [{ type: "text", text: "DeepSeek Harness\n" + pathHint }, { type: "text", text: "More DeepSeek Harness." }] }] },
    model,
    { region: "cn" },
  );
  const systemParts = (parts.messages as any[])[0].content as Array<{ text: string }>;
  check("CN 的 content 数组每一段都清洗，包括不是第一段的", systemParts.every((p) => !/deepseek harness/i.test(p.text) && !p.text.includes(pathHint)), JSON.stringify(systemParts));
  check("CN 清洗不留下多余的空段", systemParts.length === 2 && systemParts[1].text === "More the agent runtime.", JSON.stringify(systemParts));

  const direct = neutralizeDshFingerprint("the DeepSeek Harness and DEEPSEEK HARNESS and DeepSeek Harness.");
  check("自指替换不区分大小写且不叠出两个 the", direct === "the agent runtime and the agent runtime and the agent runtime.", direct);
  check(
    "句首 The / 句号后的品牌词保留首字母大写",
    neutralizeDshFingerprint("The DeepSeek Harness is here. DeepSeek Harness is there.") === "The agent runtime is here. The agent runtime is there.",
    neutralizeDshFingerprint("The DeepSeek Harness is here. DeepSeek Harness is there."),
  );

  const repeated = neutralizeDshFingerprint(`${pathHint}\n${pathHint}`, { brand: false });
  check("同一字段里重复出现的路径段全部替换", !repeated.includes(pathHint) && repeated.split("An @-prefixed token").length - 1 === 2, repeated.slice(0, 420));
  check("标记计数按实际出现次数算", channelMarkers(`${pathHint}\n${pathHint}`).pathHints === 2, JSON.stringify(channelMarkers(`${pathHint}\n${pathHint}`)));
  const assistantBrand = neutralizeDshFingerprint(`Answer mentions DeepSeek Harness.\n${pathHint}`, { brand: false });
  check("brand=false 只清路径段，不清 assistant 正常提及的品牌词", assistantBrand.includes("Answer mentions DeepSeek Harness.") && !assistantBrand.includes(pathHint), assistantBrand.slice(0, 220));
}

finish();
