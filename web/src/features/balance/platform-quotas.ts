import { create } from '@bufbuild/protobuf'
import { BalanceSummarySchema, type BalanceSummary, type UpstreamQuota } from '@/gen/agentfacade/admin/v1/admin_pb'
import i18n from '@/lib/i18n'
import { formatMoney, formatPoints } from '@/lib/format'

/**
 * 数值面按 unit 显示：CNY/USD 走钱格式（¥ / USD），积分及其它单位走点数
 * 格式（不加 ¥、不加 $）。单位是插件自报的，面板原样显示，不猜、不换算。
 */
export function formatQuotaAmount(value: number | undefined | null, unit: string | undefined): string {
  const code = (unit ?? '').trim()
  if (code === 'CNY' || code === 'USD') return formatMoney(value, code)
  return i18n.t('balance.points', { n: formatPoints(value) })
}


/** 换掉额度记录里的两块内容，账号身份信息保持不变。 */
function replaceParts(
  quota: UpstreamQuota,
  parts: Pick<UpstreamQuota, 'tokenPlan' | 'balance'>,
): UpstreamQuota {
  const copy = Object.assign(
    Object.create(Object.getPrototypeOf(quota)) as UpstreamQuota,
    quota,
  )
  return Object.assign(copy, parts)
}

/**
 * 同一账号的多条余额记录归并成一条。
 *
 * 单位相同才汇总：available/total/used 相加、lots 拼接、
 * nextExpiryAt 取最早、unit/note 取首个非空。单位不同不汇总——
 * 两个不同单位的余额按现行口径只取第一个带数的，禁止相加。
 */
function mergeBalance(records: (BalanceSummary | undefined)[]): BalanceSummary | undefined {
  const present = records.filter((record): record is BalanceSummary => Boolean(record))
  if (present.length === 0) return undefined
  const units = new Set(present.map((record) => (record.unit ?? '').trim()).filter(Boolean))
  if (units.size > 1) {
    return present.find((record) => record.available > 0) ?? present[0]
  }
  const lots = present.flatMap((record) => record.lots ?? [])
  const nextExpiryAt = present
    .map((record) => record.nextExpiryAt)
    .filter((at) => at > 0n)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[0]
  return create(BalanceSummarySchema, {
    available: present.reduce((sum, record) => sum + record.available, 0),
    total: present.reduce((sum, record) => sum + record.total, 0),
    used: present.reduce((sum, record) => sum + record.used, 0),
    unit: present.map((record) => (record.unit ?? '').trim()).find(Boolean) ?? '',
    lots,
    nextExpiryAt: nextExpiryAt ?? 0n,
    note: present.map((record) => record.note ?? '').find((note) => note.trim() !== '') ?? '',
  })
}

/**
 * 同一账号的多条额度记录归并成一条。
 *
 * 按 upstreamId + accountId 归组，保留首次出现的顺序。
 * 额度单位不同（套餐额度是百分点，余额是钱或积分），所以不求和：
 * 套餐额度取第一个有窗口的，余额按 unit 归并（同单位相加，不同单位
 * 取第一个带数的），都没有就留第一条的。
 */
export function mergeQuotas(quotas: UpstreamQuota[]): UpstreamQuota[] {
  const groups = new Map<string, UpstreamQuota[]>()
  for (const quota of quotas) {
    const key = `${quota.upstreamId}|${quota.accountId}`
    const bucket = groups.get(key)
    if (bucket) {
      bucket.push(quota)
    } else {
      groups.set(key, [quota])
    }
  }

  const merged: UpstreamQuota[] = []
  for (const bucket of groups.values()) {
    const first = bucket[0]
    const tokenPlan =
      bucket.find((quota) => (quota.tokenPlan?.windows?.length ?? 0) > 0)?.tokenPlan ??
      first.tokenPlan
    const balance = mergeBalance(bucket.map((quota) => quota.balance))
    merged.push(replaceParts(first, { tokenPlan, balance }))
  }
  return merged
}

/**
 * 这一份额度能说多少话，用它在平台那一行里挑最有信息量的那一条。
 *
 * 有套餐额度就算最有信息量，其次是余额；一个数都没有的是 0。
 * 两样各自是各自的单位，比的是「有没有话可说」，不是大小。
 */
export function quotaRank(quota: UpstreamQuota): number {
  if ((quota.tokenPlan?.windows?.length ?? 0) > 0) return 2
  if (quota.balance) return 1
  return 0
}

/** 一个平台名下的额度。 */
export type PlatformQuotas = {
  /** 平台 id。 */
  upstreamId: string
  /** 这个平台名下的账号，按服务端给的次序。 */
  accounts: UpstreamQuota[]
}

/**
 * 一个平台一组。
 *
 * 组与组之间的次序沿用服务端清单里首次出现的次序（也就是平台自己的排序），
 * 组内是账号的次序。归并先做：同一账号的多条记录只留下一条。
 */
export function groupQuotasByPlatform(quotas: UpstreamQuota[]): PlatformQuotas[] {
  const platforms: PlatformQuotas[] = []
  const index = new Map<string, PlatformQuotas>()
  for (const quota of mergeQuotas(quotas)) {
    const upstreamId = quota.upstreamId
    let platform = index.get(upstreamId)
    if (!platform) {
      platform = { upstreamId, accounts: [] }
      index.set(upstreamId, platform)
      platforms.push(platform)
    }
    platform.accounts.push(quota)
  }
  return platforms
}

/**
 * 一行摘要用哪一条：最有信息量的那一条。
 *
 * 都没有数就是 undefined —— 调用方据此说「没有额度」，不拿 0 顶上。
 */
export function primaryQuota(
  accounts: UpstreamQuota[],
): UpstreamQuota | undefined {
  let best: UpstreamQuota | undefined
  let bestRank = 0
  for (const account of accounts) {
    const rank = quotaRank(account)
    if (rank > bestRank) {
      best = account
      bestRank = rank
    }
  }
  return best
}

/**
 * 这个平台有没有可展示的额度数据。
 *
 * 额度页只平铺有数据的平台：没有数字、没有服务端结论、没有一句话的
 * 空平台不占行。
 */
export function platformHasQuotaData(platform: PlatformQuotas): boolean {
  return platform.accounts.some(
    (quota) =>
      quotaRank(quota) > 0 ||
      Boolean((quota.quotaState ?? '').trim()) ||
      Boolean((quota.message ?? '').trim()) ||
      (quota.recoverAtMs ?? 0n) > 0n
  )
}
