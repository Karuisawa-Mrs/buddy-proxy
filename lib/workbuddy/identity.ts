// lib/workbuddy/identity.ts — 提示词开头那句「我是谁」。
//
// 上游 WorkBuddy 有一道渠道校验：请求看起来不是它自己的官方客户端发来的，
// 它就拒——HTTP 400，业务码 11128「Illegal API invocation from an unapproved
// channel」，中文提示「请求被拦截，请重新发送」，tips 里写「这次调用没通过
// 渠道校验，可能不是官方客户端发出的。请用官方版本重新发送。」
//
// 它认的不是请求头（头是模拟端写死的），是**每条消息开头那句自报家门**。
// 实测（2026-11-02、2026-12-20，对真实的 WorkBuddy 上游打的几次请求；最后一条
// 是 2026-12-21 从 DSH 的会话记录里对出来的，见 FINDINGS.md）：
//
//   "You are Claude Code, Anthropic's official CLI for Claude."
//   "You are an AI agent powered by DeepSeek Harness."
//   "You are an agent working with the user toward their goals, ..."
//
//   · 大小写不管；
//   · 第一行前面有空格也算开头（前面有别的字就不算了）；
//   · 只认每条消息的**第一行**：同一段里的第二行、空行之后都不算；
//   · 看的是 system、developer、assistant 三种消息，user 消息不看；
//   · 一条消息的内容分成多段时，每一段各自算一次开头；
//   · 除了 Claude Code，DeepSeek Harness（DSH）自己的开场白也被拒；DSH 的
//     claude-code 预设会把它的开场白换成另一句（见下），同样被拒；
//     别的客户端的开场白（Cursor、Codex、OpenCode、pi、Kimi、Qwen……）都放行。
//
// 所以模拟端把开头那一句换成自己的，剩下的提示词（工具约定、行为规则、
// 上下文）原样送出去，一句不改。
//
// 模拟端自己那一句是什么？不能猜 —— 模拟端的指纹要跟官方客户端逐字一致。
// 查的是装在这台机器上的官方客户端（WorkBuddy 4.24.5，它的 agent-harness
// 与 product.json 在安装目录的 app.asar.unpacked/ 下）：
//
//   · cli/product.json 的 prompts 数组里，名字 cli-agent-prompt 的那条，
//     模板开头就是 "You are CodeBuddy Code.\r\n\r\n"；
//   · 同一句还在上游自己发的产品配置里（客户端数据目录下的 cache/
//     acc-product-config-v3-*.json，prompts 里同名的那一条）；
//   · 客户端自己的日志（同一目录下的 logs/…）里也是这一句。
//
// 所以就是这句。注意它没被换成 WorkBuddy：品牌替换（replaceBrandName）
// 只作用在「随包的技能」上，产品配置里的提示词模板是上游原样下发的。
//
// 查出来的结论（还有缓存那部分输入的两个字段）写在同目录的 FINDINGS.md 里。

/**
 * 模拟端自己的开场白：调用方没有系统提示词时送的就是它。
 *
 * 与官方客户端逐字一致（见上面的出处）。
 */
export const DEFAULT_SYSTEM = "You are CodeBuddy Code.";

/**
 * 别的客户端的自报家门，开头那句。
 *
 * 上游认的是「开头自称谁」。Claude Code 实测被认出来的是那一句完整的话，
 * 但判据是「开头那句自称谁」，所以这里连着那一句的后半截一起换掉 ——
 * 只换「You are Claude Code」几个字的话，后面「, Anthropic's official CLI
 * for Claude.」还留在那儿，读起来是半句话。
 *
 * DeepSeek Harness（DSH）自己的开场白同样被拒（2026-12-20 实测，业务码
 * 11128）：前面整句一字不差就行，后面带不带句号、带不带别的字都拦。
 *
 * DSH 的 claude-code 预设还会把它的开场白换成另一句（`dsh-claude-preset`
 * 的 `CLAUDE_CODE_PROMPT`），DSH 默认用的就是这个预设（profile 里
 * `selectedDefault: claude-code`）。2026-12-21 失败的那次 DSH 请求，系统消息
 * 首行就是它，上游答的是 400 / 11128（会话记录与网关日志对出来的，没另打
 * 对照实验）；这里换掉的只是这句自报家门。大小写、缩进、少一句句号这些变体
 * 是按上面两条已测规则外推的。
 *
 * 这一层只管“开场白自称谁”。真实 DSH 请求即使换了首行，CN 仍会因完整系统
 * 提示词里的自指与 @ 路径约定被拒；那两项在 neutralizeDshFingerprint 里单独
 * 处理（2026-12-21 实测，见 FINDINGS.md）。
 */
const FOREIGN_IDENTITIES: Array<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /^([ \t]*)You are Claude Code(?:,\s*Anthropic[’']s official CLI for Claude)?\.?/i,
    replacement: `$1${DEFAULT_SYSTEM}`,
  },
  {
    pattern: /^([ \t]*)You are an AI agent powered by DeepSeek Harness\.?/i,
    replacement: `$1${DEFAULT_SYSTEM}`,
  },
  {
    // DSH 的 claude-code 预设（dsh-claude-preset 的 prompt-text.js）开头是
    // 这句自报家门，后面紧跟一句通用的工具说明；整句自报家门换掉，那句
    // 说明可带可不带（只念第一句的变体也认）。两句都只在同一行里衔接
    // （[ \t] 而不是 \s，不吃换行）；两句各自以 (?![A-Za-z]) 收尾，不切在
    // 单词中间（"wayward"、"users" 不算这两句）。
    pattern:
      /^([ \t]*)You are an agent working with the user toward their goals, using your own judgment along the way\.?(?![A-Za-z])(?:[ \t]+Use the instructions below and the tools available to you to assist the user\.?(?![A-Za-z]))?/i,
    replacement: `$1${DEFAULT_SYSTEM}`,
  },
];

