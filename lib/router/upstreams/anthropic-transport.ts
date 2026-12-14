// lib/router/upstreams/anthropic-transport.ts — Anthropic 兼容推理的传输层。
//
// 与 lib/router/openai-platform.ts 的 openAiPlatformChat 同一层概念：
// 拼地址、拼头、发请求、401 归因。这个文件寄居在 open-platform.ts 里
// 太久了（一个文件一个独立文件），单拆出来与 openai 那份对齐。

import { AuthError } from "../../core/auth-error.ts";
import { ClientGoneError } from "../../upstream/forward/index.ts";
import { upstreamStatusError } from "../../upstream/forward/policy.ts";
import { anthropicAuthHeaders } from "../../kinds/anthropic.ts";

/** 见 {@link anthropicAuthHeaders}（lib/kinds/anthropic.ts）：推理与目录共用同一份。 */
export { anthropicAuthHeaders as anthropicPlatformAuthHeaders } from "../../kinds/anthropic.ts";

/**
 * 推理地址：`{base}/v1/messages`。
 *
 * Anthropic 的 `/v1` 由网关填：用户填到主机（如 https://api.anthropic.com），
 * 网关无条件拼上 `/v1/messages`，不看也不猜。用户若自己已经填了 `/v1`，
 * 拼出来会是 `/v1/v1/messages` —— 那是他填错了，网关不替他纠正。
 *
 * 地址是平台行上的数据，写入时校验过一次（lib/platform/open-platforms.ts 的
 * checkBaseUrl），但库里可能有更早写下的行 —— 出去之前再判一次协议：只许
 * http/https，别的协议一个请求也不发。
 */
function anthropicMessagesUrl(base: string): string {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new AuthError(
      "the platform has no usable base url",
      `这个平台的地址不是完整的网址（${base}），发不出请求。在面板上改一下地址。`,
      500,
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AuthError(
      "the platform base url is not http(s)",
      `这个平台的地址只能走 http 或 https（现在是 ${url.protocol}），请求不会发出去。`,
      500,
    );
  }
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = `${path}/v1/messages`;
  return url.toString();
}

/**
 * 发一个请求到 Anthropic 兼容的推理端点。
 *
 * 鉴权按 Anthropic 的约定：`x-api-key` 加上 `anthropic-version`，**不是**
 * `Authorization: Bearer`。发错了上游回的是鉴权失败，看着像 key 不对，其实
 * 是头不对。
 *
 * `signal` 是「客户端走了」那个信号：给了就交给 fetch，客户端走了就把这条
 * 上游请求停掉（上游还在算就是在计费）。
 */
export async function anthropicPlatformChat(
  platform: { id: string; label: string; base: string; key: string },
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<Response> {
  if (!platform.key) {
    throw new AuthError(
      `${platform.id} has no inference key`,
      `${platform.label} 账号上没有推理用的 API key。请在面板上填一把。`,
      500,
    );
  }
  const endpoint = anthropicMessagesUrl(platform.base);
  // 客户端的会话头先放，鉴权与内容类型后放：会话头能跟着过去，但不能把
  // 这三样顶掉（顶掉了这把 key 就白配了）。
  const headers = new Headers({ ...extraHeaders });
  headers.set("content-type", "application/json");
  for (const [name, value] of Object.entries(anthropicAuthHeaders(platform.key))) {
    headers.set(name, value);
  }
  headers.set("accept", body.stream ? "text/event-stream" : "application/json");
  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok && response.status === 401) {
    // 401 是**这个账号**接不了：必须带上上游的状态码，策略层才看得见（能降级
    // 的换下一个账号，single 的记冷却，面板上那个账号才显示不可用）。
    //
    // 不带上就会读成「上游 502」（AuthError 的 status 是给客户端看的那个数），
    // 而 5xx 不算账号的错：冷却不记，面板上这个账号一直写着可用。
    const text = await response.text().catch(() => "");
    // 客户端已经走了：这一次答的是 401 也不再重要 —— 拿它报出去会变成一笔
    // 凭据被拒的账，而客户端连这个答复都没要
    if (signal?.aborted) throw new ClientGoneError();
    throw upstreamStatusError(401, text, `${platform.label} `);
  }
  return response;
}
