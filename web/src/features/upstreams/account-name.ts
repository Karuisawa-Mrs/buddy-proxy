import type { TFunction } from 'i18next'

/**
 * 账号在界面上叫什么。
 *
 * 只写别名，没有别名（或只有空白）就写「未命名账号」，不把数据库 id 摆出来
 * —— id 是排障时才看的。账号行、平台明细、额度明细与签到明细都照这一条，
 * 别各自写一遍 trim 规则。
 */
export function accountDisplayName(
  account: { alias?: string; accountName?: string } | undefined | null,
  t: TFunction
): string {
  const name = (account?.alias ?? account?.accountName ?? '').trim()
  return name || t('upstreams.unnamedAccount')
}
