// lib/doubaowork/auth/cookies.ts — a small per-domain cookie jar for the official QR flow.

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  expiresAtMs?: number;
}

function isDoubaoDomain(domain: string): boolean {
  return domain === "doubao.com" || domain.endsWith(".doubao.com");
}

export function hostMatchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function defaultPath(pathname: string): string {
  if (!pathname.startsWith("/")) return "/";
  const last = pathname.lastIndexOf("/");
  return last <= 0 ? "/" : pathname.slice(0, last);
}

function pathMatches(pathname: string, cookiePath: string): boolean {
  if (pathname === cookiePath) return true;
  if (!pathname.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || pathname[cookiePath.length] === "/";
}

function usable(value: string): boolean {
  return value.length > 0 && value.length <= 4096 && !/[\r\n;]/.test(value);
}

function sameSlot(cookie: StoredCookie, name: string, domain: string, path: string, hostOnly: boolean): boolean {
  return cookie.name === name && cookie.domain === domain && cookie.path === path && cookie.hostOnly === hostOnly;
}

export function collectCookies(res: Response, jar: StoredCookie[], requestUrl: URL): void {
  const host = requestUrl.hostname.toLowerCase();
  if (requestUrl.protocol !== "https:" || !isDoubaoDomain(host)) return;
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const lines = headers.getSetCookie?.() ?? (res.headers.get("set-cookie") ? [res.headers.get("set-cookie") as string] : []);
  for (const line of lines) {
    const parts = line.split(";");
    const first = parts.shift() ?? "";
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!usable(name) || !usable(value)) continue;
    let domain = host;
    let hostOnly = true;
    let path = defaultPath(requestUrl.pathname);
    let secure = false;
    let expiresAtMs: number | undefined;
    let rejected = false;
    for (const rawAttr of parts) {
      const attr = rawAttr.trim();
      const cut = attr.indexOf("=");
      const key = (cut < 0 ? attr : attr.slice(0, cut)).trim().toLowerCase();
      const attrValue = cut < 0 ? "" : attr.slice(cut + 1).trim();
      if (key === "domain" && attrValue) {
        const candidate = attrValue.toLowerCase().replace(/^\./, "");
        if (!candidate || !isDoubaoDomain(candidate) || !hostMatchesDomain(host, candidate)) {
          rejected = true;
          break;
        }
        domain = candidate;
        hostOnly = false;
      } else if (key === "path" && attrValue.startsWith("/")) {
        path = attrValue;
      } else if (key === "secure") {
        secure = true;
      } else if (key === "max-age") {
        if (/^-?\d+$/.test(attrValue)) {
          const seconds = Number(attrValue);
          expiresAtMs = seconds <= 0 ? 0 : Date.now() + seconds * 1000;
        }
      } else if (key === "expires") {
        const parsed = Date.parse(attrValue);
        if (Number.isFinite(parsed)) expiresAtMs = parsed;
      }
    }
    if (rejected) continue;
    const existing = jar.findIndex((c) => sameSlot(c, name, domain, path, hostOnly));
    if (expiresAtMs !== undefined && expiresAtMs <= Date.now()) {
      if (existing >= 0) jar.splice(existing, 1);
      continue;
    }
    const cookie: StoredCookie = { name, value, domain, hostOnly, path, secure, ...(expiresAtMs !== undefined ? { expiresAtMs } : {}) };
    if (existing >= 0) jar[existing] = cookie;
    else jar.push(cookie);
  }
}

function matching(jar: StoredCookie[], url: URL): StoredCookie[] {
  const host = url.hostname.toLowerCase();
  const now = Date.now();
  return jar
    .filter((c) => (c.hostOnly ? host === c.domain : hostMatchesDomain(host, c.domain)))
    .filter((c) => !c.secure || url.protocol === "https:")
    .filter((c) => !c.expiresAtMs || c.expiresAtMs > now)
    .filter((c) => pathMatches(url.pathname || "/", c.path))
    .sort((a, b) => b.path.length - a.path.length);
}

export function cookieHeaderFor(jar: StoredCookie[], url: URL): string {
  return matching(jar, url).map((c) => `${c.name}=${c.value}`).join("; ");
}

export function cookiesFor(jar: StoredCookie[], url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of matching(jar, url)) if (!(c.name in out)) out[c.name] = c.value;
  return out;
}
