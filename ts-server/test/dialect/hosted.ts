// test/dialect/hosted.ts — 托管工具（hosted tools）的声明与结果在三方言间的保真。
//
//   node --experimental-strip-types test/dialect/hosted.ts
//
// 离线：只调转换函数的入参出参，不起网关、不发网络。
//
// 托管工具的形状（客户端声明面）：
//   · Responses：web_search（搜索）、code_interpreter、mcp——与 function 并列的
//     工具类型，声明里说「这件活归上游托管执行」，客户端不该拿到 tool_call。
//   · Anthropic：server_tool_use 块（id 以 srvtoolu_ 开头）+ web_search_tool_result
//     / code_execution_tool_result 结果块；工具声明面是 {type:"web_search_20250305"}
//     这类 server tool 声明。
//   · OpenAI chat：没有托管工具的声明面（只有 function 工具）——托管声明过去
//     只能丢弃，且必须留诊断行说清丢了什么，不许静默吞。
//
// 结果帧形状：
//   · Responses 出站：web_search_call 项（action:{type:"search",query}）、
//     code_interpreter_call、mcp_call——结果不是 function_call。
//   · Anthropic 出站：server_tool_use 块（srvtoolu_ 前缀 id）接 web_search_tool_result。
//   · 错误码位：托管执行失败不是一次普通的 function 失败——Responses 侧表达在
//     项的 error 字段/mcp_call 的 error，Anthropic 侧表达在结果块的 error_code。
//
// ★ 待实现缺口（红条目，写在 section 标题带「★缺口」）：现行实现没有托管面——
// responsesToOpenAI 经 responsesToolToOpenAI 只认 type==="function"，托管声明
// 被静默丢弃且无诊断；responsesToOpenAIResponse 只认 message/reasoning/
// function_call 三种输出项，web_search_call 进不了 chat 响应；openAIToResponses
// 的 tool 映射、openaiToAnthropic 的 tools 映射同理不认托管声明；anthropic 的
// server_tool_use 结果块在 anthropicToOpenAIResponse / anthropicToOpenAI 里
// 被丢。这些条目按方案 §5.1 诊断纪律写期望断言、应当红，红的原因是「待实现缺口」，
// 不是写错期望。本文件其余条目（已有行为）应当绿。
//
// 诊断的观测口：转换层打日志走 lib/core/log.ts 的 log.warn。抓日志用
// test/shared/log-capture.ts 的 captureLog——抓的是「代码打算说什么」，
// 与传输层字节无关（分工见那个文件头）。

import "../shared/data-dir-setup.ts";
import { responsesToOpenAI, openAIToResponses } from "../../lib/dialect/responses-request.ts";
import { anthropicToOpenAI, openaiToAnthropic } from "../../lib/dialect/request.ts";
import { responsesToOpenAIResponse, openAIToResponsesResponse } from "../../lib/dialect/responses-response.ts";
import { anthropicToOpenAIResponse, openaiToAnthropicResponse } from "../../lib/dialect/response.ts";
import { convertRequest, convertResponse } from "../../lib/dialect/convert.ts";
import { check, finish, section } from "../shared/harness.ts";
import { captureLog } from "../shared/log-capture.ts";
import type { Json } from "../../lib/core/json.ts";

/** 收集一次转换期间 warn 级别的诊断行，跑完还原日志对象。 */
function diagnosticsDuring(fn: () => Json): { out: Json; warns: string } {
  const cap = captureLog({ methods: ["warn"] });
  try {
    const out = fn();
    return { out, warns: cap.lines.warn.join("\n") };
  } finally {
    cap.restore();
  }
}

const hostedTools: Json[] = [
  { type: "web_search" },
  { type: "code_interpreter" },
  { type: "mcp", server_label: "demo", server_url: "https://mcp.example.invalid/sse" },
];

section("Responses→Chat：托管声明降级丢弃 + function 保留（★缺口：诊断行）");

