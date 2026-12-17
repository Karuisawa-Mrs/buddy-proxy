// plugins/volcengine-ark/index.js — 火山方舟（Volcengine Ark）插件（JS 形态）。
//
// 离线可核实的事实来源（只读参考，未联网）：
//   - ~/otherprojects/ark-cli/skills/arkcli-auth/references/arkcli-auth-login.md
//       火山 SSO OAuth：authorize / token 端点、cross-device client_id、
//       redirect_uri、PKCE(S256)+state、refresh 必须用签发时的 client_id、
//       无浏览器两段式（页面显示 base64 授权码，用户粘贴回来）。
//   - ~/otherprojects/ark-cli/skills/arkcli-usage/references/arkcli-usage-plan.md
//       套餐额度走控制面 open.volcengineapi.com 的 GetAFPUsage / GetCodingPlanUsage
//       （AK/SK 签名；推理 API Key 调不动），响应经 arkcli 投影成 periods。
//   - ~/otherprojects/magpie/internal/provider/volcengine_usage.go（+ _test.go）
//       Volcengine V4 签名（SDK 对拍向量）、GetAFPUsage / GetCodingPlanUsage
//       响应解析、plan 端点（/api/plan、/api/coding）与区域推导。
//
// IO 只经宿主原语：host.http.fetch / host.store / host.config / host.log /
// host.now / host.uuid / host.crypto（sha256、hmacSha256、randomBytes）。本模块不碰
// fetch/process/require/Node 标准库/定时器。
//
// 插件契约（manifest + 钩子）：
//   manifest 数据面 + loginFlow(method=code) + forward/forwardStream +
//   quotaProbe + credential(test/refresh)。
//
// 有意偏离 / 假设（逐条，离线无法核实的写进交付报告）：
//   1. 登录两段式：宿主在 begin/poll/commit/exchangeCode 的 ctx 里回传本次
//      登录的 loginId 与 begin 返回的 state 映射（ctx.ticket）。本插件按
//      loginId 隔离 host.store 里的 pending（PKCE code_verifier/state），
//      exchangeCode 同时校验 ctx.ticket.state 与 pending.state。
//   2. 宿主 quotaProbe ctx 已带平台行 baseUrl（refresh 与凭据测试都传）；
//      插件按 ctx.baseUrl → host.config VOLCENGINE_ARK_BASE_URL
//      → manifest defaultBaseUrl 判 plan（/api/plan→GetAFPUsage、
//      /api/coding→GetCodingPlanUsage、/api/v3 按量付费无套餐窗）。
//   3. 控制面签名需要 HMAC-SHA256：宿主 host.crypto 已提供 hmacSha256（接受
//      字符串或 Uint8Array）；本文件优先用宿主原语，并保留纯 JS SHA256+HMAC
//      回退（与 plugins/workbuddy-cn 先例同形，非 Node crypto），用
//      volc-sdk-golang 对拍向量在 e2e 里钉死签名。
//   4. 粘贴的 base64 授权码内部结构离线不可见：按 JSON / query / code#state
//      三种形态尝试解出 {code,state}；解不出就把整段当 code 直接换 token。
//   5. 数据面只实现 OpenAI 兼容 /chat/completions（/responses 未接）。
//   6. 火山控制面响应解析沿用 magpie 已核实的字段形状（AgentPlan 多形态桶、
//      CodingPlan QuotaUsage[]）；真实账号未在线验证。

export const manifest = {
  id: "volcengine-ark",
  api: "^1",
  version: "1.0.0",
  label: "火山方舟（Volcengine Ark）",
  // 登录链：火山 SSO OAuth（cross-device 无浏览器两段式：begin 出授权 URL，
  // 用户粘贴页面显示的 base64 授权码，exchangeCode 换 token）。宿主 method
  // "code" 要求 begin + exchangeCode + commit。
  login: "code",
  // 数据面推理永远用 API Key（ark-...，Bearer）；OAuth 会话用于控制面/身份。
  inferWith: "api_key",
  // 默认普通数据面（/api/v3）；套餐路由 /api/plan/v3、/api/coding/v3 走配置覆盖。
  defaultBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
  allowedHosts: [
    "*.volces.com",
    "signin.volcengine.com",
    "open.volcengineapi.com",
  ],
  // 控制面额度插件声明：认平台行的三个数据面基址（含套餐端点），
  // fields 是控制面 AK/SK（推理 API Key 调额度接口会被拒）。
  quota: {
    id: "volcengine-ark-plan",
    baseUrls: [
      "https://ark.cn-beijing.volces.com/api/v3",
      "https://ark.cn-beijing.volces.com/api/plan/v3",
      "https://ark.cn-beijing.volces.com/api/coding/v3",
    ],
    label: "火山方舟套餐额度",
    fields: [
      { name: "access_key", label: "AccessKey ID（额度查询）", secret: false },
      { name: "secret_key", label: "SecretAccessKey（额度查询）", secret: true },
    ],
  },
  configGroups: [{ prefix: "VOLCENGINE_ARK_", group: "volcengine-ark" }],
};

// ---------------------------------------------------------------------------
// 常量（离线可核实出处见文件头）
// ---------------------------------------------------------------------------

const SIGNIN_BASE_DEFAULT = "https://signin.volcengine.com";
const AUTHORIZE_PATH = "/authorize/oauth/authorize";
const TOKEN_PATH = "/authorize/oauth/token";
const CROSS_DEVICE_CLIENT_ID = "trn:signin:::devtools/cross-device";
const CROSS_DEVICE_REDIRECT_URI = "https://signin.volcengine.com/authorize/oauth/authorize";
const OAUTH_SCOPE = "Console:All:All";
const LOGIN_TTL_MS = 10 * 60 * 1000;

const OPENAPI_HOST = "open.volcengineapi.com";
const OPENAPI_URL_DEFAULT = "https://open.volcengineapi.com";
const OPENAPI_VERSION = "2024-01-01";
const VOLC_SERVICE = "ark";
const DEFAULT_REGION = "cn-beijing";

const MANIFEST_DEFAULT_BASE = "https://ark.cn-beijing.volces.com/api/v3";
const USER_AGENT = "agentfacade-volcengine-ark/1.0";