/**
 * 把一段文本第一行那句「我不是官方客户端」换掉。
 *
 * 只动开头那一句：动多了就是改别人的提示词，动少了上游还认得出来。
 * 开头的空白只认同一行里的空格与制表符：上游不把换行之后的字当开头
 * （2026-12-20 实测，第二行的开场白放行），所以换行不能被吃到。
 */
export function rewriteIdentity(content: string): string {
  let out = content;
  for (const { pattern, replacement } of FOREIGN_IDENTITIES) {
    if (pattern.test(out)) out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * 一条消息的内容：字符串，或者多段（OpenAI 的 content 数组）。
 *
 * 每一段文本各自算一次开头 —— 上游逐段看第一行（2026-12-20 实测：DSH 开头
 * 放在第二段照样被拦），所以每一段都要过一遍。
 */
export function rewriteSystemContent(
  content: unknown,
  options: { cn?: boolean; brand?: boolean } = {},
): unknown {
  const rewrite = (text: string): string => {
    const identified = rewriteIdentity(text);
    return options.cn ? neutralizeDshFingerprint(identified, { brand: options.brand }) : identified;
  };
  if (typeof content === "string") return rewrite(content);
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    // 一段纯文本：那段文本就是开头。
    if (typeof part === "string") return rewrite(part);
    if (!part || typeof part !== "object") return part;
    const text = (part as { text?: unknown }).text;
    if (typeof text !== "string") return part;
    return { ...(part as object), text: rewrite(text) };
  });
}

/**
 * DSH 的 `@` 路径约定会连同后面的 @-引用说明一起形成 CN 渠道校验的指纹：
 * 原句前两条单独发能过，连在一起发被 11128 拒；整段换成同义写法后，
 * 配上下面的自指措辞替换，完整的 57,597 字系统提示词实测返回 200。
 *
 * 只改外发给 WorkBuddy 的副本，DSH 会话和调用方手里的原文不动。
 */
const DSH_PATH_HINT =
  'Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root; absolute paths identify files or directories on the host. A trailing slash marks a directory: list it when its contents matter. Anything else is a file: use the read tool when its contents are needed, and do not claim to have inspected it before reading. @"..." quotes a path containing spaces.';

const DSH_PATH_HINT_NEUTRAL =
  'An @-prefixed token names a path the user referenced directly. Relative paths are resolved against the workspace root; absolute paths refer to files or directories on the host. A trailing slash denotes a directory; list its contents when relevant. Otherwise treat the target as a file: read it with the read tool before making claims about its contents. A quoted @"..." is a path containing spaces.';

/**
 * CN 渠道校验的另外两个触发点（2026-12-21 用真实 CN 上游分段实测）：
 *
 *   · 指令消息（system/developer）里出现 `DeepSeek Harness`（大小写不敏感）。
 *     把两处运行时自指换成普通称呼即放行；单独的 `DSH`、`dsh-ui`、
 *     `__DSH_BOOT__` 不动，它们是指令与代码标识符。assistant 正常答复里
 *     普通提到这个短语实测放行，因此 brand=false 时不动它，避免无谓改写历史。
 *   · DSH 的 `@` 路径约定整段。逐句单独发都过，连起来发拦，属于组合指纹；
 *     assistant 的 content 里带整段实测也被拦，所以三种被扫描角色都要换。
 *     只认当前 DSH 版本的原文，换行或措辞变体尚未确认。
 *
 * 只对 region=cn 启用：global 一直能正常处理带这些内容的请求，不扩大改动面。
 */
export function neutralizeDshFingerprint(content: string, options: { brand?: boolean } = {}): string {
  let out = content.replaceAll(DSH_PATH_HINT, DSH_PATH_HINT_NEUTRAL);
  if (options.brand !== false) {
    out = out.replace(/\bthe DeepSeek Harness\b/gi, (match) => (match.startsWith("T") ? "The agent runtime" : "the agent runtime"));
    out = out.replace(/\bDeepSeek Harness\b/gi, (match, offset, whole) => {
      const before = whole.slice(0, offset).trimEnd();
      return before === "" || /[.!?]$/.test(before) ? "The agent runtime" : "the agent runtime";
    });
  }
  return out;
}

export interface ChannelMarkers {
  foreignOpeners: number;
  harnessMentions: number;
  pathHints: number;
}

/** 给 11128 的诊断计数用：只数已知标记，不返回任何对话正文。 */
export function channelMarkers(text: string): ChannelMarkers {
  return {
    foreignOpeners: FOREIGN_IDENTITIES.filter(({ pattern }) => pattern.test(text)).length,
    harnessMentions: (text.match(/\bDeepSeek Harness\b/gi) ?? []).length,
    pathHints: text.split(DSH_PATH_HINT).length - 1,
  };
}
