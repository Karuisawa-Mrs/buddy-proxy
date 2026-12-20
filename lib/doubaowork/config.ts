// lib/doubaowork/config.ts — non-secret endpoint and timing constants.

export const DOUBAO_CHAT_BASE = () => (process.env.FACADE_DOUBAOWORK_CHAT_BASE || "https://www.doubao.com").replace(/\/+$/, "");
export const DOUBAO_QR_TTL_MS = 180_000;

export const DOUBAO_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/2.32.6";

// QR login is the web passport flow; the desktop client suffix belongs to chat only.
export const DOUBAO_WEB_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36";
