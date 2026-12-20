// lib/doubaowork/deliver.ts — adapt the work-mode SSE to the gateway's dialects.

import { AuthError } from "../core/auth-error.ts";
import type { Json } from "../core/json.ts";
import { anthropicToOpenAI } from "../dialect/request.ts";
import { deliverJson, deliverOpenAIChunks } from "../upstream/forward/index.ts";
import { runUnderClientGone } from "../upstream/forward/client-gone.ts";
import { settlement, underPolicy } from "../upstream/forward/policy.ts";
import type { ForwardRequest } from "../upstream/platform-plugin.ts";
import { upstreamModel } from "../route/routes.ts";
import { doubaoEffort, doubaoModel } from "./models.ts";
import { buildDoubaoBody, collectDoubao, doubaoOpenAIChunks } from "./protocol.ts";
import { normalizeToolChoice, normalizeTools } from "./tools.ts";
import { openDoubaoChat } from "./transport.ts";

export async function toDoubaoWork(req: ForwardRequest): Promise<void> {
  const { uctx: ctx, body, route, dialect, stream, ctx: out } = req;
  const openaiBody = (dialect === "openai" ? { ...body } : anthropicToOpenAI(body)) as Record<string, any>;
  const model = upstreamModel(route);
  const definition = doubaoModel(model);
  if (!definition) throw new AuthError(`unknown doubaowork model: ${model}`, `豆包工作没有名为 ${model} 的模型。`, 400);
  const tools = normalizeTools(openaiBody.tools);
  const choice = normalizeToolChoice(openaiBody.tool_choice);
  const effort = doubaoEffort(openaiBody.reasoning_effort, definition);
  const wire = buildDoubaoBody({
    messages: Array.isArray(openaiBody.messages) ? openaiBody.messages : [],
    tools,
    toolChoice: choice,
    modelKey: definition.key,
    effort,
  });
  const settle = settlement();
  await runUnderClientGone(out, async (guard) => {
    const upstream = await underPolicy(
      route.platform,
      "doubaowork",
      (account) =>
        openDoubaoChat(account.id, wire, guard.signal).catch((e) => {
          throw guard.fail(e) ?? e;
        }),
      settle,
      ctx.availability,
    );
    if (!stream) {
      let json: Json;
      try {
        json = await collectDoubao(upstream.events, model, tools, choice);
      } catch (e) {
        const gone = guard.fail(e);
        if (gone) {
          settle.failure(gone);
          throw gone;
        }
        settle.failure(e);
        throw e instanceof AuthError ? e : new AuthError(`upstream stream failed (${(e as Error)?.message ?? "unknown"})`, "豆包工作的响应流中断了。", 502);
      }
      deliverJson(out, dialect, "openai", json, route.label ?? model, ctx.onUsage);
      settle.success();
      return;
    }
    guard.done();
    let failed = false;
    await deliverOpenAIChunks(
      out,
      doubaoOpenAIChunks(upstream.events, model, tools, choice),
      dialect,
      route.label ?? model,
      (usage) => ctx.onUsage?.(usage),
      (e) => {
        failed = true;
        settle.failure(e);
      },
    );
    if (!failed) settle.success();
  });
}
