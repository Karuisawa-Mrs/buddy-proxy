// test/router/upstreams/effort-filter.ts — 走真实路径：目录说不认的档不发
//
//   node --experimental-strip-types test/router/upstreams/effort-filter.ts
//
// 离线：上游是 loopback 上的假上游，请求不出机器。
//
// 钉的是 open-platform.ts 里「目录档位把关 reasoning_effort」的接线：客户端带
// 「关」的意图（thinking disabled → dialect 翻成 reasoning_effort:"none"），
// 目标目录不认 `none`（muse-ember-1.1-free 实测回 400）→ 发出去的 body 里
// 没有这个字段，上游 200。控制组：目录认 `none`（opencode-go 实测 200）时
// 字段必须还在。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../../shared/harness.ts";

// the lib modules open the store on import, so the data dir has to point
// somewhere disposable before they load
process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "effort-filter-"));

const { startFakeUpstream } = await import("../../shared/fake-upstream.ts");

// 假上游：body 带 reasoning_effort:"none" 就 400（muse-ember 的行为），
// 否则 200。记下每次收到的 body。
let lastBody: Record<string, unknown> = {};
const fake = await startFakeUpstream((req) => {
  const body = JSON.parse(req.body) as Record<string, unknown>;
  lastBody = body;
  if (body.reasoning_effort === "none" && String(body.model).startsWith("muse-ember")) {
    return {
      status: 400,
      body: { error: { message: "reasoning_effort 'none' is not supported for model" } },
    };
  }
  return { status: 200, body: { id: "fake", choices: [{ message: { role: "assistant", content: "ok" } }] } };
});

const { createOpenPlatform, syncPlatformModels } = await import("../../../lib/platform/open-platforms.ts");
const { toOpenAiPlatform } = await import("../../../lib/router/upstreams/open-platform.ts");
const { openAiPlatformChat } = await import("../../../lib/router/openai-platform.ts");
import type { UpstreamContext } from "../../../lib/upstream/forward/policy/engine.ts";
import type Koa from "koa";
import { EventEmitter } from "node:events";

const created = createOpenPlatform({ id: "effort-demo", label: "Effort Demo", baseUrl: fake.url });
if (!created.ok) throw new Error(`platform row not created: ${created.message}`);

/** 平台那一行的模型档位，来自目录（syncPlatformModels 写进行的 traits）。 */
function setEfforts(model: string, efforts: string[] | undefined): void {
  syncPlatformModels("effort-demo", [model], efforts === undefined ? {} : { [model]: { efforts } });
}
/** 客户端的 Anthropic 方言请求骨架，thinking 由各用例自定。 */
function clientBody(thinking: Record<string, unknown>): Record<string, unknown> {
  return {
    model: "effort-demo/muse-ember-1.1-free",
    max_tokens: 64,
    messages: [{ role: "user", content: "hi" }],
    thinking,
  };
}

function ctx(): UpstreamContext {
  return {
    logRoute: false,
    forwardedHeaders: {},
    profile: {},
    // 判定住在平台层；测试里直接给答案：一个 policy=single 的假账号，不读库
    availability: availability() as never,
  };
}

/** 最小的 Koa.Context 形状：runUnderClientGone 看 res 的事件，deliverJson 写 body。 */
function out(): Koa.Context {
  const res = new EventEmitter() as unknown as Koa.Response;
  (res as unknown as { writableFinished: boolean }).writableFinished = false;
  (res as unknown as { destroyed: boolean }).destroyed = false;
  const koa = { body: undefined, res } as unknown as Koa.Context;
  return koa;
}

function availability(): unknown {
  const row: Record<string, unknown> = {
    id: "acct-1",
    platform: "effort-demo",
    kind: "openai",
    region: "",
    alias: "",
    enabled: true,
    weight: 0,
    policy: "single",
    createdAt: 0,
    updatedAt: 0,
  };
  return {
    platform: "effort-demo",
    kind: "openai",
    state: { state: "ok" },
    usable: [row],
    serving: [row],
    cooling: new Map(),
    spent: new Map(),
    accounts: 1,
    rows: [row],
    on: 1,
    catalog: [],
  };
}

async function run(
  model: string,
  thinking: Record<string, unknown> = { type: "disabled" },
): Promise<{ status: "ok" | "thrown"; upstreamBody: Record<string, unknown>; detail?: string }> {
  const koa = out();
  const uctx = ctx();
  try {
    await toOpenAiPlatform(
      uctx,
      clientBody(thinking),
      { platform: "effort-demo", model },
      "anthropic",
      false,
      koa,
      {
        log: "effort-demo",
        what: "Effort Demo",
        chat: (openaiBody, headers, accountId, signal) =>
          openAiPlatformChat(
            { id: "effort-demo", label: "Effort Demo", base: fake.url, key: "sk-test-key" },
            openaiBody,
            headers,
            signal,
          ),
      },
    );
    return { status: "ok", upstreamBody: lastBody };
  } catch (e) {
    return { status: "thrown", upstreamBody: lastBody, detail: `${(e as Error)?.name}: ${(e as Error)?.message}` };
  }
}

section("目录不认 none：字段不发，请求成功");


{
  setEfforts("muse-ember-1.1-free", ["minimal", "low", "medium", "high", "xhigh", "max"]);
  const before = fake.requests.length;
  const r = await run("muse-ember-1.1-free");
  check("请求成功（不再 502/400）", r.status === "ok", JSON.stringify(r));
  check("发出去的 body 没有 reasoning_effort", !("reasoning_effort" in r.upstreamBody), JSON.stringify(r.upstreamBody));
  check("恰好打了一次上游", fake.requests.length === before + 1, `${fake.requests.length - before}`);
}

section("控制组：目录认 none 时字段必须还在");

{
  setEfforts("effort-ok-none", ["minimal", "none", "high"]);
  const r = await run("effort-ok-none");
  check("请求成功", r.status === "ok", JSON.stringify(r));
  check("字段还在：发的是 none", r.upstreamBody.reasoning_effort === "none", JSON.stringify(r.upstreamBody.reasoning_effort));
}

section("目录里没有这个模型的档位：none 删掉，具体档位透传");

{
  setEfforts("effort-unknown", ["low", "high"]);
  syncPlatformModels("effort-demo", ["effort-unknown", "effort-nopos"], {});
  const rNone = await run("effort-nopos");
  check("未知档位 + 客户端关：请求成功（不再 400）", rNone.status === "ok", JSON.stringify(rNone));
  check("未知档位 + none：发出去的 body 没有 reasoning_effort", !("reasoning_effort" in rNone.upstreamBody), JSON.stringify(rNone.upstreamBody));
  const rHigh = await run("effort-nopos", { type: "enabled", budget_tokens: 16384 });
  check("未知档位 + high：请求成功", rHigh.status === "ok", JSON.stringify(rHigh));
  check("未知档位 + high：字段还在", rHigh.upstreamBody.reasoning_effort === "high", JSON.stringify(rHigh.upstreamBody.reasoning_effort));
}

await fake.close();
finish();
