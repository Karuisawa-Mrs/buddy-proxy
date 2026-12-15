// flush held 三缺口六帧序回归（node 直跑：node plugins/zcode/flush-held-test.mjs）。
// 钉住审查结论 c2edc2e 的三条缺口：message_stop 补 flush、流结束 onStreamEnd
// 收尾、error/业务拒绝帧前 flush。对照 TS rewrite-answer.ts 的 flushHeld 三触发
//（content_block_stop/message_delta/message_stop :146）与 finish 的 emit 后 flush。
import { forwardStream, onStreamEnd } from "./index.js";

globalThis.host = {
  log: { warn: (...a) => console.log("  [warn]", ...a) },
  store: { get: async () => null, set: async () => {} },
  config: { get: async () => "" },
  now: () => Date.now(),
  uuid: () => "00000000-0000-0000-0000-000000000000",
  http: { fetch: async () => { throw new Error("unused"); } },
};

// 文本重构（同六帧序口径）：D1 前导文本、D2 标记首片、D3 标记尾片。
const D1 = "开场白，";
const D2 = '::code-comment{file="a.ts" start="1" end="2" title="尾巴" body="正文"';
const D3 = "} 收尾";
const HELD = "} 收尾"; // 未闭合标记的 held 尾巴原文
const BLOCKQUOTE = "> **尾巴**\n>\n> 正文\n>\n> `a.ts:1-2` 收尾"; // 完整 directive 的 blockquote + 尾随文本（无额外 \n\n）

const start = (id) => JSON.stringify({ type: "message_start", message: { id, model: "glm-5.3" } });
const blockStart = (i) => JSON.stringify({ type: "content_block_start", index: i, content_block: { type: "text", text: "" } });
const delta = (i, text) => JSON.stringify({ type: "content_block_delta", index: i, delta: { type: "text_delta", text } });
const blockStop = (i) => JSON.stringify({ type: "content_block_stop", index: i });
const msgDelta = () => JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 1, output_tokens: 1 } });
const msgStop = () => JSON.stringify({ type: "message_stop" });
const errFrame = () => JSON.stringify({ type: "error", error: { message: "boom", type: "api_error" } });
const bizFrame = () => JSON.stringify({ code: 1005, msg: "quota exhausted" });

function run(seq, { endSignal = false } = {}) {
  const req = { model: "glm-5.3" };
  const out = [];
  const emit = (e) => out.push(e);
  for (const f of seq) forwardStream(req, f, emit);
  if (endSignal) onStreamEnd(req, emit);
  return out;
}
const texts = (out) => out.filter((e) => e.Kind === 1).map((e) => e.Text);
const kinds = (out) => out.map((e) => e.Kind);
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} :: ${detail}`); }
}

// a 正常三分片 + CSTOP：held 在 content_block_stop 前以 text_delta 形式出（既有口径不回归）
{
  const out = run([start("a"), blockStart(0), delta(0, D1), delta(0, D2), delta(0, D3), blockStop(0), msgDelta(), msgStop()]);
  check("a 三分片+CSTOP", texts(out).join("") === D1 + BLOCKQUOTE && kinds(out).includes(1) && kinds(out).indexOf(1) < kinds(out).indexOf(10), JSON.stringify(out));
}
// b 纯 EOF 截断（D1,D2 后直接 EOF）：须由宿主 onStreamEnd 补出 held（未闭合标记原文尾巴）
{
  const out = run([start("b"), blockStart(0), delta(0, D1), delta(0, D2)], { endSignal: true });
  check("b EOF截断+onStreamEnd", texts(out).join("") === D1 + D2, JSON.stringify(out));
}
// b2 无结束信号直接 EOF：held 不出（钉住修复前行为，证明 b 的补出确由结束信号面驱动）
{
  const out = run([start("b2"), blockStart(0), delta(0, D1), delta(0, D2)]);
  check("b2 无信号EOF不补", texts(out).join("") === D1, JSON.stringify(out));
}
// c 标记未闭合直接 MDELTA：held 先于 KStop 出
{
  const out = run([start("c"), blockStart(0), delta(0, D1), delta(0, D2), msgDelta()]);
  const ks = kinds(out);
  check("c 未闭合+MDELTA", texts(out).join("") === D1 + D2 && ks.lastIndexOf(1) < ks.indexOf(10), JSON.stringify(out));
}
// d 业务错误帧混入 held 期间：BIZ 后 D2/D3 仍成卡（held 在 KError 前）
{
  const out = run([start("d"), blockStart(0), delta(0, D1), delta(0, D2), bizFrame(), delta(0, D3), blockStop(0), msgDelta()]);
  const ks = kinds(out);
  // 业务帧前先 flush：未闭合标记原文在 KError 前出，flush 后重写器清空，D3 只作普通文本；
  // KError 不挡后续 D3/MDELTA 的翻译（这正是修复语义——原文先行、错误居中、后续照常）。
  check("d BIZ混入held期", texts(out).join("") === D1 + D2 + D3 && ks.indexOf(1) < ks.indexOf(12) && ks.lastIndexOf(1) === ks.length - 3 && ks.includes(12), JSON.stringify(out));
}
// e 无 MDELTA 直接 MSTOP：held 须在 message_stop 补出（held 在 KStop 前不成立——无 KStop 时 held 由 MSTOP 触发本身）
{
  const out = run([start("e"), blockStart(0), delta(0, D1), delta(0, D2), msgStop()]);
  check("e 无MDELTA+MSTOP", texts(out).join("") === D1 + D2, JSON.stringify(out));
}
// f error 帧在 held 期间：held 须先于 KError 出
{
  const out = run([start("f"), blockStart(0), delta(0, D1), delta(0, D2), errFrame()]);
  const ks = kinds(out);
  check("f error帧held期", texts(out).join("") === D1 + D2 && ks.lastIndexOf(1) < ks.indexOf(12) && ks.includes(12), JSON.stringify(out));
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