{
  const { out, warns } = diagnosticsDuring(() =>
    responsesToOpenAI({
      model: "m",
      input: "查一下",
      tools: [...hostedTools, { type: "function", name: "shell", parameters: { type: "object", properties: { cmd: { type: "string" } } } }],
    }),
  );
  const tools = (out.tools as Json[]) ?? [];
  check("chat 面不给托管声明留位置：web_search 不出现为 function 工具", !tools.some((t) => (t.function?.name as string) === "web_search"), JSON.stringify(tools));
  check("chat 面不给托管声明留位置：code_interpreter 不出现", !tools.some((t) => (t.function?.name as string) === "code_interpreter"), JSON.stringify(tools));
  check("chat 面不给托管声明留位置：mcp 不出现", !tools.some((t) => (t.function?.name as string) === "mcp"), JSON.stringify(tools));
  check("function 工具照样到 chat 面（托管丢弃不牵连普通工具）", tools.length === 1 && tools[0].function?.name === "shell", JSON.stringify(tools));
  check("★缺口：丢弃托管声明要留诊断行（点名 web_search）", /web_search/.test(warns), warns || "(无 warn 行)");
  check("★缺口：诊断行点名 code_interpreter", /code_interpreter/.test(warns), warns || "(无 warn 行)");
  check("★缺口：诊断行点名 mcp", /\bmcp\b/.test(warns), warns || "(无 warn 行)");
}

section("Responses→Chat：只有托管声明时 tools 字段不出现（不发空数组冒充）");

{
  const out = responsesToOpenAI({ model: "m", input: "查一下", tools: hostedTools });
  check("chat body 没有 tools 字段（不是空数组）", !("tools" in out), JSON.stringify(out));
}

section("Responses→Anthropic：托管声明映射为 server tool（★缺口）");

{
  const out = openaiToAnthropic(
    responsesToOpenAI({ model: "m", input: "查一下", tools: [{ type: "web_search" }] }),
    1024,
  );
  const tools = (out.tools as Json[]) ?? [];
  check("★缺口：Anthropic 面认得 web_search server tool 声明", tools.some((t) => String(t.type ?? "").includes("web_search")), JSON.stringify(tools));
}

section("Anthropic→Chat：server tool 声明不变成假 function 工具（★缺口：诊断）");

{
  const { out, warns } = diagnosticsDuring(() =>
    anthropicToOpenAI({
      model: "m",
      messages: [{ role: "user", content: "查一下" }],
      tools: [{ type: "web_search_20250305", name: "web_search" }],
    }),
  );
  const tools = (out.tools as Json[]) ?? [];
  check("★缺口：chat 面没有假装出来的 web_search function 工具（实现把 server tool 声明摊成了假 function）", !tools.some((t) => t.type === "function" && t.function?.name === "web_search"), JSON.stringify(tools));
  check("★缺口：丢弃 server tool 声明要留诊断行", /web_search/.test(warns), warns || "(无 warn 行)");
}

section("Chat→Responses：chat 里没有托管面，来路不伪造（注：chat 请求本无此声明）");

{
  const out = openAIToResponses({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "shell", parameters: { type: "object", properties: {} } } }],
  });
  const tools = (out.tools as Json[]) ?? [];
  check("chat function 工具回 Responses 仍是 function 扁平形", tools.length === 1 && tools[0].type === "function" && tools[0].name === "shell", JSON.stringify(tools));
  check("不凭空多出 web_search 托管声明", !tools.some((t) => t.type === "web_search"), JSON.stringify(tools));
}

section("Responses 结果帧→Chat：web_search_call 不静默吞（★缺口）");

{
  const { out, warns } = diagnosticsDuring(() =>
    responsesToOpenAIResponse(
      {
        id: "resp_ws",
        status: "completed",
        model: "m",
        created_at: 1700000000,
        output: [
          {
            type: "web_search_call",
            id: "ws_1",
            status: "completed",
            action: { type: "search", query: "agentfacade 是什么" },
          },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "查到了。" }] },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
      "m",
    ),
  );
  const choice = (out.choices as Json[])?.[0];
  const text = String(choice?.message?.content ?? "");
  check("正文照样到 chat 面（托管项在场不牵连正文）", text === "查到了。", JSON.stringify(out));
  check("★缺口：web_search_call 的查询在响应里有迹可循（tool_calls 或正文引用）", JSON.stringify(out).includes("agentfacade 是什么"), JSON.stringify(out));
  check("★缺口：托管结果进不了 chat 面时要留诊断行", /web_search/.test(warns), warns || "(无 warn 行)");
}

section("Responses 结果帧→Chat：code_interpreter_call / mcp_call 同样有迹可循（★缺口）");