// host.config 覆盖键（测试/本地假上游用；缺省落生产地址）。
const CFG_BASE_URL = "VOLCENGINE_ARK_BASE_URL";
const CFG_AUTHORIZE_URL = "VOLCENGINE_ARK_AUTHORIZE_URL";
const CFG_TOKEN_URL = "VOLCENGINE_ARK_TOKEN_URL";
const CFG_OPENAPI_URL = "VOLCENGINE_ARK_OPENAPI_URL";
const CFG_REGION = "VOLCENGINE_ARK_REGION";
const CFG_API_KEY = "VOLCENGINE_ARK_API_KEY";
const CFG_ACCESS_KEY = "VOLCENGINE_ARK_ACCESS_KEY";
const CFG_SECRET_KEY = "VOLCENGINE_ARK_SECRET_KEY";

const PENDING_KEY = "login:pending:volcengine-ark";
const pendingKeyOf = (ctx) => {
  const loginId = String(ctx?.loginId ?? "").trim();
  return loginId ? `${PENDING_KEY}:${loginId}` : PENDING_KEY;
};
const ticketOf = (ctx) => (isPlainObject(ctx?.ticket) ? ctx.ticket : null);
const sessionKey = (accountId) => `session:provider:${accountId}`;
const apiKeyKey = (accountId) => `key:provider:${accountId}:key`;
const accessKeyKey = (accountId) => `key:provider:${accountId}:access_key`;
const secretKeyKey = (accountId) => `key:provider:${accountId}:secret_key`;

// ir.EventKind（go/internal/ir/ir.go iota）
const K_START = 0;
const K_TEXT = 1;
const K_THINK = 2;
const K_TOOL_START = 6;
const K_TOOL_ARGS = 7;
const K_STOP = 10;
const K_USAGE = 11;
const K_ERROR = 12;

// ---------------------------------------------------------------------------
// 宿主绑定（同 minimax/workbuddy 先例）
// ---------------------------------------------------------------------------

let boundHost = null;
export function __bindHost(host) {
  boundHost = host;
}
function currentHost() {
  if (boundHost) return boundHost;
  const g = globalThis.host;
  return g && typeof g === "object" ? g : null;
}
function resolveHostArg(arg) {
  if (arg && typeof arg === "object" && arg.http && typeof arg.http.fetch === "function") return arg;
  return currentHost();
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function nowOf(host) {
  const n = host && typeof host.now === "function" ? host.now() : Date.now();
  return Number.isFinite(Number(n)) ? Number(n) : Date.now();
}

function numberOf(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseJson(text) {
  if (typeof text !== "string" || text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function respStatus(res) {
  const n = Number(res?.status ?? 0);
  return Number.isFinite(n) ? n : 0;
}
function respText(res) {
  if (!res) return "";
  if (typeof res.body === "string") return res.body;
  if (typeof res.bodyText === "string") return res.bodyText;
  return "";
}
function headerGet(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    const v = headers.get(name);
    return v == null ? null : String(v);
  }
  const lower = String(name).toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return String(headers[k]);
  }
  return null;
}
function retryAfterMs(headers) {
  const raw = headerGet(headers, "retry-after");
  const seconds = Number(String(raw ?? "").trim());
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null;
}
function describeThrow(e) {
  if (e && typeof e === "object" && typeof e.message === "string") return e.message;
  return String(e);
}
function trimSlash(s) {
  return String(s ?? "").trim().replace(/\/+$/, "");
}
function accountIdOf(ref) {
  return String(ref?.accountId ?? ref?.id ?? ref?.account_id ?? "");
}

async function cfgString(host, key, dflt) {
  let raw = null;
  try {
    raw = await host?.config?.get?.(key);
  } catch {
    raw = null;
  }
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t !== "") return t;
  } else if (typeof raw === "number" || typeof raw === "boolean") {
    return String(raw);
  }
  return dflt;
}

async function storeGetJson(host, key) {
  try {
    const v = await host?.store?.get?.(key);
    if (v == null) return null;
    if (typeof v === "string") {
      const parsed = parseJson(v);
      return parsed === null ? v : parsed;
    }
    return v;
  } catch {
    return null;
  }
}
function secretText(v) {
  if (v == null) return "";
  if (typeof v === "string") return v.trim();
  if (isPlainObject(v)) {
    const t = v.apiKey ?? v.value ?? v.secret ?? v.secretAccessKey ?? v.accessKeyId;
    return typeof t === "string" ? t.trim() : "";
  }
  return "";
}

// ---------------------------------------------------------------------------
// 纯 JS SHA256 / HMAC-SHA256 / base64（宿主缺 hmacSha256 时的回退；非 Node crypto）
// ---------------------------------------------------------------------------

function utf8Bytes(text) {
  const s = String(text);
  const out = [];
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return out;
}

function bytesToUtf8(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i];
    let cp;
    let n;
    if (b < 0x80) { cp = b; n = 1; }
    else if ((b & 0xe0) === 0xc0) { cp = b & 0x1f; n = 2; }
    else if ((b & 0xf0) === 0xe0) { cp = b & 0x0f; n = 3; }
    else if ((b & 0xf8) === 0xf0) { cp = b & 0x07; n = 4; }
    else { cp = 0xfffd; n = 1; }
    for (let j = 1; j < n && i + j < bytes.length; j++) cp = (cp << 6) | (bytes[i + j] & 0x3f);
    i += n;
    out += cp > 0xffff
      ? String.fromCharCode(0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff))
      : String.fromCharCode(cp);
  }
  return out;
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function sha256BytesPure(msgBytes) {
  const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
  let h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const bytes = [...msgBytes];
  const bitLenHi = Math.floor(bytes.length / 536870912);
  const bitLenLo = (bytes.length * 8) >>> 0;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 3; i >= 0; i--) bytes.push((bitLenHi >>> (8 * i)) & 0xff);
  for (let i = 3; i >= 0; i--) bytes.push((bitLenLo >>> (8 * i)) & 0xff);
  const w = new Array(64);
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h = [
      (h[0] + a) >>> 0, (h[1] + b) >>> 0, (h[2] + c) >>> 0, (h[3] + d) >>> 0,
      (h[4] + e) >>> 0, (h[5] + f) >>> 0, (h[6] + g) >>> 0, (h[7] + hh) >>> 0,
    ];
  }
  const out = [];
  for (const word of h) {
    for (let i = 3; i >= 0; i--) out.push((word >>> (8 * i)) & 0xff);
  }
  return out;
}

