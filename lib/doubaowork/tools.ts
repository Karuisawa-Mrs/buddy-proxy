// lib/doubaowork/tools.ts — caller-owned tools over a text-only upstream.
//
// Doubao Work has no native OpenAI function-calling channel. Tools are described
// in the prompt; calls are read back from a tagged JSON envelope. Nothing here
// executes a tool.

import { randomUUID } from "node:crypto";

export const TOOL_OPEN = "<doubao_tool_call>";
export const TOOL_CLOSE = "</doubao_tool_call>";

export interface BridgeTool {
  name: string;
  description: string;
  parameters: unknown;
}

export interface BridgeCall {
  id: string;
  name: string;
  arguments: string;
}

export type ToolChoice =
  | { mode: "auto" | "none" | "required"; name: "" }
  | { mode: "named"; name: string };

export function normalizeTools(raw: unknown): BridgeTool[] {
  if (!Array.isArray(raw)) return [];
  const out: BridgeTool[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const t = item as Record<string, any>;
    const fn = t.function && typeof t.function === "object" ? t.function : t;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!name || !/^[A-Za-z0-9_.:-]{1,128}$/.test(name)) continue;
    out.push({
      name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: fn.parameters ?? fn.input_schema ?? { type: "object", properties: {} },
    });
  }
  return out;
}

export function normalizeToolChoice(raw: unknown): ToolChoice {
  if (raw === "none") return { mode: "none", name: "" };
  if (raw === "required" || raw === "any") return { mode: "required", name: "" };
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, any>;
    const name = String(o.function?.name ?? o.name ?? "");
    if (name) return { mode: "named", name };
  }
  return { mode: "auto", name: "" };
}

export function buildToolPrompt(tools: BridgeTool[], choice: ToolChoice): string {
  const specs = tools.map((t) => ({
    name: t.name,
    description: t.description.slice(0, 1200),
    parameters: t.parameters,
  }));
  const rules = [
    "你可以调用下面由调用方提供的工具。不要执行豆包内置的命令、终端、文件、沙箱、技能或交付工具，也不要声称已经在本地执行了工具。",
    "需要调用工具时，只输出一个或多个下面这种完整标记，arguments 必须是合法 JSON 对象，name 必须与清单一致：",
    `${TOOL_OPEN}{"name":"工具名","arguments":{...}}${TOOL_CLOSE}`,
    "不要在标记外重复输出同样的调用 JSON。不需要调用工具时直接用纯文本回答。",
  ];
  if (choice.mode === "required") rules.push("本轮必须至少调用清单中的一个工具。");
  if (choice.mode === "named") rules.push(`本轮必须调用工具 ${JSON.stringify(choice.name)}。`);
  return `<available_tools>${JSON.stringify(specs)}</available_tools>\n${rules.join("\n")}`;
}

function partialTagSuffix(text: string, tag: string): number {
  for (let n = Math.min(text.length, tag.length - 1); n > 0; n--) {
    if (text.endsWith(tag.slice(0, n))) return n;
  }
  return 0;
}

function newCallId(): string {
  return `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function parseCall(raw: string): BridgeCall | null {
  let parsed: any;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.name !== "string" || !parsed.name.trim()) return null;
  let args: unknown = parsed.arguments ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return null;
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  return { id: newCallId(), name: parsed.name.trim(), arguments: JSON.stringify(args) };
}

/** Incremental parser; a marker may be split at any byte boundary. */
export class ToolCallStream {
  private pending = "";
  private inCall = false;
  private callBody = "";

  feed(chunk: string): { text: string; calls: BridgeCall[] } {
    let text = "";
    const calls: BridgeCall[] = [];
    this.pending += chunk;
    for (;;) {
      if (!this.inCall) {
        const at = this.pending.indexOf(TOOL_OPEN);
        if (at < 0) {
          const keep = partialTagSuffix(this.pending, TOOL_OPEN);
          text += this.pending.slice(0, this.pending.length - keep);
          this.pending = this.pending.slice(this.pending.length - keep);
          break;
        }
        text += this.pending.slice(0, at);
        this.pending = this.pending.slice(at + TOOL_OPEN.length);
        this.inCall = true;
        this.callBody = "";
        continue;
      }
      const end = this.pending.indexOf(TOOL_CLOSE);
      if (end < 0) {
        this.callBody += this.pending;
        this.pending = "";
        break;
      }
      this.callBody += this.pending.slice(0, end);
      this.pending = this.pending.slice(end + TOOL_CLOSE.length);
      this.inCall = false;
      const call = parseCall(this.callBody);
      if (call) calls.push(call);
      else text += TOOL_OPEN + this.callBody + TOOL_CLOSE;
      this.callBody = "";
    }
    return { text, calls };
  }

  flush(): { text: string; calls: BridgeCall[] } {
    let text = "";
    if (this.inCall) text += TOOL_OPEN + this.callBody + this.pending;
    else text += this.pending;
    this.pending = "";
    this.callBody = "";
    this.inCall = false;
    return { text, calls: [] };
  }
}

export function checkToolRequirement(choice: ToolChoice, calls: BridgeCall[]): string | null {
  if (choice.mode === "required" && calls.length === 0) return "模型没有按本轮要求调用任何外部工具。";
  if (choice.mode === "named" && !calls.some((c) => c.name === choice.name)) return `模型没有调用指定的外部工具 ${choice.name}。`;
  return null;
}