{
  const out = responsesToOpenAIResponse(
    {
      id: "resp_ci",
      status: "completed",
      model: "m",
      created_at: 1700000000,
      output: [
        { type: "code_interpreter_call", id: "ci_1", status: "completed", code: "print(1+1)", outputs: [{ type: "logs", logs: "ANSWER42\n" }] },
        { type: "mcp_call", id: "mc_1", name: "read_file", server_label: "demo", arguments: "{\"path\":\"a.ts\"}", output: "file body", error: null },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "算完了。" }] },
      ],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
    "m",
  );
  const dump = JSON.stringify(out);
  check("★缺口：code_interpreter 的执行输出在 chat 响应里有迹可循", dump.includes("print(1+1)") || dump.includes("ANSWER42"), dump);
  check("★缺口：mcp_call 的结果在 chat 响应里有迹可循", dump.includes("read_file") || dump.includes("file body"), dump);
}

section("Responses 结果帧：托管项错误码位（★缺口）");

{
  const out = responsesToOpenAIResponse(
    {
      id: "resp_err",
      status: "completed",
      model: "m",
      created_at: 1700000000,
      output: [
        { type: "mcp_call", id: "mc_err", name: "boom_tool", server_label: "demo", arguments: "{}", error: { code: -32000, message: "tool exploded" } },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "失败了。" }] },
      ],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
    "m",
  );
  const dump = JSON.stringify(out);
  check("★缺口：托管错误信息不丢（message 在响应里）", dump.includes("tool exploded"), dump);
  check("★缺口：托管错误码位不丢（-32000 在响应里）", dump.includes("-32000"), dump);
}

section("Anthropic 结果帧→Chat：server_tool_use 不变 function_call（★缺口）");

{
  const out = anthropicToOpenAIResponse(
    {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "m",
      content: [
        {
          type: "server_tool_use",
          id: "srvtoolu_01ABC",
          name: "web_search",
          input: { query: "agentfacade 是什么" },
        },
        {
          type: "web_search_tool_result",
          tool_use_id: "srvtoolu_01ABC",
          content: [{ type: "web_search_result", title: "AgentFacade", url: "https://example.invalid/", encrypted_content: "x" }],
        },
        { type: "text", text: "查到了。" },
      ],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 5 },
    },
    "m",
  );
  const dump = JSON.stringify(out);
  check("srvtoolu_ 前缀的托管调用不变成功能 tool_call（chat 面没有 web_search 函数调用）", !(out.choices as Json[])?.[0]?.message?.tool_calls?.some((c: Json) => c.function?.name === "web_search"), dump);
  check("正文照样到 chat 面", String((out.choices as Json[])?.[0]?.message?.content ?? "") === "查到了。", dump);
  check("★缺口：搜索结果在 chat 响应里有迹可循（标题或链接）", dump.includes("AgentFacade") || dump.includes("example.invalid"), dump);
}

section("Responses→Anthropic 响应：托管结果落 server_tool_use + srvtoolu_ 前缀（★缺口）");

{
  // 经枢轴：responses 响应 → chat 响应 → anthropic 响应（convertResponse 的组合）。
  const out = convertResponse(
    {
      id: "resp_ws2",
      status: "completed",
      model: "m",
      created_at: 1700000000,
      output: [
        { type: "web_search_call", id: "ws_9", status: "completed", action: { type: "search", query: "今日新闻" } },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "新闻如下。" }] },
      ],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
    "responses",
    "anthropic",
    "m",
  );
  const content = (out.content as Json[]) ?? [];
  const serverUse = content.find((b) => b.type === "server_tool_use");
  check("★缺口：Anthropic 面有 server_tool_use 块", serverUse !== undefined, JSON.stringify(content));
  check("★缺口：server_tool_use 的 id 带 srvtoolu_ 前缀", typeof serverUse?.id === "string" && (serverUse.id as string).startsWith("srvtoolu_"), JSON.stringify(serverUse));
  check("★缺口：server_tool_use 的 name 是 web_search", serverUse?.name === "web_search", JSON.stringify(serverUse));
  check("★缺口：对应的 web_search_tool_result 结果块在场且 tool_use_id 对上", content.some((b) => b.type === "web_search_tool_result" && b.tool_use_id === serverUse?.id), JSON.stringify(content));
}

section("Anthropic 错误码位：结果块 error_code 不丢（★缺口）");

