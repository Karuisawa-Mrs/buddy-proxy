// lib/doubaowork/transport.ts — the authenticated HTTP/SSE side of Doubao Work.

import { AuthError } from "../core/auth-error.ts";
import { log } from "../core/log.ts";
import { scrubForLog } from "../core/log-scrub.ts";
import { retryAfterMs } from "../upstream/status.ts";
import { upstreamStatusError } from "../upstream/forward/policy/status.ts";
import { DOUBAO_CHAT_BASE, DOUBAO_USER_AGENT } from "./config.ts";
import { parseDoubaoSSE, type DoubaoEvent } from "./protocol.ts";
import { loadSession, markRejected } from "./auth/session.ts";

function isAbort(e: unknown): boolean {
  return e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError");
}

function sseFailure(ev: Extract<DoubaoEvent, { type: "error" }>, providerId: string): AuthError {
  const text = `${ev.code ? `[${ev.code}] ` : ""}${ev.message}`;
  log.warn(`[DOUBAOWORK] upstream stream error: ${scrubForLog(text, 300)}`);
  if (/登录|登陆|会话失效|未登录|login|session.{0,12}(expired|invalid)|unauthori[sz]ed/i.test(text)) {
    markRejected(providerId, "豆包工作拒绝了当前登录会话。");
  }
  return new AuthError(`upstream SSE error ${ev.code ?? ""}`.trim(), `豆包工作上游返回：${scrubForLog(text, 240)}`, 502);
}

export interface DoubaoChat {
  /** First semantic event already verified; the rest are still on the wire. */
  events: AsyncIterable<DoubaoEvent>;
}

async function prime(providerId: string, body: ReadableStream<Uint8Array> | null): Promise<DoubaoChat> {
  const source = parseDoubaoSSE(body);
  const prefix: DoubaoEvent[] = [];
  let next = await source.next();
  while (!next.done && next.value.type === "meta") {
    prefix.push(next.value);
    next = await source.next();
  }
  if (next.done) throw new AuthError("empty upstream stream", "豆包工作没有返回任何内容。", 502);
  if (next.value.type === "error") {
    await source.return(undefined).catch(() => {});
    throw sseFailure(next.value, providerId);
  }
  const first = next;
  async function* replay(): AsyncGenerator<DoubaoEvent> {
    let current: IteratorResult<DoubaoEvent> = first;
    try {
      for (const ev of prefix) yield ev;
      for (;;) {
        if (current.done) return;
        const ev = current.value;
        if (ev.type === "error") throw sseFailure(ev, providerId);
        yield ev;
        current = await source.next();
      }
    } catch (e) {
      if (isAbort(e)) throw e;
      if (e instanceof AuthError) throw e;
      throw new AuthError(`upstream stream failed (${(e as Error)?.message ?? "unknown"})`, "豆包工作的响应流中断了。", 502);
    } finally {
      await source.return(undefined).catch(() => {});
    }
  }
  return { events: replay() };
}

const QUERY: Readonly<Record<string, string>> = {
  aid: "582478",
  real_aid: "582478",
  channel: "win",
  client_platform: "pc_client",
  device_platform: "web",
  doubao_device_platform: "desktop",
  doubao_pc_version: "2.32.6",
  pc_version: "2.32.6",
  pkg_type: "release_version",
  language: "zh",
  region: "CN",
  sys_region: "CN",
  runtime: "web",
  runtime_version: "3.42.0",
  samantha_web: "1",
  "use-olympus-account": "1",
  version_code: "20800",
  web_platform: "desktop",
  chromium_version: "147.0.7727.149",
};

/** Open a fresh work-mode conversation and wait for its first real event. */
export async function openDoubaoChat(
  providerId: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<DoubaoChat> {
  const session = loadSession(providerId);
  if (!session) throw new AuthError("no session", "豆包工作尚未登录，请先在面板上扫码登录。", 401);
  const url = new URL(`${DOUBAO_CHAT_BASE()}/chat/completion`);
  for (const [k, v] of Object.entries(QUERY)) url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        Accept: "text/event-stream",
        "Accept-Language": "zh-CN,zh;q=0.9",
        "Content-Type": "application/json",
        Origin: "https://www.doubao.com",
        Referer: "https://www.doubao.com/chat/",
        "User-Agent": DOUBAO_USER_AGENT,
        "x-flow-trace": "04-0000000000000000000000000000000-0000000000000000-01",
        Cookie: session.accessToken,
      },
      body: JSON.stringify(body),
    });
  } catch (e) {
    if (signal?.aborted || isAbort(e)) throw e;
    throw new AuthError(`upstream unreachable (${(e as Error).message})`, "连不上豆包工作上游。", 502);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    if (res.status === 401 || res.status === 403) markRejected(providerId, "豆包工作拒绝了当前登录会话。");
    throw upstreamStatusError(res.status, text, "豆包工作", retryAfterMs(res, text) ?? undefined);
  }
  try {
    return await prime(providerId, res.body);
  } catch (e) {
    if (isAbort(e)) throw e;
    if (e instanceof AuthError) throw e;
    throw new AuthError(`upstream stream failed (${(e as Error)?.message ?? "unknown"})`, "豆包工作没有返回可用的响应。", 502);
  }
}
