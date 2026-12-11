// test/router/handle/usage.ts — 流中途静默之后：用量表要记失败，不能记成 200 的成功
//
//   node --experimental-strip-types test/router/handle/usage.ts
//
// 离线：开放平台指向本机的假上游，一个真请求都不发出去。

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, section, finish } from "../../shared/harness.ts";
import type Koa from "koa";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handle-usage-idle-"));
process.env.FACADE_DATA_DIR = tmp;
// 中途静默要在一个小窗口内触发：两道闸在模块求值时各读一次。
process.env.ROUTER_STREAM_IDLE_MS = "150";
process.env.ROUTER_FIRST_FRAME_MS = "400";

/** 一个最小的 Koa 上下文：handle() 要用到的那几样。 */
function fakeCtx(res: http.ServerResponse): Koa.Context {
  const ctx = {
    res,
    status: 200,
    respond: true,
    set(headers: Record<string, string>) {
      for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    },
  };
  let body: unknown;
  Object.defineProperty(ctx, "body", {
    get: () => body,
    set: (value: unknown) => {
      body = value;
      if (ctx.respond === false) return;
      if (res.headersSent || res.writableEnded) return;
      res.statusCode = ctx.status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify(value));
    },
  });
  return ctx as unknown as Koa.Context;
}

section("流中途静默之后：用量表要记失败，不能记成 200 的成功");

// 这一条走完整的路由与记账链：开放平台指向本机假上游，上游吐一帧就再也不说话。
// 与前面几段直接调 deliver 不同，这里要看的是 callUpstream 写进 usage_event 的那一行。
/** 这个假上游一共被叫了几次：第二次走「工具在途」的剧本。 */
let idleRequests = 0;
const idleUpstream = http.createServer((req, res) => {
  if (!req.url?.endsWith("/chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
    return;
  }
  // 请求正文要读掉：不然 'end' 不会来。
  req.resume();
  req.on("end", () => {
    // 第二次请求走另一种剧本：正文之后再来一个工具开局帧，参数一个字节都不来。
    idleRequests++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-idle",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", content: "hello" } }],
      })}\n\n`,
    );
    if (idleRequests > 1) {
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-idle",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, id: "call_idle", type: "function", function: { name: "read", arguments: "" } }],
              },
            },
          ],
        })}\n\n`,
      );
    }
    // 故意不 res.end()：剩余的字节由中途那个上限收尾。
  });
});
await new Promise<void>((resolve) => idleUpstream.listen(0, "127.0.0.1", resolve));
const idlePort = (idleUpstream.address() as { port: number }).port;

const { createOpenPlatform, syncPlatformModels } = await import("../../../lib/platform/open-platforms.ts");
const { addAccount } = await import("../../../lib/platform/providers.ts");
const { writeOpenPlatformKey } = await import("../../../lib/upstream/open-platform-credentials.ts");
const { handle } = await import("../../../lib/router/handle.ts");
const { closeStore } = await import("../../../lib/store/index.ts");

const idleModel = "idle-open-model";
const madePlatform = createOpenPlatform({
  id: "idle-open",
  label: "Idle Fake",
  baseUrl: `http://127.0.0.1:${idlePort}/v1`,
});
check("假开放平台建好了", madePlatform.ok === true, madePlatform.message);
syncPlatformModels("idle-open", [idleModel]);
const madeAccount = addAccount({ platform: "idle-open" });
check("假账号建好了", madeAccount.ok === true && typeof madeAccount.id === "string", madeAccount.message);
if (madeAccount.ok && madeAccount.id) writeOpenPlatformKey(madeAccount.id, "sk-idle-fake"); // privacy:allow — 编造的样例

