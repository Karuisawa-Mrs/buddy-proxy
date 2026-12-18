import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { RefreshCw } from 'lucide-react'
import { ExpandableRow } from '@/components/expandable-row'
import { Button } from '@/components/ui/button'
import {
  NoQuotaNotice,
  QuotaDetail,
  QuotaSummary,
  hasQuota,
  quotaStateText,
} from '@/features/balance/quota'
import {
  primaryQuota,
  type PlatformQuotas,
} from '@/features/balance/platform-quotas'
import { describeErrorText } from '@/lib/errors'
import type { UpstreamQuota } from '@/gen/agentfacade/admin/v1/admin_pb'

/** 明细区的 id。 */
function detailId(upstreamId: string): string {
  return `quota-detail-${upstreamId}`
}

/** 账号叫什么：只写名字，没有名字写未命名账号，不把数据库 id 摆出来。 */
function accountLabel(account: UpstreamQuota, t: TFunction): string {
  return account.accountName?.trim() || t('upstreams.unnamedAccount')
}

/** 可见标题：有名字时用「账号 名字」，没名字直接用未命名文案。 */
function accountHeading(account: UpstreamQuota, t: TFunction): string {
  const name = account.accountName?.trim()
  if (!name) return t('upstreams.unnamedAccount')
  return t('balance.accountLabel', { name })
}

/**
 * 一个平台一行，默认折叠，点标题区的按钮才展开各账号明细。
 */
export function PlatformQuotaRow({
  platform,
  title,
  refreshing,
}: {
  platform: PlatformQuotas
  /** 行标题：平台的显示名，没有就是 id。 */
  title?: string
  refreshing?: boolean
}) {
  const { t } = useTranslation()
  const { upstreamId } = platform
  const accounts = platform.accounts.filter(hasQuota)
  const primary = primaryQuota(accounts)
  // 服务端给的结论（用尽 / 不能用 / 凭据被拒……）：行上跟着账号数一起写。
  const stateText = accounts.map(quotaStateText).find((text) => text) ?? null
  const id = detailId(upstreamId)
  const platformTitle = title || upstreamId || t('balance.unknownPlatform')

  return (
    <li
      aria-label={t('balance.quotaRow', { id: upstreamId })}
      className='rounded-lg border'
    >
      <ExpandableRow
        id={id}
        regionLabel={t('balance.quotaDetail', {
          id: upstreamId || t('balance.unknownPlatform'),
        })}
        trigger={({ expanded, triggerProps, chevron }) => (
          <div className='flex items-start justify-between gap-3 px-4 py-3'>
            <span className='grid min-w-0 gap-1'>
              <span className='flex items-center gap-2 text-sm font-medium'>
                {platformTitle}
                {refreshing ? (
                  <RefreshCw
                    className='size-3 animate-spin text-muted-foreground'
                    aria-label={t('balance.refreshingShort')}
                  />
                ) : null}
              </span>
              <span className='text-xs text-muted-foreground'>
                {accounts.length > 0
                  ? t('balance.accountCount', { count: accounts.length })
                  : t('balance.noAccounts')}
                {stateText ? ` · ${stateText}` : ''}
              </span>
            </span>
            <span className='flex min-w-0 items-center gap-2'>
              <Button
                variant='ghost'
                size='sm'
                {...triggerProps}
                aria-label={t(
                  expanded ? 'balance.collapseDetail' : 'balance.expandDetail',
                  { name: platformTitle }
                )}
              >
                {chevron}
                {t(expanded ? 'balance.collapse' : 'balance.expand')}
              </Button>
              <span className='min-w-0'>
                {primary ? (
                  <QuotaSummary quota={primary} align='start' />
                ) : (
                  <span className='text-xs text-muted-foreground'>
                    {t('balance.noQuotaData')}
                  </span>
                )}
              </span>
            </span>
          </div>
        )}
        content={({ contentProps }) => (
          <div {...contentProps} className='border-t'>
            <ul aria-label={t('balance.accountQuotas')} className='divide-y'>
              {accounts.length === 0 ? (
                <li className='px-6 py-4'>
                  <NoQuotaNotice />
                </li>
              ) : (
                accounts.map((account) => {
                  const label = accountLabel(account, t)
                  const heading = accountHeading(account, t)
                  return (
                    <li
                      key={`${account.upstreamId}|${account.accountId}`}
                      aria-label={t('balance.accountQuota', { label })}
                      className='grid gap-3 py-4'
                    >
                      <div className='grid gap-1 px-6'>
                        <p className='text-sm font-medium'>{heading}</p>
                      </div>
                      <QuotaDetail quota={account} />
                    </li>
                  )
                })
              )}
            </ul>
          </div>
        )}
      />
    </li>
  )
}

/**
 * 一个平台的额度还没回来：占着位置，先摆骨架。
 *
 * 只有这一行是骨架，别的平台照常出数。
 */
export function PlatformQuotaSkeleton({
  upstreamId,
  title,
}: {
  upstreamId: string
  /** 行标题：平台的显示名，没有就是 id。 */
  title?: string
}) {
  const { t } = useTranslation()
  return (
    <li
      aria-label={t('balance.quotaRowLoading', { id: upstreamId })}
      aria-busy='true'
      className='rounded-lg border px-4 py-3'
    >
      <div className='grid gap-1'>
        <span className='text-sm font-medium'>
          {title || upstreamId || t('balance.unknownPlatform')}
        </span>
        <span className='text-xs text-muted-foreground'>{t('balance.loadingShort')}</span>
      </div>
      <div className='mt-2 h-3 w-40 animate-pulse rounded bg-muted' />
    </li>
  )
}

/** 一个平台的额度没问出来：只有这一行报错，别的平台照常。 */
export function PlatformQuotaError({
  upstreamId,
  title,
  error,
  onRetry,
}: {
  upstreamId: string
  /** 行标题：平台的显示名，没有就是 id。 */
  title?: string
  error: Error
  onRetry: () => void
}) {
  const { t } = useTranslation()
  return (
    <li
      aria-label={t('balance.quotaRowFailed', { id: upstreamId })}
      className='rounded-lg border border-destructive/40'
    >
      <div className='flex flex-wrap items-start justify-between gap-3 px-4 py-3'>
        <div className='grid gap-1'>
          <span className='text-sm font-medium'>
            {title || upstreamId || t('balance.unknownPlatform')}
          </span>
          <span className='text-xs text-destructive'>{t('balance.failedShort')}</span>
        </div>
        <div className='grid justify-items-end gap-2'>
          <span className='text-xs text-muted-foreground'>
            {describeErrorText(error, t)}
          </span>
          <Button variant='outline' size='sm' onClick={onRetry}>
            {t('balance.retry')}
          </Button>
        </div>
      </div>
    </li>
  )
}
