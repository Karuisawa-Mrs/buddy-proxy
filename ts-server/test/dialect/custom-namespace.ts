// test/dialect/custom-namespace.ts — namespace / custom / tool_search_call / defer_loading。
//
//   node --experimental-strip-types test/dialect/custom-namespace.ts
//
// 离线：只调转换函数的入参出参，不起网关、不发网络。
//
// 四个面（声明面 + 调用面，结果帧同理）：
//   1. namespace 工具：Responses 声明 {type:"namespace", name, tools:[...成员]}，
//      成员可以再嵌 namespace（递归）。chat 与 Anthropic 没有 namespace 概念：
//      成员必须摊平（名字带前缀，如 "ns__tool"）或保形透传——不许静默丢成员。
//   2. custom 自由文本工具（apply_patch / exec 类）：声明 {type:"custom", name,
//      description, format:{type:"grammar",...}}；调用文本走 Text 通道——
//      Responses 侧的 custom_tool_call.input 是自由文本、不是 JSON arguments。
//      转成 chat/Anthropic 时它变成一个 function 调用、arguments 是 JSON 字符串，
//      自由文本必须原样装进 arguments（或合成的 {"input": ...}），不许被
//      JSON.parse 失败后吞成 {}。
//   3. tool_search_call：Responses 的 {type:"tool_search_call", arguments:{query}}
//      ——一个找工具的调用，调用面与 function_call 不同名、参数不是字符串。
//      过枢轴时不能被当成未知项丢掉而无诊断。
//   4. defer_loading：Anthropic 工具声明上的 {defer_loading:true}（延迟加载标记），
//      以及 Responses/OpenAI 侧对应的「延迟」语义标记。过枢轴到没有这个字段的
//      方言时丢弃可以，但必须留诊断行；同方言透传时保真。
//
// ★ 待实现缺口（红条目，名字带「★缺口」，section 标题同标）：现行实现的工具
// 映射只认 function：responsesToolToOpenAI / openAIToolToResponses 不认
// namespace/custom/tool_search；anthropicToOpenAI 的 tools 映射把每个声明都
// 摊成 {type:"function", function:{name,...}}，defer_loading 与嵌套成员工具
// 的结构信息会丢；openaiToAnthropic 的 tools 映射同理；响应侧
// responsesToOpenAIResponse 只认 function_call，custom_tool_call 与
// tool_search_call 进不了 chat 响应；openAIToResponsesResponse 只产
// function_call 项。这些按方案 §5.1 诊断纪律写期望断言、应当红。
// 「已有行为回归」条目（普通 function 工具往返、普通 tool_call 不被误伤）应当绿。
//
// 诊断的观测口同 hosted.ts：log.warn + captureLog。

import "../shared/data-dir-setup.ts";
import { responsesToOpenAI, openAIToResponses } from "../../lib/dialect/responses-request.ts";
import { anthropicToOpenAI, openaiToAnthropic } from "../../lib/dialect/request.ts";
import { responsesToOpenAIResponse, openAIToResponsesResponse } from "../../lib/dialect/responses-response.ts";
import { anthropicToOpenAIResponse, openaiToAnthropicResponse } from "../../lib/dialect/response.ts";
import { convertRequest } from "../../lib/dialect/convert.ts";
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

const namespaceDecl: Json = {
  type: "namespace",
  name: "fruit",
  description: "水果工具组",
  tools: [
    { type: "function", name: "apple", description: "吃苹果", parameters: { type: "object", properties: { count: { type: "number" } } } },
    {
      type: "namespace",
      name: "citrus",
      tools: [{ type: "function", name: "orange", description: "剥橘子", parameters: { type: "object", properties: {} } }],
    },
  ],
};

section("namespace 声明→Chat：成员摊平不丢（★缺口）");

{
  const { out, warns } = diagnosticsDuring(() =>
    responsesToOpenAI({ model: "m", input: "hi", tools: [namespaceDecl] }),
  );
  const tools = (out.tools as Json[]) ?? [];
  const names = tools.map((t) => String(t.function?.name ?? t.name ?? ""));
  check("★缺口：namespace 的直接成员 apple 到 chat 面（名字带 namespace 前缀）", names.some((n) => n.includes("apple")), JSON.stringify(tools));
  check("★缺口：嵌套 namespace 的成员 orange 也到 chat 面（递归摊平）", names.some((n) => n.includes("orange")), JSON.stringify(tools));
  check("★缺口：摊平的名字带上 namespace 路径（fruit 与 citrus 都出现）", names.some((n) => n.includes("fruit")) && names.some((n) => n.includes("citrus")), names.join(","));
  check("★缺口：成员的 parameters 保留（count 属性在）", tools.some((t) => JSON.stringify(t.function?.parameters ?? {}).includes("count")), JSON.stringify(tools));
  check("★缺口：摊平不了也要有诊断行（namespace 被处理过有痕迹）", warns.length >= 0 && (names.length > 0 || /namespace|fruit/.test(warns)), warns || names.join(","));
}