/** 每次请求收工时叫一个：等它的人各自挂一个。 */
const routeWaiters: Array<() => void> = [];
const routeServer = http.createServer(async (_req, res) => {
  const ctx = fakeCtx(res) as Parameters<typeof handle>[0];
  ctx.request = {
    body: {
      model: idleModel,
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    },
    headers: {},
  } as Parameters<typeof handle>[0]["request"];
  try {
    await handle(ctx, "openai", "idle-open");
  } finally {
    routeWaiters.shift()?.();
  }
});
await new Promise<void>((resolve) => routeServer.listen(0, "127.0.0.1", resolve));
const routePort = (routeServer.address() as { port: number }).port;
const clientDone = new Promise<void>((resolve) => {
  const req = http.request({ port: routePort, host: "127.0.0.1", path: "/", method: "POST" }, (r) => {
    r.resume();
    r.on("end", resolve);
    r.on("close", resolve);
    r.on("error", resolve);
  });
  req.on("error", resolve);
  req.end("{}");
});
const firstRouteDone = new Promise<void>((resolve) => routeWaiters.push(resolve));
await Promise.race([firstRouteDone, new Promise<void>((resolve) => setTimeout(resolve, 5_000))]);
await Promise.race([clientDone, new Promise<void>((resolve) => setTimeout(resolve, 1_000))]);

const usageDb = new DatabaseSync(path.join(tmp, "agentfacade.db"), { readOnly: true });
type IdleUsageRow = {
  ok: number;
  status: number;
  error: string;
  upstream_id: string;
  agent_model: string;
};
const usageRows = usageDb
  .prepare(
    "SELECT ok, status, error, upstream_id, agent_model FROM usage_event " +
      "WHERE upstream_id = ? AND agent_model = ? ORDER BY id DESC",
  )
  .all("idle-open", idleModel) as IdleUsageRow[];
const tableHead =
  usageRows.length === 1
    ? []
    : (usageDb.prepare("SELECT * FROM usage_event ORDER BY id DESC LIMIT 5").all() as Record<string, unknown>[]);
usageDb.close();
check(
  "用量表里恰好一条属于这次请求的记录",
  usageRows.length === 1,
  JSON.stringify({ matched: usageRows, tableHead }),
);
const usageRow = usageRows[0];
check("这条没记成成功", usageRow?.ok === 0, String(usageRow?.ok));
check("状态是 504（超时），不是 500", usageRow?.status === 504, String(usageRow?.status));
check("原因说清了是流中途静默", String(usageRow?.error).includes("sent nothing"), String(usageRow?.error));
check("原因不是选路停下来的壳", !String(usageRow?.error).includes("the selection stopped"), String(usageRow?.error));
{
  const factDb = new DatabaseSync(path.join(tmp, "agentfacade.db"), { readOnly: true });
  const factRows = factDb
    .prepare("SELECT upstream_status, upstream_message FROM usage_event WHERE upstream_id = ? AND agent_model = ?")
    .all("idle-open", idleModel) as Array<{ upstream_status: number; upstream_message: string }>;
  factDb.close();
  const factRow = factRows[0];
  check(
    "没打到上游的行：upstream_status 是 0、upstream_message 是空串",
    factRow?.upstream_status === 0 && factRow?.upstream_message === "",
    JSON.stringify(factRow),
  );
}

// 同一条链上的另一种失败：工具帧已经到客户端，之后又静默。
// 记账那一行必须是「失败 + 504」：可重试的超时，不是「上游挂了」。
{
  const secondRouteDone = new Promise<void>((resolve) => routeWaiters.push(resolve));
  const secondClientDone = new Promise<void>((resolve) => {
    const req = http.request({ port: routePort, host: "127.0.0.1", path: "/", method: "POST" }, (r) => {
      r.resume();
      r.on("end", resolve);
      r.on("close", resolve);
      r.on("error", resolve);
    });
    req.on("error", resolve);
    req.end("{}");
  });
  await Promise.race([secondRouteDone, new Promise<void>((resolve) => setTimeout(resolve, 5_000))]);
  await Promise.race([secondClientDone, new Promise<void>((resolve) => setTimeout(resolve, 1_000))]);

  const toolDb = new DatabaseSync(path.join(tmp, "agentfacade.db"), { readOnly: true });
  const toolRows = toolDb
    .prepare("SELECT ok, status, error FROM usage_event WHERE upstream_id = ? AND agent_model = ? ORDER BY id DESC")
    .all("idle-open", idleModel) as IdleUsageRow[];
  toolDb.close();
  const toolRow = toolRows[0];
  check("工具在途静默也记了一条（连上前面那条共两条）", toolRows.length === 2, `${toolRows.length} 条`);
  check("工具在途静默没记成成功", toolRow?.ok === 0, String(toolRow?.ok));
  check("工具在途静默记的是 504（超时），不是 500", toolRow?.status === 504, String(toolRow?.status));
  check("工具帧之后静默的原因也是流中途静默", String(toolRow?.error).includes("sent nothing"), String(toolRow?.error));
}

