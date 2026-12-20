// lib/doubaowork/config.ts — non-secret endpoint and timing constants.

export const DOUBAO_CHAT_BASE = () => (process.env.FACADE_DOUBAOWORK_CHAT_BASE || "https://www.doubao.com").replace(/\/+$/, "");
export const DOUBAO_QR_TTL_MS = 180_000;

export const DOUBAO_WEB_VERSION_CODE = "20800";
export const DOUBAO_WEB_PC_VERSION = "3.50.6";
export const DOUBAO_WEB_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36";

// The rewards activity page checks for the desktop-client token in the UA and
// derives its pc_version_num from the version suffix.
export const DOUBAO_REWARDS_USER_AGENT = `${DOUBAO_WEB_USER_AGENT} SamanthaDoubao/2.33.5`;

export const DOUBAO_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/2.32.6";