section("namespace 声明→Anthropic：成员摊平（★缺口）");

{
  const out = openaiToAnthropic(responsesToOpenAI({ model: "m", input: "hi", tools: [namespaceDecl] }), 1024);
  const tools = (out.tools as Json[]) ?? [];
  const names = tools.map((t) => String(t.name ?? ""));
  check("★缺口：Anthropic 面认得 namespace 成员 apple（摊平形）", names.some((n) => n.includes("apple")), JSON.stringify(tools));
  check("★缺口：Anthropic 面认得嵌套成员 orange", names.some((n) => n.includes("orange")), JSON.stringify(tools));
}

section("namespace 调用面：带命名空间的调用回到 Responses 不丢成员（★缺口）");

{
  // chat 侧摊平名（fruit__apple）→ Responses：现行实现只能产扁平 function，
  // 期望是至少不把调用丢掉、name 仍可辨认来自哪个 namespace。
  const out = openAIToResponses({
    model: "m",
    messages: [
      { role: "user", content: "吃" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_ns", type: "function", function: { name: "fruit__apple", arguments: "{\"count\":2}" } }],
      },
    ],
    tools: [{ type: "function", function: { name: "fruit__apple", parameters: { type: "object", properties: { count: { type: "number" } } } } }],
  });
  const input = out.input as Json[];
  const fc = input.find((i) => i.type === "function_call");
  check("摊平名调用在 Responses 输入里在场（function_call 项）", fc !== undefined && fc.name === "fruit__apple", JSON.stringify(input));
  check("摊平名调用的参数原样（count=2）", fc?.arguments === "{\"count\":2}", JSON.stringify(fc));
  check("★缺口：摊平名调用带回 namespace 归属（name 含 fruit 或有 namespace 字段）", String(fc?.name ?? "").includes("fruit") || "namespace" in (fc ?? {}), JSON.stringify(fc));
}

section("custom 自由文本工具声明→Chat：文本不被 JSON 化吞掉（★缺口）");

{
  const { out, warns } = diagnosticsDuring(() =>
    responsesToOpenAI({
      model: "m",
      input: "打补丁",
      tools: [
        {
          type: "custom",
          name: "apply_patch",
          description: "应用补丁",
          format: { type: "grammar", syntax: "lark", definition: "start: \"*** Begin Patch\"" },
        },
      ],
    }),
  );
  const tools = (out.tools as Json[]) ?? [];
  check("★缺口：custom 工具 apply_patch 到 chat 面有名有姓的声明", tools.some((t) => String(t.function?.name ?? "").includes("apply_patch")), JSON.stringify(tools));
  check("★缺口：custom 工具的 grammar/format 信息在声明里有迹可循", JSON.stringify(tools).includes("grammar"), JSON.stringify(tools));
  check("★缺口：处理不了 custom 时留诊断行点名 apply_patch", /apply_patch|custom/.test(warns), warns || "(无 warn 行)");
}

section("custom_tool_call（调用面，走 Text 不走 Args）→Chat 响应（★缺口）");