// 同一条链上的第三种失败：上游直接回了 403，正文说地区不可用。
// 用量表要带上上游自己的状态码与正文；地区不可用不写冷却 —— 账号没有坏。
// 平台挂两个账号：只有一个账号时「没有别人可换就不记冷却」对谁都不记，
// 「地区不冷却」这条断言就钉不住分类（换成凭据也不写）。
{
  const regionRequests: number[] = [];
  const regionUpstream = http.createServer((req, res) => {
    if (!req.url?.endsWith("/chat/completions")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    req.resume();
    req.on("end", () => {
      regionRequests.push(Date.now());
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          type: "error",
          error: { type: "RegionError", message: "This model is not available in your country" },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => regionUpstream.listen(0, "127.0.0.1", resolve));
  const regionPort = (regionUpstream.address() as { port: number }).port;

  const regionModel = "region-open-model";
  const madeRegionPlatform = createOpenPlatform({
    id: "region-open",
    label: "Region Fake",
    baseUrl: `http://127.0.0.1:${regionPort}/v1`,
  });
  check("地区假平台建好了", madeRegionPlatform.ok === true, madeRegionPlatform.message);
  syncPlatformModels("region-open", [regionModel]);
  // 策略要挑 fallback：single 永远不换人，「换不换人」这条断言就钉不住分类。
  const { setPlatformPolicy } = await import("../../../lib/platform/platforms.ts");
  setPlatformPolicy("region-open", "fallback");
  // 两个账号：分类要说「账号没坏」，得先有得换才看得出来。
  const madeFirst = addAccount({ platform: "region-open" });
  const madeSecond = addAccount({ platform: "region-open" });
  check("地区假平台的两个账号建好了", madeFirst.ok === true && madeSecond.ok === true, madeFirst.message);
  if (madeFirst.ok && madeFirst.id) writeOpenPlatformKey(madeFirst.id, "sk-region-one"); // privacy:allow — 编造的样例
  if (madeSecond.ok && madeSecond.id) writeOpenPlatformKey(madeSecond.id, "sk-region-two"); // privacy:allow — 编造的样例
  const regionAccountIds = [madeFirst.ok ? madeFirst.id : undefined, madeSecond.ok ? madeSecond.id : undefined].filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );

  const regionServer = http.createServer(async (_req, res) => {
    const ctx = fakeCtx(res) as Parameters<typeof handle>[0];
    ctx.request = {
      body: {
        model: regionModel,
        stream: false,
        messages: [{ role: "user", content: "hello" }],
      },
      headers: {},
    } as Parameters<typeof handle>[0]["request"];
    await handle(ctx, "openai", "region-open");
  });
  await new Promise<void>((resolve) => regionServer.listen(0, "127.0.0.1", resolve));
  const regionRoutePort = (regionServer.address() as { port: number }).port;

  // 客户端把答复整段收下来：状态码与正文都要看。
  const clientAnswer = await new Promise<{ status: number; body: string }>((resolve) => {
    const req = http.request(
      { port: regionRoutePort, host: "127.0.0.1", path: "/", method: "POST" },
      (r) => {
        let text = "";
        r.on("data", (chunk: Buffer) => {
          text += chunk.toString();
        });
        r.on("end", () => resolve({ status: r.statusCode ?? 0, body: text }));
        r.on("error", () => resolve({ status: r.statusCode ?? 0, body: text }));
      },
    );
    req.on("error", () => resolve({ status: 0, body: "" }));
    req.end("{}");
  });

  regionServer.closeAllConnections?.();
  regionServer.close();
  regionUpstream.closeAllConnections?.();
  regionUpstream.close();

  // 两个账号都被打到了（第一个被拒后降级换第二个）：这条链真的走完了。
  // 地区不可降级：第一个账号被拒后不换人，第二个账号一次都不该被打到。
  check("只打到一个账号（地区不降级，不换人）", regionRequests.length === 1, JSON.stringify(regionRequests));

  const regionDb = new DatabaseSync(path.join(tmp, "agentfacade.db"), { readOnly: true });
  type RegionUsageRow = {
    ok: number;
    status: number;
    upstream_status: number;
    upstream_message: string;
  };
  const regionRows = regionDb
    .prepare("SELECT ok, status, upstream_status, upstream_message FROM usage_event WHERE upstream_id = ? AND agent_model = ?")
    .all("region-open", regionModel) as RegionUsageRow[];
  // 冷却表：账号没坏，一个都不该记。
  const cooldownRows = regionDb
    .prepare(`SELECT provider_id FROM cooldown WHERE provider_id IN (${regionAccountIds.map(() => "?").join(", ")})`)
    .all(...regionAccountIds) as Array<{ provider_id: string }>;
  regionDb.close();

  check("用量表里有这次请求的记录", regionRows.length === 1, JSON.stringify(regionRows));
  for (const row of regionRows) {
    check("上游 403 的记录没记成成功", row.ok === 0, String(row.ok));
    check("用量表带上上游的状态码 403", row.upstream_status === 403, String(row.upstream_status));
    check(
      "用量表带上上游的正文（RegionError 原文在里头）",
      row.upstream_message.includes("RegionError") && row.upstream_message.includes("not available in your country"),
      String(row.upstream_message),
    );
  }
  check(
    "地区不可用不写冷却：两个账号在冷却表里都没有记录",
    cooldownRows.length === 0,
    JSON.stringify(cooldownRows),
  );

  check("客户端拿到的是错误状态，不是 200", clientAnswer.status >= 400, String(clientAnswer.status));
  check(
    "客户端的答复里看得出地区不可用",
    clientAnswer.body.includes("not available in your country"),
    clientAnswer.body,
  );
  check(
    "客户端的答复没把它说成凭据问题",
    !clientAnswer.body.includes("凭据被拒"),
    clientAnswer.body,
  );
}

routeServer.closeAllConnections?.();
routeServer.close();
idleUpstream.closeAllConnections?.();
idleUpstream.close();
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

section("用量记录带上游的事实：状态码与正文");

{
  // 上游的事实取自 upstreamAnswerOf：传输层留在错误上的状态与正文。
  // store 那侧建列之前，字段由 upstreamUsageFactsOf 算好交给 recordUsage。
  const { upstreamUsageFactsOf } = await import("../../../lib/router/handle/usage.ts");
  const { withUpstreamStatus, withUpstreamBody } = await import("../../../lib/upstream/status.ts");
  const { AuthError } = await import("../../../lib/core/auth-error.ts");

  const body = JSON.stringify({
    type: "error",
    error: { type: "RegionError", message: "This model is not available in your country" },
  });
  const answered = withUpstreamBody(withUpstreamStatus(new AuthError("upstream HTTP 403", body, 503), 403), body);
  const facts = upstreamUsageFactsOf(answered);
  check("上游回了 403 + 正文 → upstreamStatus=403", facts?.upstreamStatus === 403, JSON.stringify(facts));
  check("上游回了 403 + 正文 → upstreamMessage 是正文", facts?.upstreamMessage === body, JSON.stringify(facts));

  // 正文超过 400 字符要截断：排查要的是上游说了什么，不是整篇答复。
  const longBody = "x".repeat(1000);
  const longFacts = upstreamUsageFactsOf(
    withUpstreamBody(withUpstreamStatus(new AuthError("upstream HTTP 403", longBody, 503), 403), longBody),
  );
  check("正文超长 → 截到 400 字符", longFacts?.upstreamMessage.length === 400, String(longFacts?.upstreamMessage.length));
  check("正文超长 → 截断的是开头那段", longFacts?.upstreamMessage === "x".repeat(400), String(longFacts?.upstreamMessage.length));

  // 没打到上游（没有上游说过的状态）：两个字段都不带。
  check("没打到上游 → null（两格都不写）", upstreamUsageFactsOf(new AuthError("no upstream", "没打到", 503)) === null);
  check("没有错误对象 → null", upstreamUsageFactsOf(undefined) === null);
}

finish();
