// test/dialect/responses-request.ts — Responses 请求 ↔ OpenAI chat 请求。
//
//   node --experimental-strip-types test/dialect/responses-request.ts

import "../shared/data-dir-setup.ts";
import { responsesToOpenAI, openAIToResponses } from "../../lib/dialect/responses-request.ts";
import { check, finish, section } from "../shared/harness.ts";
import type { Json } from "../../lib/core/json.ts";

section("纯字符串 input");

{
  const out = responsesToOpenAI({ model: "m", input: "你好" });
  check("model 带过去", out.model === "m");
  const messages = out.messages as Json[];
  check("一条 user 消息", messages.length === 1 && messages[0].role === "user" && messages[0].content === "你好", JSON.stringify(messages));
}

section("instructions 在最前，input 里的 system/developer 排在其后");

{
  const out = responsesToOpenAI({
    model: "m",
    instructions: "系统提示",
    input: [
      { type: "message", role: "developer", content: "开发者话" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "问题" }] },
    ],
  });
  const messages = out.messages as Json[];
  check("instructions 是第一条 system", messages[0].role === "system" && messages[0].content === "系统提示", JSON.stringify(messages));
  check("developer 成第二条 system", messages[1].role === "system" && messages[1].content === "开发者话", JSON.stringify(messages));
  check("user 文本展开", messages[2].role === "user" && messages[2].content === "问题", JSON.stringify(messages));
}

section("content 数组：文本与图片");

{
  const out = responsesToOpenAI({
    model: "m",
    input: [
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "看图" },
          { type: "input_image", image_url: "https://example.invalid/x.png" },
        ],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "好的" }],
      },
    ],
  });
  const messages = out.messages as Json[];
  const first = messages[0].content as Json[];
  check("input_text → text part", first[0].type === "text" && first[0].text === "看图", JSON.stringify(first));
  check("input_image → image_url part", first[1].type === "image_url" && first[1].image_url?.url === "https://example.invalid/x.png", JSON.stringify(first));
  check("assistant output_text → 文本", messages[1].role === "assistant" && messages[1].content === "好的", JSON.stringify(messages));
}

section("function_call / function_call_output 往返");

{
  const out = responsesToOpenAI({
    model: "m",
    input: [
      { type: "message", role: "user", content: "跑一下" },
      { type: "function_call", call_id: "call_1", name: "shell", arguments: "{\"cmd\":\"ls\"}" },
      { type: "function_call_output", call_id: "call_1", output: "file.txt" },
    ],
  });
  const messages = out.messages as Json[];
  const assistant = messages.find((m) => m.role === "assistant");
  check("function_call → assistant.tool_calls（id=call_id）", assistant?.tool_calls?.[0]?.id === "call_1" && assistant.tool_calls[0].type === "function" && assistant.tool_calls[0].function.name === "shell" && assistant.tool_calls[0].function.arguments === "{\"cmd\":\"ls\"}", JSON.stringify(messages));
  const tool = messages.find((m) => m.role === "tool");
  check("function_call_output → tool 消息", tool?.tool_call_id === "call_1" && tool.content === "file.txt", JSON.stringify(messages));

  // 反向：chat 历史 → Responses input。
  const back = openAIToResponses({
    model: "m",
    messages: [
      { role: "user", content: "跑一下" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "shell", arguments: "{\"cmd\":\"ls\"}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "file.txt" },
    ],
  });
  const input = back.input as Json[];
  const fc = input.find((i) => i.type === "function_call");
  const fco = input.find((i) => i.type === "function_call_output");
  check("chat tool_calls → function_call 项", fc?.call_id === "call_1" && fc.name === "shell" && fc.arguments === "{\"cmd\":\"ls\"}", JSON.stringify(input));
  check("chat tool 消息 → function_call_output 项", fco?.call_id === "call_1" && fco.output === "file.txt", JSON.stringify(input));
}

section("工具定义摊平/还原");

{
  const out = responsesToOpenAI({
    model: "m",
    input: "hi",
    tools: [{ type: "function", name: "shell", description: "跑命令", parameters: { type: "object", properties: { cmd: { type: "string" } } }, strict: false }],
  });
  const tool = (out.tools as Json[])[0];
  check("Responses 扁平工具 → chat 嵌套工具", tool.type === "function" && tool.function?.name === "shell" && tool.function?.description === "跑命令" && (tool.function.parameters as Json).properties?.cmd !== undefined, JSON.stringify(tool));

  const back = openAIToResponses({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "shell", description: "跑命令", parameters: { type: "object", properties: { cmd: { type: "string" } } } } }],
  });
  const backTool = (back.tools as Json[])[0];
  check("chat 工具 → Responses 扁平工具", backTool.type === "function" && backTool.name === "shell" && backTool.parameters?.properties?.cmd !== undefined, JSON.stringify(backTool));
}