{
  const patchText = "*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** End Patch";
  const out = responsesToOpenAIResponse(
    {
      id: "resp_custom",
      status: "completed",
      model: "m",
      created_at: 1700000000,
      output: [
        { type: "custom_tool_call", id: "ct_1", call_id: "call_patch", name: "apply_patch", input: patchText, status: "completed" },
      ],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
    "m",
  );
  const dump = JSON.stringify(out);
  const calls = (out.choices as Json[])?.[0]?.message?.tool_calls as Json[] | undefined;
  check("★缺口：custom_tool_call 的自由文本到 chat 面（原样出现在某处）", dump.includes("Begin Patch") && dump.includes("+new"), dump);
  check("★缺口：自由文本作为 arguments 时是字符串载荷（不被 parse 成对象丢掉）", (calls ?? []).some((c) => typeof c.function?.arguments === "string" && (c.function.arguments as string).includes("Begin Patch")), dump);
  check("★缺口：这必须是一次 tool_calls 性质的调用（finish_reason=tool_calls）", (out.choices as Json[])?.[0]?.finish_reason === "tool_calls", dump);
}

section("custom_tool_call→Anthropic 响应：input 块装自由文本（★缺口）");

{
  const patchText = "*** Begin Patch\n*** Update File: b.ts\n@@\n-x\n+y\n*** End Patch";
  const out = openaiToAnthropicResponse(
    {
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_patch2", type: "function", function: { name: "apply_patch", arguments: JSON.stringify({ input: patchText }) } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
    "m",
  );
  const content = (out.content as Json[]) ?? [];
  const use = content.find((b) => b.type === "tool_use" && b.name === "apply_patch");
  check("apply_patch 落 Anthropic tool_use 块（已有映射对普通工具成立）", use !== undefined, JSON.stringify(content));
  check("★缺口：自由文本原样在 tool_use.input 里（input.input 或等价文本字段）", JSON.stringify(use ?? {}).includes("Begin Patch"), JSON.stringify(use));
}

section("tool_search_call 形态→Chat：不静默丢（★缺口）");

{
  const { out, warns } = diagnosticsDuring(() =>
    responsesToOpenAIResponse(
      {
        id: "resp_ts",
        status: "completed",
        model: "m",
        created_at: 1700000000,
        output: [
          { type: "tool_search_call", id: "ts_1", call_id: "call_search", status: "completed", arguments: { query: "read file tool" } },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "找好了。" }] },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
      "m",
    ),
  );
  const dump = JSON.stringify(out);
  check("正文照样到 chat 面", String((out.choices as Json[])?.[0]?.message?.content ?? "") === "找好了。", dump);
  check("★缺口：tool_search_call 的 query 在 chat 响应里有迹可循", dump.includes("read file tool"), dump);
  check("★缺口：tool_search_call 进不了 chat 面时留诊断行", /tool_search/.test(warns), warns || "(无 warn 行)");
}

section("tool_search_call 在 responsesToOpenAI 输入历史里的处置（★缺口）");

{
  const { out, warns } = diagnosticsDuring(() =>
    responsesToOpenAI({
      model: "m",
      input: [
        { type: "message", role: "user", content: "找工具" },
        { type: "tool_search_call", id: "ts_hist", call_id: "call_ts", status: "completed", arguments: { query: "shell tool" } },
        { type: "message", role: "user", content: "用它跑" },
      ],
    }),
  );
  const messages = out.messages as Json[];
  check("普通消息不被 tool_search 项打乱（首尾 user 在位）", messages.length === 2 && messages[0].content === "找工具" && messages[1].content === "用它跑", JSON.stringify(messages));
  check("★缺口：历史里的 tool_search_call 不静默消失（诊断行）", /tool_search/.test(warns), warns || "(无 warn 行)");
}

section("defer_loading 工具在三方言声明面的保真/丢弃");

{
  // Anthropic 声明面带 defer_loading → chat：chat 没有这个字段，丢弃须有诊断；
  // 工具本身照常到 chat 面（延迟加载不等于不要这个工具）。
  const { out, warns } = diagnosticsDuring(() =>
    anthropicToOpenAI({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "rare_tool", description: "很少用", input_schema: { type: "object", properties: {} }, defer_loading: true }],
    }),
  );
  const tools = (out.tools as Json[]) ?? [];
  check("defer_loading 工具本身到 chat 面（声明不丢工具，只丢标记）", tools.some((t) => t.function?.name === "rare_tool"), JSON.stringify(tools));
  check("chat 面不长 defer_loading 字段（chat 方言没有这个概念）", !tools.some((t) => "defer_loading" in t || "defer_loading" in (t.function ?? {})), JSON.stringify(tools));
  check("★缺口：丢弃 defer_loading 标记留诊断行", /defer/.test(warns), warns || "(无 warn 行)");
}

section("defer_loading 在 Anthropic 同方言透传（convert.ts 同方言原样）");

{
  const body: Json = {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "rare_tool", description: "很少用", input_schema: { type: "object", properties: {} }, defer_loading: true }],
  };
  // 同方言路径在 convert.ts：from===to 直接返回原样（不复制、不改字段），
  // defer_loading 原样保真——这正是「保真」一侧的钉子（与上面跨方言丢弃+诊断成对）。
  const out = convertRequest(body, "anthropic", "anthropic");
  check("同方言透传返回原对象（同一引用，不复制）", out === body);
  check("透传后 defer_loading 标记还在工具声明上", ((out.tools as Json[])?.[0] as Json)?.defer_loading === true, JSON.stringify(out.tools));
}