function hmacSha256BytesPure(keyBytes, msgBytes) {
  let key = [...keyBytes];
  if (key.length > 64) key = sha256BytesPure(key);
  while (key.length < 64) key.push(0);
  const ipad = key.map((b) => b ^ 0x36);
  const opad = key.map((b) => b ^ 0x5c);
  return sha256BytesPure([...opad, ...sha256BytesPure([...ipad, ...msgBytes])]);
}

const bytesToHex = (bytes) => bytes.map((b) => (b & 0xff).toString(16).padStart(2, "0")).join("");

function hexToBytes(hex) {
  const out = [];
  for (let i = 0; i + 1 < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16) & 0xff);
  return out;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64UrlToBytes(text) {
  const clean = String(text).replace(/-/g, "+").replace(/_/g, "/");
  const bytes = [];
  let acc = 0, bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "=") break;
    const v = B64.indexOf(ch);
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  return bytes;
}

function bytesToBase64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] & 0xff;
    const b1 = i + 1 < bytes.length ? bytes[i + 1] & 0xff : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] & 0xff : 0;
    out += B64[b0 >> 2];
    out += B64[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? B64[((b1 & 15) << 2) | (b2 >> 6)] : "=";
    out += i + 2 < bytes.length ? B64[b2 & 63] : "=";
  }
  return out;
}

function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function digestToBytes(digest) {
  if (Array.isArray(digest) || digest instanceof Uint8Array) return [...digest].slice(0, 32);
  if (typeof digest === "string") {
    const t = digest.trim();
    if (/^[0-9a-fA-F]{64}$/.test(t)) return hexToBytes(t.toLowerCase());
    return base64UrlToBytes(t).slice(0, 32);
  }
  return null;
}

async function sha256BytesOf(host, text) {
  const fn = host?.crypto?.sha256;
  if (typeof fn === "function") {
    try {
      const v = fn.call(host.crypto, text);
      const digest = v && typeof v.then === "function" ? await v : v;
      const bytes = digestToBytes(digest);
      if (bytes && bytes.length === 32) return bytes;
    } catch {
      // 宿主原语不可用落纯 JS。
    }
  }
  return sha256BytesPure(utf8Bytes(text));
}

async function sha256HexOf(host, text) {
  return bytesToHex(await sha256BytesOf(host, text));
}

async function hmacSha256BytesOf(host, keyBytes, msgBytes) {
  const fn = host?.crypto?.hmacSha256;
  if (typeof fn === "function") {
    try {
      const v = fn.call(host.crypto, new Uint8Array(keyBytes), new Uint8Array(msgBytes));
      const digest = v && typeof v.then === "function" ? await v : v;
      const bytes = digestToBytes(digest);
      if (bytes && bytes.length === 32) return bytes;
    } catch {
      // 宿主原语不可用落纯 JS。
    }
  }
  return hmacSha256BytesPure(keyBytes, msgBytes);
}

// ---------------------------------------------------------------------------
// 随机源 / PKCE
// ---------------------------------------------------------------------------

async function randomToken(host, bytes) {
  const fn = host?.crypto?.randomBytes;
  if (typeof fn === "function") {
    try {
      const v = fn.call(host.crypto, bytes);
      const out = v && typeof v.then === "function" ? await v : v;
      if (typeof out === "string" && out !== "") return out;
    } catch {
      // 落 uuid。
    }
  }
  const uuid = host?.uuid?.();
  const base = typeof uuid === "string" && uuid ? uuid : `${Date.now()}-${Math.random()}`;
  return base.replace(/-/g, "");
}

async function sha256Base64Url(host, text) {
  const fn = host?.crypto?.sha256;
  if (typeof fn === "function") {
    try {
      const v = fn.call(host.crypto, text);
      const out = v && typeof v.then === "function" ? await v : v;
      if (typeof out === "string" && out !== "") return out.replace(/=+$/g, "");
    } catch {
      // 落纯 JS。
    }
  }
  return bytesToBase64Url(sha256BytesPure(utf8Bytes(text)));
}

