// web/src/features/usage/prefs.ts — 用量页的本地偏好。
//
// 两样东西存在浏览器本地：列的顺序、实时刷新开不开。
//
// 存在 localStorage 而不是 URL：列顺序是「这台机器上看着顺眼」的事，不是
// 「这条链接要分享给别人看」的事；放 URL 里会让每次拖动都往地址栏塞一串参数。
//
// 读的时候都要兜住「存的东西不认识」：面板升级会加列降列，手工改过
// localStorage 也会写出乱七八糟的值。认不出来的列 id 直接丢掉，缺的新列补在
// 后面 —— 顺序永远是一份完整的列表。

/** 列顺序存在哪。 */
export const USAGE_COLUMN_ORDER_KEY = 'agentfacade.usage.columnOrder'

/** 实时刷新开关存在哪。 */
export const USAGE_LIVE_REFRESH_KEY = 'agentfacade.usage.liveRefresh'

/** localStorage 在没有 DOM 的环境里不存在（SSR、测试）。 */
function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    // 隐私模式下访问 localStorage 会抛。
    return null
  }
}

/**
 * 把存下来的顺序收拾成一份完整的、只含已知列的顺序。
 *
 * 已知列之外的丢掉（面板降版了），已知列里没提到的补在后面（面板升级了）。
 */
export function normalizeColumnOrder(
  saved: unknown,
  known: readonly string[]
): string[] {
  const list = Array.isArray(saved)
    ? saved.filter((v): v is string => typeof v === 'string')
    : []
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of list) {
    if (!known.includes(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  for (const id of known) {
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/** 把一列从 from 挪到 to（拖放落位、键盘换位都走它）。 */
export function moveColumn(
  order: readonly string[],
  from: number,
  to: number
): string[] {
  if (from === to) return [...order]
  if (from < 0 || to < 0 || from >= order.length || to >= order.length) {
    return [...order]
  }
  const next = [...order]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return next
}

/** 读列顺序；没存过或者是坏的，返回 null（调用方用默认顺序）。 */
export function readColumnOrder(key = USAGE_COLUMN_ORDER_KEY): string[] | null {
  const store = storage()
  if (!store) return null
  try {
    const raw = store.getItem(key)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as string[]) : null
  } catch {
    return null
  }
}

/** 写列顺序。存不进去（隐私模式、配额满）也不能让页面崩。 */
export function writeColumnOrder(
  order: readonly string[],
  key = USAGE_COLUMN_ORDER_KEY
): void {
  const store = storage()
  if (!store) return
  try {
    store.setItem(key, JSON.stringify(order))
  } catch {
    // 存不下就算了：这次拖动还是生效的，只是刷新后不保留。
  }
}

/** 实时刷新默认开着；存过的值按存的来。 */
export function readLiveRefresh(key = USAGE_LIVE_REFRESH_KEY): boolean {
  const store = storage()
  if (!store) return true
  try {
    const raw = store.getItem(key)
    if (raw === null) return true
    return raw !== 'off'
  } catch {
    return true
  }
}

/** 写实时刷新开关。 */
export function writeLiveRefresh(
  value: boolean,
  key = USAGE_LIVE_REFRESH_KEY
): void {
  const store = storage()
  if (!store) return
  try {
    store.setItem(key, value ? 'on' : 'off')
  } catch {
    // 同上：存不下也不影响这一次的开关效果。
  }
}