section("tool_choice、parallel_tool_calls、max_output_tokens、temperature/top_p");

{
  const out = responsesToOpenAI({
    model: "m",
    input: "hi",
    max_output_tokens: 1024,
    temperature: 0.7,
    top_p: 1,
    tool_choice: { type: "function", name: "shell" },
    parallel_tool_calls: false,
    stream: true,
  });
  check("max_output_tokens → max_tokens", out.max_tokens === 1024, JSON.stringify(out));
  check("temperature/top_p 带过去", out.temperature === 0.7 && out.top_p === 1);
  check("tool_choice 对象 → chat 函数形", JSON.stringify(out.tool_choice) === JSON.stringify({ type: "function", function: { name: "shell" } }), JSON.stringify(out.tool_choice));
  check("parallel_tool_calls 带过去", out.parallel_tool_calls === false);
  check("stream 带过去", out.stream === true);

  const back = openAIToResponses({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 512,
    tool_choice: { type: "function", function: { name: "shell" } },
  });
  check("max_tokens → max_output_tokens", back.max_output_tokens === 512, JSON.stringify(back));
  check("chat tool_choice → Responses 对象形", JSON.stringify(back.tool_choice) === JSON.stringify({ type: "function", name: "shell" }), JSON.stringify(back.tool_choice));
  check("字符串 tool_choice 原样", openAIToResponses({ model: "m", messages: [], tool_choice: "required" }).tool_choice === "required");
}

section("reasoning.effort ↔ reasoning_effort（沿用 keepSupportedEffort 判据）");

{
  const out = responsesToOpenAI({ model: "m", input: "hi", reasoning: { effort: "medium", summary: "auto" } });
  check("reasoning.effort → reasoning_effort", out.reasoning_effort === "medium", JSON.stringify(out));
  const off = responsesToOpenAI({ model: "m", input: "hi", reasoning: { effort: "none" } });
  check("effort=none → reasoning_effort=none（off 意图）", off.reasoning_effort === "none", JSON.stringify(off));
  const back = openAIToResponses({ model: "m", messages: [{ role: "user", content: "hi" }], reasoning_effort: "high" });
  check("reasoning_effort → reasoning.effort", (back.reasoning as Json).effort === "high", JSON.stringify(back));
}

section("text.format（json_schema）↔ response_format 双向");

{
  const schema = { type: "object", properties: { city: { type: "string" } }, required: ["city"] };
  const out = responsesToOpenAI({
    model: "m",
    input: "hi",
    text: { format: { type: "json_schema", name: "weather", schema, strict: true } },
  });
  const rf = out.response_format as Json;
  check("responses json_schema → chat response_format", rf.type === "json_schema" && rf.json_schema?.name === "weather" && rf.json_schema?.strict === true && JSON.stringify(rf.json_schema?.schema) === JSON.stringify(schema), JSON.stringify(rf));

  const back = openAIToResponses({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    response_format: { type: "json_schema", json_schema: { name: "weather", schema, strict: true } },
  });
  const tf = back.text as Json;
  check("chat response_format → responses text.format", tf.format?.type === "json_schema" && tf.format?.name === "weather" && JSON.stringify(tf.format?.schema) === JSON.stringify(schema), JSON.stringify(tf));
}

section("系统消息合并：openAIToResponses 的 system/developer → instructions");

{
  const back = openAIToResponses({
    model: "m",
    messages: [
      { role: "system", content: "系统一" },
      { role: "developer", content: "开发者" },
      { role: "user", content: "你好" },
    ],
  });
  check("两条系统话拼成 instructions", back.instructions === "系统一\n\n开发者", JSON.stringify(back));
  const input = back.input as Json[];
  check("user 留在 input", input.length === 1 && input[0].type === "message" && input[0].role === "user", JSON.stringify(input));
}

section("convert.ts 调度口");

{
  const { convertRequest } = await import("../../lib/dialect/convert.ts").catch(() => ({ convertRequest: undefined as never }));
  check("convertRequest 存在", typeof convertRequest === "function");
}

finish();