// ---------------------------------------------------------------------------
// 火山 V4 签名（volc-sdk-golang base/sign.go GetSignRequest 的等价实现；
// magpie/internal/provider/volcengine_usage.go 已用 SDK 输出对拍）
// ---------------------------------------------------------------------------

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatVolcXDate(ms) {
  const d = new Date(Number(ms));
  return (
    `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
  );
}

function pctEncode(text) {
  const bytes = utf8Bytes(String(text));
  let out = "";
  for (const b of bytes) {
    const ok =
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      b === 0x2d || b === 0x5f || b === 0x2e || b === 0x7e;
    out += ok ? String.fromCharCode(b) : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

function volcQueryString(params) {
  const keys = Object.keys(params).sort();
  return keys.map((k) => `${pctEncode(k)}=${pctEncode(params[k])}`).join("&");
}

async function volcAuthorization(host, ak, sk, region, action, bodyText, nowMs) {
  const xDate = formatVolcXDate(nowMs);
  const date = xDate.slice(0, 8);
  const contentSha = await sha256HexOf(host, bodyText);
  const query = volcQueryString({ Action: action, Version: OPENAPI_VERSION });
  const signedHeaders = "content-type;host;x-content-sha256;x-date";
  const canonicalHeaders =
    "content-type:application/json\n" +
    `host:${OPENAPI_HOST}\n` +
    `x-content-sha256:${contentSha}\n` +
    `x-date:${xDate}\n`;
  const canonical = ["POST", "/", query, canonicalHeaders, signedHeaders, contentSha].join("\n");
  const scope = `${date}/${region}/${VOLC_SERVICE}/request`;
  const canonicalSha = await sha256HexOf(host, canonical);
  const toSign = ["HMAC-SHA256", xDate, scope, canonicalSha].join("\n");
  let key = await hmacSha256BytesOf(host, utf8Bytes(sk), utf8Bytes(date));
  for (const part of [region, VOLC_SERVICE, "request"]) {
    key = await hmacSha256BytesOf(host, key, utf8Bytes(part));
  }
  const signature = bytesToHex(await hmacSha256BytesOf(host, key, utf8Bytes(toSign)));
  return {
    xDate,
    contentSha,
    query,
    authorization:
      `HMAC-SHA256 Credential=${ak}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

// ---------------------------------------------------------------------------
// 地址 / 配置
// ---------------------------------------------------------------------------

async function baseUrlOf(host, ref) {
  const fromRef = ref?.baseUrl ?? ref?.base_url ?? ref?.baseURL ?? ref?.base;
  if (typeof fromRef === "string" && fromRef.trim() !== "") return fromRef.trim();
  return cfgString(host, CFG_BASE_URL, MANIFEST_DEFAULT_BASE);
}

function planOfBaseUrl(baseUrl) {
  try {
    const u = new URL(String(baseUrl));
    const path = String(u.pathname || "").replace(/\/+$/, "") + "/";
    if (path.startsWith("/api/coding/")) {
      return { action: "GetCodingPlanUsage", plan: "Coding Plan" };
    }
    if (path.startsWith("/api/plan/")) {
      return { action: "GetAFPUsage", plan: "Agent Plan" };
    }
  } catch {
    // 非法 URL：当作非套餐端点。
  }
  return null;
}

async function regionOf(host, baseUrl) {
  try {
    const hostname = new URL(String(baseUrl)).hostname.toLowerCase();
    const labels = hostname.split(".");
    if (labels.length >= 4 && labels[0] === "ark" && labels[1]) return labels[1];
  } catch {
    // 落配置/默认。
  }
  const cfg = await cfgString(host, CFG_REGION, "");
  return cfg || DEFAULT_REGION;
}

// ---------------------------------------------------------------------------
// 会话存取 / 授权码解析
// ---------------------------------------------------------------------------

async function loadSession(host, accountId) {
  const v = await storeGetJson(host, sessionKey(accountId));
  if (!isPlainObject(v)) return null;
  if (typeof v.accessToken !== "string" || v.accessToken === "") return null;
  return v;
}

async function saveSession(host, session, accountId) {
  if (!host?.store?.set) throw new Error("宿主未提供 host.store，无法保存会话");
  await host.store.set(sessionKey(accountId), session);
}

async function clearPending(host, ctx) {
  if (host?.store?.set) await host.store.set(pendingKeyOf(ctx), null);
}

function sessionFromToken(body, previous, nowMs) {
  const prev = isPlainObject(previous) ? previous : null;
  const expiresIn = numberOf(body.expires_in);
  const ttlSec = expiresIn !== null && expiresIn > 0 ? expiresIn : 3600;
  const refreshToken =
    typeof body.refresh_token === "string" && body.refresh_token !== ""
      ? body.refresh_token
      : (prev?.refreshToken ?? "");
  return {
    schemaVersion: 1,
    clientId: CROSS_DEVICE_CLIENT_ID,
    accessToken: String(body.access_token ?? ""),
    refreshToken,
    idToken: typeof body.id_token === "string" ? body.id_token : (prev?.idToken ?? ""),
    tokenType: String(body.token_type ?? "Bearer"),
    scope: String(body.scope ?? prev?.scope ?? OAUTH_SCOPE),
    expiresAtMs: nowMs + Math.round(ttlSec * 1000),
    generation: prev ? Number(prev.generation ?? 1) + 1 : 1,
    loginAtMs: prev ? Number(prev.loginAtMs ?? nowMs) : nowMs,
    refreshedAtMs: nowMs,
  };
}

function parseCodeBlob(text) {
  const s = String(text ?? "").trim();
  if (s === "") return null;
  if (s.startsWith("{")) {
    const obj = parseJson(s);
    if (isPlainObject(obj)) {
      const nested = isPlainObject(obj.data) ? obj.data : obj;
      const code = String(
        nested.code ?? nested.auth_code ?? nested.authorization_code ?? "",
      ).trim();
      const state = String(nested.state ?? obj.state ?? "").trim();
      if (code !== "") return { code, state };
    }
  }
  let queryText = s;
  const qIdx = s.indexOf("?");
  if (qIdx >= 0) queryText = s.slice(qIdx + 1);
  if (queryText.includes("=")) {
    try {
      const params = new URLSearchParams(queryText);
      const code = String(params.get("code") ?? "").trim();
      const state = String(params.get("state") ?? "").trim();
      if (code !== "") return { code, state };
    } catch {
      // 继续尝试别的形态。
    }
  }
  if (s.includes("#")) {
    const parts = s.split("#");
    const code = String(parts[0] ?? "").trim();
    const state = String(parts[1] ?? "").trim();
    if (code !== "") return { code, state };
  }
  return null;
}

function decodeAuthorizationCode(rawInput) {
  const input = String(rawInput ?? "").trim();
  if (input === "") return { code: "", state: "" };
  // 先试 base64（标准/url-safe，可带或不带 padding，可含空白）。
  const clean = input.replace(/\s+/g, "");
  if (/^[A-Za-z0-9+/_=-]+$/.test(clean)) {
    const bytes = base64UrlToBytes(clean);
    if (bytes && bytes.length > 0) {
      const decoded = bytesToUtf8(bytes);
      const parsed = parseCodeBlob(decoded);
      if (parsed && parsed.code) return parsed;
    }
  }
  const parsed = parseCodeBlob(input);
  if (parsed && parsed.code) return parsed;
  return { code: input, state: "" };
}

// ---------------------------------------------------------------------------
// 登录链（method=code：begin 出授权 URL + 落 PKCE/state；exchangeCode 换 token）
// ---------------------------------------------------------------------------

const LOGIN_MESSAGE =
  "请在任意设备浏览器打开上方链接完成火山 SSO 授权；页面会显示一段 base64 授权码，" +
  "复制后粘贴到下方「授权码」并提交。";

async function authorizeUrlOf(host, state, challenge) {
  const base = await cfgString(host, CFG_AUTHORIZE_URL, `${SIGNIN_BASE_DEFAULT}${AUTHORIZE_PATH}`);
  const params = new URLSearchParams();
  params.set("response_type", "code");
  params.set("client_id", CROSS_DEVICE_CLIENT_ID);
  params.set("redirect_uri", CROSS_DEVICE_REDIRECT_URI);
  params.set("scope", OAUTH_SCOPE);
  params.set("state", state);
  params.set("code_challenge", challenge);
  params.set("code_challenge_method", "S256");
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}${params.toString()}`;
}

async function tokenEndpointOf(host) {
  return cfgString(host, CFG_TOKEN_URL, `${SIGNIN_BASE_DEFAULT}${TOKEN_PATH}`);
}

async function refreshSession(host, session, accountId) {
  if (!session || typeof session.refreshToken !== "string" || session.refreshToken === "") return null;
  const tokenUrl = await tokenEndpointOf(host);
  const form = new URLSearchParams();
  form.set("grant_type", "refresh_token");
  // RFC 6749 §6：refresh 必须用签发该 token 时的 client_id。
  form.set("client_id", String(session.clientId || CROSS_DEVICE_CLIENT_ID));
  form.set("refresh_token", session.refreshToken);
  const r = await host.http.fetch(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form.toString(),
  });
  const status = respStatus(r);
  const body = parseJson(respText(r)) ?? {};
  if (!(status >= 200 && status < 300) || typeof body.error === "string") return null;
  if (typeof body.access_token !== "string" || body.access_token === "") return null;
  const next = sessionFromToken(body, session, nowOf(host));
  await saveSession(host, next, accountId);
  return next;
}

export const loginFlow = {
  method: "code",
  label: "火山方舟 SSO",
  timeoutMs: LOGIN_TTL_MS,
  async begin(hostArg, ctx) {
    const host = resolveHostArg(hostArg);
    const accountId = accountIdOf(ctx);
    const nowMs = nowOf(host);
    const codeVerifier = await randomToken(host, 32);
    const state = await randomToken(host, 16);
    const codeChallenge = await sha256Base64Url(host, codeVerifier);
    const authorizationUrl = await authorizeUrlOf(host, state, codeChallenge);
    const expiresAtMs = nowMs + LOGIN_TTL_MS;
    if (host?.store?.set) {
      await host.store.set(pendingKeyOf(ctx), {
        codeVerifier,
        state,
        createdAtMs: nowMs,
        expiresAtMs,
        accountId,
      });
    }
    return {
      method: "code",
      authorizationUrl,
      userCode: "",
      expiresAtMs,
      message: LOGIN_MESSAGE,
      state: { state, expiresAtMs },
    };
  },
  async exchangeCode(hostArg, ctx, rawCode) {
    const host = resolveHostArg(hostArg);
    const accountId = accountIdOf(ctx);
    const input = String(rawCode ?? "").trim();
    if (input === "") throw new Error("缺少火山 SSO 授权码。");
    const pending = await storeGetJson(host, pendingKeyOf(ctx));
    if (!isPlainObject(pending)) {
      throw new Error("没有待完成的火山 SSO 登录会话，请重新发起登录。");
    }
    const ticketState = ticketOf(ctx);
    const ticketStateValue = String(ticketState?.state ?? "");
    if (ticketStateValue && pending.state && ticketStateValue !== String(pending.state)) {
      throw new Error("火山 SSO 登录会话与当前登录窗口不匹配，请重新发起登录。");
    }
    const ticketExpiresAtMs = Number(ticketState?.expiresAtMs ?? 0);
    const expiresAtMs =
      Number(pending.expiresAtMs) > 0 ? Number(pending.expiresAtMs) : ticketExpiresAtMs;
    const nowMs = nowOf(host);
    if (expiresAtMs > 0 && nowMs > expiresAtMs) {
      await clearPending(host, ctx);
      throw new Error("火山 SSO 登录窗口已过期，请重新发起登录。");
    }
    const decoded = decodeAuthorizationCode(input);
    if (decoded.code === "") throw new Error("缺少火山 SSO 授权码。");
    const expectedState = ticketStateValue || String(pending.state ?? "");
    if (decoded.state && expectedState && decoded.state !== expectedState) {
      throw new Error(
        "火山 SSO 授权码的 state 与本次登录不匹配（CSRF），请粘贴当前这次登录页面显示的授权码。",
      );
    }
    const tokenUrl = await tokenEndpointOf(host);
    const form = new URLSearchParams();
    form.set("grant_type", "authorization_code");
    form.set("client_id", CROSS_DEVICE_CLIENT_ID);
    form.set("code", decoded.code);
    form.set("code_verifier", String(pending.codeVerifier ?? ""));
    form.set("redirect_uri", CROSS_DEVICE_REDIRECT_URI);
    const r = await host.http.fetch(tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    });
    const status = respStatus(r);
    const text = respText(r);
    const body = parseJson(text) ?? {};
    if (!(status >= 200 && status < 300) || typeof body.error === "string") {
      const errCode = String(body.error ?? `HTTP ${status}`);
      const desc = String(body.error_description ?? body.message ?? "").slice(0, 200);
      throw new Error(`火山 SSO 换取令牌失败（${errCode}）：${desc || text.slice(0, 200)}`);
    }
    if (typeof body.access_token !== "string" || body.access_token === "") {
      throw new Error("火山 SSO 令牌响应里没有 access_token。");
    }
    const session = sessionFromToken(body, null, nowMs);
    await saveSession(host, session, accountId);
    await clearPending(host, ctx);
    return {
      ok: true,
      message: "火山 SSO 登录完成。",
      credentialId: sessionKey(accountId),
      accountId,
    };
  },
  async commit(hostArg, ctx, session) {
    const host = resolveHostArg(hostArg);
    const accountId = accountIdOf(ctx);
    if (!isPlainObject(session) || typeof session.accessToken !== "string" || session.accessToken === "") {
      throw new Error("登录结果里没有可保存的会话。");
    }
    await saveSession(
      host,
      { ...session, clientId: session.clientId || CROSS_DEVICE_CLIENT_ID },
      accountId,
    );
    return sessionKey(accountId);
  },
};

// ---------------------------------------------------------------------------
// credential：test 报会话状态，refresh 用 refresh_token 换新令牌
// ---------------------------------------------------------------------------

export const credential = {
  async test(accountRef) {
    const host = currentHost();
    const accountId = accountIdOf(accountRef);
    const session = await loadSession(host, accountId);
    if (!session) return { ok: false, message: "未登录火山方舟（没有 OAuth 会话）", generation: 0 };
    const generation = Number(session.generation ?? 1);
    if (Number(session.expiresAtMs) > 0 && Number(session.expiresAtMs) <= nowOf(host)) {
      return { ok: false, message: "火山 SSO 会话已过期，需要刷新或重新登录", generation };
    }
    return { ok: true, message: `火山 SSO 会话可用（第 ${generation} 代）`, generation };
  },
  async refresh(accountRef) {
    const host = currentHost();
    const accountId = accountIdOf(accountRef);
    const session = await loadSession(host, accountId);
    if (!session) return { ok: false, message: "没有火山 SSO 会话，需要先登录", generation: 0 };
    const generation = Number(session.generation ?? 1);
    if (typeof session.refreshToken !== "string" || session.refreshToken === "") {
      return { ok: false, message: "会话里没有 refresh_token，无法刷新", generation };
    }
    try {
      const next = await refreshSession(host, session, accountId);
      if (!next) return { ok: false, message: "刷新火山 SSO 会话失败，需要重新登录", generation };
      return { ok: true, message: `火山 SSO 会话已刷新（第 ${next.generation} 代）`, generation: next.generation };
    } catch (e) {
      return { ok: false, message: `刷新火山 SSO 会话失败：${describeThrow(e)}`, generation };
    }
  },
};

// ---------------------------------------------------------------------------
// forward / forwardStream：OpenAI 兼容 /chat/completions（Bearer API Key）
// ---------------------------------------------------------------------------

async function apiKeyOf(host, accountId) {
  const fromStore = secretText(await storeGetJson(host, apiKeyKey(accountId)));
  if (fromStore !== "") return fromStore;
  return cfgString(host, CFG_API_KEY, "");
}

function openAIMessagesFromInput(input) {
  const out = [];
  for (const m of input) {
    if (!isPlainObject(m)) continue;
    let role = String(m.Role ?? m.role ?? "user").toLowerCase();
    if (role === "developer") role = "system";
    const parts = Array.isArray(m.Parts) ? m.Parts : Array.isArray(m.parts) ? m.parts : [];
    const texts = [];
    for (const p of parts) {
      if (!isPlainObject(p)) continue;
      const kind = String(p.Kind ?? p.kind ?? "text").toLowerCase();
      if (kind === "text" || kind === "thinking") texts.push(String(p.Text ?? p.text ?? ""));
    }
    out.push({ role, content: texts.join("") });
  }
  return out;
}

function openAIToolsFromIR(tools) {
  const out = [];
  for (const t of tools) {
    if (!isPlainObject(t)) continue;
    const name = String(t.Name ?? t.name ?? "").trim();
    if (name === "") continue;
    const fn = { name };
    const desc = t.Description ?? t.description;
    if (typeof desc === "string" && desc !== "") fn.description = desc;
    let schema = t.Schema ?? t.schema ?? t.parameters;
    if (typeof schema === "string") schema = parseJson(schema);
    fn.parameters = isPlainObject(schema) ? schema : { type: "object", properties: {} };
    out.push({ type: "function", function: fn });
  }
  return out;
}

function buildChatBody(req) {
  const body = isPlainObject(req?.body) ? { ...req.body } : {};
  if (typeof req?.model === "string" && req.model !== "") body.model = req.model;
  if (!Array.isArray(body.messages)) {
    const messages = [];
    const callerMessages = Array.isArray(req?.messages) ? req.messages : [];
    const hasSystem = callerMessages.some(
      (m) => isPlainObject(m) && String(m.role ?? "").toLowerCase() === "system",
    );
    if (typeof req?.system === "string" && req.system.trim() !== "" && !hasSystem) {
      messages.push({ role: "system", content: req.system });
    }
    if (callerMessages.length > 0) {
      messages.push(...callerMessages);
    } else if (Array.isArray(req?.input)) {
      messages.push(...openAIMessagesFromInput(req.input));
    }
    body.messages = messages;
  }
  if (body.tools === undefined && Array.isArray(req?.tools) && req.tools.length > 0) {
    const tools = openAIToolsFromIR(req.tools);
    if (tools.length > 0) body.tools = tools;
  }
  if (body.max_tokens === undefined) {
    const maxTokens = numberOf(req?.maxTokens);
    if (maxTokens !== null && maxTokens > 0) body.max_tokens = Math.round(maxTokens);
  }
  if (body.temperature === undefined && typeof req?.temperature === "number") {
    body.temperature = req.temperature;
  }
  if (body.top_p === undefined && typeof req?.topP === "number") {
    body.top_p = req.topP;
  }
  if (body.stop === undefined && Array.isArray(req?.stop) && req.stop.length > 0) {
    body.stop = req.stop;
  }
  body.stream = Boolean(req?.stream ?? body.stream ?? false);
  return body;
}

function rejectionOf(status, text) {
  const obj = parseJson(text);
  let message = "";
  let code = "";
  if (isPlainObject(obj)) {
    const err = isPlainObject(obj.error) ? obj.error : obj;
    if (typeof err.message === "string") message = err.message;
    if (typeof err.code === "string" || typeof err.code === "number") code = String(err.code);
    if (message === "" && typeof obj.message === "string") message = obj.message;
  } else {
    message = String(text ?? "").trim().slice(0, 300);
  }
  if (message === "") message = `火山方舟返回 HTTP ${status}`;
  const out = { status, message: message.slice(0, 500) };
  if (code !== "") out.businessCode = code;
  return out;
}

function normalizeStop(reason) {
  switch (String(reason ?? "").toLowerCase()) {
    case "stop":
    case "end_turn":
      return "stop";
    case "length":
    case "max_tokens":
      return "length";
    case "tool_calls":
    case "function_call":
    case "tool_use":
      return "tool";
    case "content_filter":
    case "refusal":
      return "filter";
    default:
      return reason ? "stop" : "";
  }
}

function irUsageOf(u) {
  if (!isPlainObject(u)) return null;
  const input = numberOf(u.prompt_tokens) ?? numberOf(u.input_tokens) ?? 0;
  const output = numberOf(u.completion_tokens) ?? numberOf(u.output_tokens) ?? 0;
  const cacheRead = numberOf(u.prompt_tokens_details?.cached_tokens) ?? 0;
  const reasoning = numberOf(u.completion_tokens_details?.reasoning_tokens) ?? 0;
  if (input === 0 && output === 0 && cacheRead === 0 && reasoning === 0) return null;
  return {
    Input: Math.round(input),
    Output: Math.round(output),
    CacheRead: Math.round(cacheRead),
    CacheWrite: 0,
    Reasoning: Math.round(reasoning),
  };
}

function newStreamState() {
  return { started: false, stopSent: false, stop: "", tools: {} };
}

function translateOpenAIChunk(host, state, req, chunk, emit) {
  if (!isPlainObject(chunk)) return;
  if (!state.started) {
    state.started = true;
    emit({
      Kind: K_START,
      MsgID: String(chunk.id ?? ""),
      Model: String(chunk.model ?? req?.model ?? ""),
    });
  }
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  for (const choice of choices) {
    if (!isPlainObject(choice)) continue;
    const delta = isPlainObject(choice.delta)
      ? choice.delta
      : isPlainObject(choice.message)
        ? choice.message
        : null;
    if (delta) {
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === "string" && reasoning !== "") {
        emit({ Kind: K_THINK, Text: reasoning });
      }
      if (typeof delta.content === "string" && delta.content !== "") {
        emit({ Kind: K_TEXT, Text: delta.content });
      }
      const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
      for (let j = 0; j < toolCalls.length; j++) {
        const tc = toolCalls[j];
        if (!isPlainObject(tc)) continue;
        const idx = tc.index !== undefined && Number.isFinite(Number(tc.index)) ? Number(tc.index) : j;
        const fn = isPlainObject(tc.function) ? tc.function : {};
        let slot = state.tools[idx];
        if (!slot) {
          slot = { id: String(tc.id ?? `call_${idx}`), name: String(fn.name ?? ""), started: false };
          state.tools[idx] = slot;
        }
        if (tc.id) slot.id = String(tc.id);
        if (typeof fn.name === "string" && fn.name !== "") slot.name = fn.name;
        if (!slot.started && (slot.name !== "" || fn.arguments !== undefined)) {
          slot.started = true;
          emit({ Kind: K_TOOL_START, ID: slot.id, Name: slot.name });
        }
        if (typeof fn.arguments === "string" && fn.arguments !== "") {
          emit({ Kind: K_TOOL_ARGS, ID: slot.id, Name: slot.name, Text: fn.arguments });
        }
      }
    }
    const fr = choice.finish_reason;
    if (fr) {
      const stop = normalizeStop(fr);
      if (stop !== "" && !state.stopSent) {
        state.stopSent = true;
        state.stop = stop;
        emit({ Kind: K_STOP, Stop: stop });
      }
    }
  }
  const usage = irUsageOf(chunk.usage);
  if (usage) emit({ Kind: K_USAGE, Usage: usage });
}

function translateFrameText(host, state, req, frameText, emit) {
  const payload = String(frameText ?? "").trim();
  if (payload === "" || payload === "[DONE]") return;
  const chunk = parseJson(payload);
  if (!isPlainObject(chunk)) return;
  translateOpenAIChunk(host, state, req, chunk, emit);
}

function feedSseText(host, state, req, text, emit) {
  const lines = String(text ?? "").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (trimmed.startsWith(":")) continue;
    let payload = trimmed;
    if (payload.startsWith("data:")) {
      payload = payload.slice(5);
      if (payload.startsWith(" ")) payload = payload.slice(1);
    } else if (
      payload.startsWith("event:") ||
      payload.startsWith("id:") ||
      payload.startsWith("retry:")
    ) {
      continue;
    }
    translateFrameText(host, state, req, payload, emit);
  }
}

let streamReqRef = null;
let streamState = null;

export function forwardStream(req, frame, emit) {
  const emitFn = typeof emit === "function" ? emit : null;
  if (!emitFn) return;
  const host = currentHost();
  if (streamReqRef !== req) {
    streamReqRef = req;
    streamState = newStreamState();
  }
  translateFrameText(host, streamState, req, frame, emitFn);
}

export function onStreamEnd(req, emit) {
  const emitFn = typeof emit === "function" ? emit : null;
  if (streamReqRef !== req || !streamState) return;
  const st = streamState;
  streamReqRef = null;
  streamState = null;
  if (emitFn && st.started && !st.stopSent) {
    emitFn({ Kind: K_STOP, Stop: st.stop || "stop" });
  }
}

export async function forward(req, emit) {
  const host = currentHost();
  if (!host?.http?.fetch) throw new Error("宿主未提供 host.http.fetch，无法转发");
  const emitFn = typeof emit === "function" ? emit : null;
  const accountId = accountIdOf(req);
  const apiKey = await apiKeyOf(host, accountId);
  if (apiKey === "") {
    throw new Error("没有配置火山方舟 API Key（推理 Key），请在账号的推理 Key 里填写。");
  }
  const baseUrl = await baseUrlOf(host, req);
  const url = `${trimSlash(baseUrl)}/chat/completions`;
  const body = buildChatBody(req);
  const bodyText = JSON.stringify(body);
  const res = await host.http.fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: body.stream ? "text/event-stream" : "application/json",
      Authorization: `Bearer ${apiKey}`,
      "User-Agent": USER_AGENT,
    },
    body: bodyText,
  });
  const status = respStatus(res);
  const text = respText(res);
  if (!(status >= 200 && status < 300)) {
    const rejection = rejectionOf(status, text);
    if (emitFn) {
      emitFn({
        Kind: K_ERROR,
        Text: rejection.message,
        Code: rejection.businessCode ? String(rejection.businessCode) : "",
        Status: status,
      });
    }
    return { status, upstreamError: rejection };
  }
  if (emitFn) {
    const state = newStreamState();
    const trimmed = text.trim();
    if (body.stream || trimmed.startsWith("data:")) {
      feedSseText(host, state, req, text, emitFn);
      if (state.started && !state.stopSent) {
        state.stopSent = true;
        emitFn({ Kind: K_STOP, Stop: "stop" });
      }
    } else {
      const obj = parseJson(text);
      if (isPlainObject(obj)) translateOpenAIChunk(host, state, req, obj, emitFn);
    }
  }
  return { status };
}

// ---------------------------------------------------------------------------
// quotaProbe：控制面 AK/SK V4 签名查询套餐窗口（GetAFPUsage / GetCodingPlanUsage）
// ---------------------------------------------------------------------------

function makeProbe(state, message, extra = {}) {
  return {
    state,
    views: extra.views ?? [],
    recoverAt: extra.recoverAt ?? null,
    message,
  };
}

function windowSpec(level) {
  switch (String(level ?? "").trim().toLowerCase()) {
    case "session":
      return { label: "5 小时", kind: "interval", order: 0 };
    case "weekly":
      return { label: "本周", kind: "weekly", order: 1 };
    case "monthly":
      return { label: "本月", kind: "monthly", order: 2 };
    default:
      return null;
  }
}

function clampRemaining(usedPercent) {
  return Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
}

function timeToMs(v) {
  if (typeof v === "string" && v.trim() !== "") {
    const t = Date.parse(v.trim());
    if (Number.isFinite(t)) return t;
  }
  const n = numberOf(v);
  if (n === null || n <= 0) return 0;
  return n > 1e11 ? Math.round(n) : Math.round(n * 1000);
}

function codingPlanWindows(result) {
  const r = isPlainObject(result) ? result : {};
  const list = Array.isArray(r.QuotaUsage) ? r.QuotaUsage : [];
  const collected = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const spec = windowSpec(item.Level);
    if (!spec) continue;
    const used = numberOf(item.Percent);
    if (used === null) continue;
    collected.push({
      order: spec.order,
      label: spec.label,
      kind: spec.kind,
      remainingPercent: clampRemaining(used),
      resetsAt: timeToMs(item.ResetTimestamp),
    });
  }
  collected.sort((a, b) => a.order - b.order);
  return collected.map(({ order: _order, ...w }) => w);
}

function afpWindows(result) {
  const r = isPlainObject(result) ? result : {};
  const buckets = [
    ["session", r.AFPFiveHour],
    ["weekly", r.AFPWeekly],
    ["monthly", r.AFPMonthly],
  ];
  const out = [];
  for (const [level, b] of buckets) {
    if (!isPlainObject(b)) continue;
    const spec = windowSpec(level);
    let used = numberOf(b.Percent);
    if (used === null) {
      const n = numberOf(b.Used);
      let of = numberOf(b.Quota);
      if (of === null) of = numberOf(b.Total);
      if (n === null || of === null || of <= 0) continue;
      used = (n / of) * 100;
    }
    let reset = b.ResetTime;
    if (reset === undefined || reset === null || reset === "") reset = b.ResetTimestamp;
    out.push({
      label: spec.label,
      kind: spec.kind,
      remainingPercent: clampRemaining(used),
      resetsAt: timeToMs(reset),
    });
  }
  return out;
}

function isKeyErrorCode(code) {
  const c = String(code ?? "").toLowerCase();
  for (const w of ["accesskey", "signature", "accessdenied", "unauthorized", "forbidden", "credential", "authfailure"]) {
    if (c.includes(w)) return true;
  }
  return false;
}

function isThrottleCode(code) {
  const c = String(code ?? "").toLowerCase();
  for (const w of ["throttl", "ratelimit", "rate_limit", "toomanyrequests", "limit"]) {
    if (c.includes(w)) return true;
  }
  return false;
}
export async function quotaProbe(accountRef) {
  const host = currentHost();
  const accountId = accountIdOf(accountRef);
  const upstreamId = String(accountRef?.platform ?? accountRef?.upstreamId ?? accountId);
  if (!host) {
    return makeProbe("unknown", "宿主未绑定 host，无法查询火山方舟额度");
  }
  try {
    let accessKey = secretText(await storeGetJson(host, accessKeyKey(accountId)));
    if (accessKey === "") accessKey = await cfgString(host, CFG_ACCESS_KEY, "");
    let secretKey = secretText(await storeGetJson(host, secretKeyKey(accountId)));
    if (secretKey === "") secretKey = await cfgString(host, CFG_SECRET_KEY, "");
    if (accessKey === "" || secretKey === "") {
      return makeProbe(
        "missing",
        "没有配置火山方舟 AccessKey ID / SecretAccessKey（控制面额度查询需要 AK/SK，推理 API Key 调不动）。",
      );
    }
    const baseUrl = await baseUrlOf(host, accountRef);
    const plan = planOfBaseUrl(baseUrl);
    if (!plan) {
      return makeProbe(
        "unknown",
        "当前平台地址不是火山方舟套餐端点（/api/plan/v3 或 /api/coding/v3），按量付费账号没有套餐额度可查。",
      );
    }
    const region = await regionOf(host, baseUrl);
    const openapiUrl = await cfgString(host, CFG_OPENAPI_URL, OPENAPI_URL_DEFAULT);
    const nowMs = nowOf(host);
    const bodyText = "{}";
    const signed = await volcAuthorization(host, accessKey, secretKey, region, plan.action, bodyText, nowMs);
    const url = `${trimSlash(openapiUrl)}/?${signed.query}`;
    const res = await host.http.fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Date": signed.xDate,
        "X-Content-Sha256": signed.contentSha,
        Authorization: signed.authorization,
      },
      body: bodyText,
    });
    const status = respStatus(res);
    const text = respText(res);
    const parsed = parseJson(text);
    if (status === 429) {
      const retryMs = retryAfterMs(res?.headers);
      return makeProbe("rate_limited", "火山方舟控制面被限流（HTTP 429）。", {
        recoverAt: retryMs === null ? null : nowMs + retryMs,
      });
    }
    const apiErr = parsed?.ResponseMetadata?.Error;
    if (isPlainObject(apiErr)) {
      const code = String(apiErr.Code ?? "");
      const message = String(apiErr.Message ?? "");
      if (status === 401 || status === 403 || isKeyErrorCode(code)) {
        return makeProbe(
          "unauthorized",
          `火山方舟控制面拒绝了 AccessKey（${code || `HTTP ${status}`}）：${message || "请检查 AK/SK 与 IAM 权限"}。`,
        );
      }
      if (isThrottleCode(code)) {
        const retryMs = retryAfterMs(res?.headers);
        return makeProbe("rate_limited", `火山方舟控制面限流（${code}）：${message}`, {
          recoverAt: retryMs === null ? null : nowMs + retryMs,
        });
      }
      return makeProbe("unknown", `火山方舟控制面返回错误（${code || `HTTP ${status}`}）：${message}`);
    }
    if (status === 401 || status === 403) {
      return makeProbe("unauthorized", `火山方舟控制面鉴权失败（HTTP ${status}），请检查 AK/SK。`);
    }
    if (!(status >= 200 && status < 300)) {
      return makeProbe("unknown", `火山方舟控制面答了 HTTP ${status}。`);
    }
    const result = parsed?.Result;
    const windows = plan.action === "GetAFPUsage" ? afpWindows(result) : codingPlanWindows(result);
    if (windows.length === 0) {
      return makeProbe(
        "missing",
        `火山方舟账号没有生效的 ${plan.plan} 订阅（或额度接口未返回窗口）。`,
      );
    }
    return makeProbe("ok", `火山方舟 ${plan.plan} 额度已取到（${windows.length} 窗）。`, {
      views: [{ upstreamId, accountId, tokenPlan: { windows } }],
    });
  } catch (e) {
    const message = `查询火山方舟额度时抛出异常：${describeThrow(e)}`;
    try {
      host.log?.warn?.(`[volcengine-ark] quotaProbe ${accountId}: ${message}`);
    } catch {
      // 日志失败不影响返回。
    }
    return makeProbe("unknown", message);
  }
}
