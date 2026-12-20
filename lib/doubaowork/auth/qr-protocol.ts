// Pure helpers for the Doubao passport QR payloads. No network, no browser.

import { scrubForLog } from "../../core/log-scrub.ts";

export const QR_AID = "497858";

export type QrStatus = "waiting" | "scanned" | "confirmed" | "expired" | "canceled";

/** Only official Doubao HTTPS origins are trusted for passport responses and navigation. */
export function trustedDoubaoUrl(input: string): boolean {
  try {
    const url = new URL(input);
    const host = url.hostname.toLowerCase();
    return url.protocol === "https:" && !url.username && !url.password && (url.port === "" || url.port === "443") && (host === "doubao.com" || host.endsWith(".doubao.com"));
  } catch {
    return false;
  }
}

// Numeric codes follow what the official web SDK handles today: 2 scanned,
// 4 canceled on the phone, 5 expired and refreshed by the page.
export function qrStatus(value: unknown): QrStatus | null {
  const v = String(value ?? "").trim().toLowerCase();
  if (["new", "0", "1", "waiting"].includes(v)) return "waiting";
  if (["scanning", "scanned", "2"].includes(v)) return "scanned";
  if (["confirmed", "success", "3", "6"].includes(v)) return "confirmed";
  if (["canceled", "cancelled", "4", "8"].includes(v)) return "canceled";
  if (["expired", "5", "7"].includes(v)) return "expired";
  return null;
}

export function qrImage(data: Record<string, unknown>): string {
  const raw = String(data.base64_image ?? data.qrcode ?? "");
  if (!raw) throw new Error("官方未返回可显示的二维码。");
  const encoded = raw.replace(/^data:image\/png;base64,/, "");
  if (encoded.length > 700_000 || !/^[A-Za-z0-9+/=]+$/.test(encoded)) throw new Error("官方返回的二维码格式无法识别。");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error("官方返回的二维码不是 PNG。");
  return `data:image/png;base64,${encoded}`;
}

export function safeUpstreamText(value: unknown, maxLength: number): string {
  return scrubForLog(String(value ?? "").replace(/\s+/g, " ").trim(), maxLength * 2)
    .replace(/((?:sessionid(?:_ss)?|sid_tt|sid_guard|uid_tt(?:_ss)?|passport_csrf_token(?:_default)?|ttwid|s_v_web_id|msToken|csrf_token|ticket|access_token|refresh_token|token)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^&\s,;]+)/gi, "$1[已抹去]")
    .slice(0, maxLength);
}

export function upstreamReason(payload: Record<string, any>): string {
  const data = payload.data && typeof payload.data === "object" ? payload.data : {};
  const code = data.error_code ?? payload.error_code;
  const description = data.description ?? data.desc ?? payload.description ?? "";
  const parts: string[] = [];
  if (code !== undefined && code !== null && String(code) !== "") parts.push(`错误码 ${safeUpstreamText(code, 32)}`);
  if (description) parts.push(safeUpstreamText(description, 120));
  return parts.join("，") || "官方未说明原因";
}

/** Passport codes that only mean "busy, try again": never a dead QR or a dead login. */
export const BUSY_CODES: ReadonlySet<string> = new Set(["2156", "2157"]);

export interface QrRejection {
  code: string;
  reason: string;
  /** When this same rejection was first observed; repeated answers never move it. */
  at: number;
}

export interface QrObservationState {
  /** Untouched `qrcode` value from the official get_qrcode answer. */
  qrData: string;
  officialExpiresAtMs: number | null;
  status: QrStatus;
  /** Expired on the page or canceled on the phone: later refreshes do not reopen this panel QR. */
  terminal: boolean;
  rejection: QrRejection | null;
  busyLogged: boolean;
  unknownLogged: string;
}

export interface QrObservationUpdate {
  state: QrObservationState;
  /** True only for the first answer of a new rejection (code or reason changed). */
  rejectedFirst?: boolean;
  /** True for the first busy answer of the current streak. */
  busyFirst?: boolean;
  busyReason?: string;
  /** Unrecognized status text, present only when it differs from the last logged one. */
  unknown?: string;
}

export function initialQrObservation(): QrObservationState {
  return { qrData: "", officialExpiresAtMs: null, status: "waiting", terminal: false, rejection: null, busyLogged: false, unknownLogged: "" };
}

/**
 * Fold one official get_qrcode / check_qrconnect response into the observation.
 *
 * Pure and total: anything that is not an official-looking envelope leaves the
 * state untouched. Busy codes are absorbed without a rejection; other non-zero
 * codes keep the timestamp of their first occurrence so a repeated rejection
 * cannot postpone the failure grace forever.
 */
export function observePassportPayload(prev: QrObservationState, kind: "qr" | "check", payload: Record<string, any>, now: number): QrObservationUpdate {
  const data = payload && typeof payload === "object" && payload.data && typeof payload.data === "object" ? payload.data : null;
  if (!data) return { state: prev };
  const code = String(data.error_code ?? payload.error_code ?? "");
  if (kind === "qr") {
    if (code !== "0") {
      if (BUSY_CODES.has(code)) {
        if (prev.busyLogged) return { state: prev };
        return { state: { ...prev, busyLogged: true }, busyFirst: true, busyReason: upstreamReason(payload) };
      }
      const reason = upstreamReason(payload);
      if (prev.rejection?.code === code && prev.rejection.reason === reason) return { state: prev };
      return { state: { ...prev, rejection: { code, reason, at: now } }, rejectedFirst: true };
    }
    const raw = typeof data.qrcode === "string" ? data.qrcode : typeof data.base64_image === "string" ? data.base64_image : "";
    if (!raw || prev.terminal) return { state: prev };
    const exp = Number(data.expire_time);
    return {
      state: {
        ...prev,
        qrData: raw,
        officialExpiresAtMs: Number.isFinite(exp) && exp > 0 ? exp * 1000 : prev.officialExpiresAtMs,
        status: prev.status === "scanned" || prev.status === "confirmed" ? prev.status : "waiting",
        rejection: null,
        busyLogged: false,
      },
    };
  }
  if (code === "0") {
    const rawStatus = String(data.status ?? "");
    const cleared: QrObservationState = { ...prev, rejection: null, busyLogged: false };
    const mapped = qrStatus(rawStatus);
    if (!mapped) {
      const unknown = rawStatus.replace(/\s+/g, " ").trim().slice(0, 40);
      if (prev.unknownLogged === unknown) return { state: cleared };
      return { state: { ...cleared, unknownLogged: unknown }, unknown };
    }
    // Expired/canceled is final for this panel QR even if the page starts another round.
    if (prev.terminal) return { state: cleared };
    if (mapped === "expired" || mapped === "canceled") return { state: { ...cleared, status: mapped, terminal: true } };
    if (mapped === "confirmed") return { state: { ...cleared, status: "confirmed" } };
    // Never move backwards from scanned to waiting because of an out-of-order answer.
    if (prev.status === "scanned" && mapped === "waiting") return { state: cleared };
    return { state: { ...cleared, status: mapped } };
  }
  if (BUSY_CODES.has(code)) {
    if (prev.busyLogged) return { state: prev };
    return { state: { ...prev, busyLogged: true }, busyFirst: true, busyReason: upstreamReason(payload) };
  }
  const reason = upstreamReason(payload);
  if (prev.rejection?.code === code && prev.rejection.reason === reason) return { state: prev };
  return { state: { ...prev, rejection: { code, reason, at: now } }, rejectedFirst: true };
}