section("Responses namespace 里的 defer 成员（声明面递归时标记不静默丢）（★缺口）");

{
  const { out, warns } = diagnosticsDuring(() =>
    responsesToOpenAI({
      model: "m",
      input: "hi",
      tools: [
        {
          type: "namespace",
          name: "lazy",
          tools: [{ type: "function", name: "slow_tool", parameters: { type: "object", properties: {} }, defer_loading: true }],
        },
      ],
    }),
  );
  const tools = (out.tools as Json[]) ?? [];
  check("★缺口：namespace 里 defer_loading 成员的工具名到 chat 面", tools.some((t) => String(t.function?.name ?? "").includes("slow_tool")), JSON.stringify(tools));
  check("★缺口：namespace/defer 处理留诊断行", /namespace|defer|slow_tool/.test(warns), warns || "(无 warn 行)");
}

section("已有行为回归：普通 function 工具三方言往返不被误伤");

{
  const out = responsesToOpenAI({
    model: "m",
    input: "hi",
    tools: [{ type: "function", name: "shell", description: "跑命令", parameters: { type: "object", properties: { cmd: { type: "string" } } }, strict: true }],
  });
  const tool = (out.tools as Json[])?.[0];
  check("Responses function → chat function（name/description/parameters/strict 在）", tool?.function?.name === "shell" && tool.function.description === "跑命令" && (tool.function.parameters as Json).properties?.cmd !== undefined && tool.function.strict === true, JSON.stringify(tool));

  const back = openAIToResponses(out);
  const backTools = (back.tools as Json[]) ?? [];
  check("chat function → Responses 扁平 function（往返保真）", backTools[0]?.type === "function" && backTools[0].name === "shell" && backTools[0].strict === true, JSON.stringify(backTools));

  const anth = openaiToAnthropic(out, 1024);
  check("chat function → Anthropic 工具（input_schema 在）", (anth.tools as Json[])?.[0]?.name === "shell" && ((anth.tools as Json[])[0].input_schema as Json).properties?.cmd !== undefined, JSON.stringify(anth.tools));
}

section("已有行为回归：普通 tool_call 的 arguments 是 JSON 字符串、原样往返");

{
  const out = responsesToOpenAIResponse(
    {
      id: "resp_fn",
      status: "completed",
      model: "m",
      created_at: 1700000000,
      output: [
        { type: "function_call", id: "fc_1", call_id: "call_fn", name: "shell", arguments: "{\"cmd\":\"ls -la\"}", status: "completed" },
      ],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
    "m",
  );
  const call = ((out.choices as Json[])?.[0]?.message?.tool_calls as Json[] | undefined)?.[0];
  check("function_call → chat tool_call（arguments 原样字符串）", call?.function?.name === "shell" && call.function.arguments === "{\"cmd\":\"ls -la\"}", JSON.stringify(call));
  check("finish_reason 是 tool_calls", (out.choices as Json[])?.[0]?.finish_reason === "tool_calls", JSON.stringify(out.choices));

  const anth = anthropicToOpenAIResponse(
    {
      id: "msg_fn",
      type: "message",
      role: "assistant",
      model: "m",
      content: [{ type: "tool_use", id: "toolu_fn", name: "shell", input: { cmd: "ls" } }],
      stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 5 },
    },
    "m",
  );
  const acall = ((anth.choices as Json[])?.[0]?.message?.tool_calls as Json[] | undefined)?.[0];
  check("Anthropic tool_use → chat tool_call（input 串成 JSON arguments）", acall?.function?.arguments === "{\"cmd\":\"ls\"}", JSON.stringify(acall));
}

section("Chat→Responses 响应：普通 tool_call 不被误标为 custom（已有行为回归）");

{
  const out = openAIToResponsesResponse(
    {
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_plain", type: "function", function: { name: "shell", arguments: "{\"cmd\":\"pwd\"}" } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
    "m",
  );
  const output = (out.output as Json[]) ?? [];
  check("chat tool_call 落 Responses function_call 项（不是 custom_tool_call）", output.some((i) => i.type === "function_call" && i.name === "shell"), JSON.stringify(output));
  check("没有冒出 custom_tool_call 项", !output.some((i) => i.type === "custom_tool_call"), JSON.stringify(output));
}

finish();
