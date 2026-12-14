// test/dialect/responses-response.ts — 非流响应：chat completion ↔ Response 对象。
//
//   node --experimental-strip-types test/dialect/responses-response.ts

import "../shared/data-dir-setup.ts";
import { openAIToResponsesResponse, responsesToOpenAIResponse } from "../../lib/dialect/responses-response.ts";
import { check, finish, section } from "../shared/harness.ts";
import type { Json } from "../../lib/core/json.ts";

const USAGE = {
  prompt_tokens: 10,
  completion_tokens: 32,
  total_tokens: 42,
  prompt_tokens_details: { cached_tokens: 3 },
  completion_tokens_details: { reasoning_tokens: 14 },
};

function chatCompletion(overrides: Json = {}): Json {
  return {
    id: "chatcmpl-x",
    object: "chat.completion",
    created: 1797159718,
    model: "m",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: "你好，世界",
          reasoning_content: "想一下",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "shell", arguments: "{\"cmd\":\"ls\"}" } }],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: USAGE,
    ...overrides,
  } as Json;
}

section("chat → Response：output[] 三种 item");

{
  const out = openAIToResponsesResponse(chatCompletion(), "m");
  check("object=response", out.object === "response");
  check("status completed（tool_calls）", out.status === "completed", JSON.stringify(out.status));
  check("model 带过去", out.model === "m");
  check("id 以 resp_ 开头", typeof out.id === "string" && (out.id as string).startsWith("resp_"), JSON.stringify(out.id));
  const output = out.output as Json[];
  const kinds = output.map((o) => o.type);
  check("output 有 reasoning/message/function_call", kinds.includes("reasoning") && kinds.includes("message") && kinds.includes("function_call"), kinds.join(","));
  const reasoning = output.find((o) => o.type === "reasoning");
  check("reasoning summary_text", reasoning?.summary?.[0]?.type === "summary_text" && reasoning.summary[0].text === "想一下", JSON.stringify(reasoning));
  const message = output.find((o) => o.type === "message");
  check("message content output_text", message?.content?.[0]?.type === "output_text" && message.content[0].text === "你好，世界", JSON.stringify(message));
  const fc = output.find((o) => o.type === "function_call");
  check("function_call 的 call_id/name/arguments", fc?.call_id === "call_1" && fc.name === "shell" && fc.arguments === "{\"cmd\":\"ls\"}", JSON.stringify(fc));
}

section("usage 四个数与详情");

{
  const out = openAIToResponsesResponse(chatCompletion(), "m");
  const usage = out.usage as Json;
  check("input/output/total", usage.input_tokens === 10 && usage.output_tokens === 32 && usage.total_tokens === 42, JSON.stringify(usage));
  check("cached_tokens 进 input_tokens_details", usage.input_tokens_details?.cached_tokens === 3, JSON.stringify(usage.input_tokens_details));
  check("reasoning_tokens 进 output_tokens_details", usage.output_tokens_details?.reasoning_tokens === 14, JSON.stringify(usage.output_tokens_details));
}

section("finish_reason → status/incomplete_details");

{
  const stop = chatCompletion({ choices: [{ index: 0, message: { role: "assistant", content: "好" }, finish_reason: "stop" }] });
  const outStop = openAIToResponsesResponse(stop, "m");
  check("stop → completed，incomplete_details=null", outStop.status === "completed" && outStop.incomplete_details === null, JSON.stringify({ s: outStop.status, d: outStop.incomplete_details }));

  const length = chatCompletion({ choices: [{ index: 0, message: { role: "assistant", content: "好" }, finish_reason: "length" }] });
  const outLen = openAIToResponsesResponse(length, "m");
  check("length → incomplete + max_output_tokens", outLen.status === "incomplete" && (outLen.incomplete_details as Json)?.reason === "max_output_tokens", JSON.stringify({ s: outLen.status, d: outLen.incomplete_details }));

  const filtered = chatCompletion({ choices: [{ index: 0, message: { role: "assistant", content: "好" }, finish_reason: "content_filter" }] });
  const outFiltered = openAIToResponsesResponse(filtered, "m");
  check("content_filter → incomplete + content_filter", outFiltered.status === "incomplete" && (outFiltered.incomplete_details as Json)?.reason === "content_filter", JSON.stringify({ s: outFiltered.status, d: outFiltered.incomplete_details }));
}

section("Response → chat completion（反向）");

{
  const response: Json = {
    id: "resp_x",
    object: "response",
    created_at: 1797159718,
    status: "completed",
    model: "m",
    output: [
      { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "想一下" }] },
      { type: "message", id: "msg_1", status: "completed", role: "assistant", content: [{ type: "output_text", text: "你好，世界", annotations: [] }] },
      { type: "function_call", id: "fc_1", call_id: "call_1", name: "shell", arguments: "{\"cmd\":\"ls\"}", status: "completed" },
    ],
    usage: {
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 3 },
      output_tokens: 32,
      output_tokens_details: { reasoning_tokens: 14 },
      total_tokens: 42,
    },
  };
  const out = responsesToOpenAIResponse(response, "m");
  check("object=chat.completion", out.object === "chat.completion");
  const message = (out.choices as Json[])[0].message as Json;
  check("有 tool_calls 时 content 为 null（chat 惯例）", message.content === null && message.tool_calls?.length === 1, JSON.stringify(message));
  check("reasoning 进 reasoning_content", message.reasoning_content === "想一下", JSON.stringify(message));
  check("function_call → tool_calls", message.tool_calls?.[0]?.id === "call_1" && message.tool_calls[0].function?.name === "shell", JSON.stringify(message));
  check("finish_reason=tool_calls", (out.choices as Json[])[0].finish_reason === "tool_calls");
  const usage = out.usage as Json;
  check("usage 反向映射", usage.prompt_tokens === 10 && usage.completion_tokens === 32 && usage.total_tokens === 42 && usage.prompt_tokens_details?.cached_tokens === 3 && usage.completion_tokens_details?.reasoning_tokens === 14, JSON.stringify(usage));

  // incomplete 反向：length。
  const incomplete: Json = {
    ...response,
    status: "incomplete",
    incomplete_details: { reason: "max_output_tokens" },
    output: [{ type: "message", id: "msg_1", status: "incomplete", role: "assistant", content: [{ type: "output_text", text: "断了", annotations: [] }] }],
  };
  const outInc = responsesToOpenAIResponse(incomplete, "m");
  check("incomplete/max_output_tokens → length", (outInc.choices as Json[])[0].finish_reason === "length", JSON.stringify(outInc.choices));
}

finish();