{
  const out = anthropicToOpenAIResponse(
    {
      id: "msg_err",
      type: "message",
      role: "assistant",
      model: "m",
      content: [
        { type: "server_tool_use", id: "srvtoolu_02DEF", name: "web_search", input: { query: "x" } },
        { type: "web_search_tool_result", tool_use_id: "srvtoolu_02DEF", content: null, error_code: "unavailable" },
        { type: "text", text: "没查到。" },
      ],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 5 },
    },
    "m",
  );
  const dump = JSON.stringify(out);
  check("★缺口：Anthropic 托管结果的 error_code 在 chat 响应里有迹可循", dump.includes("unavailable"), dump);
}

section("function_call 之外的 hosted 项在 responsesToOpenAI 输入里的处置（★缺口：显式丢弃+诊断，不静默）");

{
  const { out, warns } = diagnosticsDuring(() =>
    responsesToOpenAI({
      model: "m",
      input: [
        { type: "message", role: "user", content: "接着查" },
        { type: "web_search_call", id: "ws_hist", status: "completed", action: { type: "search", query: "上一轮的查询" } },
        { type: "function_call", call_id: "call_9", name: "shell", arguments: "{\"cmd\":\"ls\"}" },
        { type: "function_call_output", call_id: "call_9", output: "a.txt" },
        { type: "message", role: "user", content: "继续" },
      ],
    }),
  );
  const messages = out.messages as Json[];
  const dump = JSON.stringify(messages);
  check("function_call 对照样合成 assistant.tool_calls（托管项在场不打乱顺序）", messages.some((m) => m.role === "assistant" && m.tool_calls?.[0]?.function?.name === "shell"), dump);
  check("function_call_output 照样到 tool 消息", messages.some((m) => m.role === "tool" && m.tool_call_id === "call_9" && m.content === "a.txt"), dump);
  check("历史顺序不乱：user 开头、结尾的 user 在最后", messages[0].role === "user" && messages[messages.length - 1].content === "继续", dump);
  check("★缺口：历史里的 web_search_call 不静默消失（诊断行点名）", /web_search/.test(warns), warns || "(无 warn 行)");
  check("★缺口：历史里的 web_search_call 不被伪造成 function_call", !messages.some((m) => (m.tool_calls as Json[] | undefined)?.some((c) => c.function?.name === "web_search")), dump);
}

section("convertRequest 枢轴：responses→anthropic 的托管声明（★缺口）");

{
  const out = convertRequest(
    { model: "m", input: "查一下", tools: [{ type: "web_search" }, { type: "function", name: "shell", parameters: { type: "object", properties: {} } }] },
    "responses",
    "anthropic",
    { defaultMaxTokens: 1024 },
  );
  const tools = (out.tools as Json[]) ?? [];
  check("普通 function 工具在 Anthropic 面照常在场", tools.some((t) => t.name === "shell"), JSON.stringify(tools));
  check("★缺口：web_search 在 Anthropic 面以 server tool 声明在场（不是假 function）", tools.some((t) => String(t.type ?? "").includes("web_search")), JSON.stringify(tools));
}

section("Chat→Anthropic 响应：普通 tool_call 不被误标为托管（已有行为回归）");

{
  const out = openaiToAnthropicResponse(
    {
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_77", type: "function", function: { name: "shell", arguments: "{\"cmd\":\"ls\"}" } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
    "m",
  );
  const content = (out.content as Json[]) ?? [];
  check("chat tool_call 落 Anthropic tool_use 块（不是 server_tool_use）", content.some((b) => b.type === "tool_use" && b.name === "shell"), JSON.stringify(content));
  check("没有冒出 server_tool_use 块", !content.some((b) => b.type === "server_tool_use"), JSON.stringify(content));
  check("tool_use 的 id 沿用 chat 侧的 call id", content.find((b) => b.type === "tool_use")?.id === "call_77", JSON.stringify(content));
}

section("Chat→Responses 响应：function_call 照常，托管项不凭空出现（已有行为回归）");

{
  const out = openAIToResponsesResponse(
    {
      choices: [
        {
          message: {
            role: "assistant",
            content: "好。",
            tool_calls: [{ id: "call_88", type: "function", function: { name: "shell", arguments: "{\"cmd\":\"pwd\"}" } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
    "m",
  );
  const output = (out.output as Json[]) ?? [];
  check("chat tool_calls 落 Responses function_call 项", output.some((i) => i.type === "function_call" && i.name === "shell" && i.call_id === "call_88"), JSON.stringify(output));
  check("没有凭空冒出 web_search_call 托管项", !output.some((i) => i.type === "web_search_call"), JSON.stringify(output));
}

finish();
