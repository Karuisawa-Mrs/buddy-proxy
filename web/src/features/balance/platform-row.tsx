import { useState } from 'react'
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
  groupQuotasByPlatform,
  primaryQuota,
  type PlatformQuotas,
} from '@/features/balance/platform-quotas'
import { useBalance } from '@/features/balance/api'
import { accountDisplayName } from '@/features/upstreams/account-name'
import { describeErrorText } from '@/lib/errors'
import type {
  Upstream,
  UpstreamQuota,
} from '@/gen/agentfacade/admin/v1/admin_pb'

/** 明细区的 id。 */
function detailId(upstreamId: string): string {
  return `quota-detail-${upstreamId}`
}

/** 账号叫什么：与账号行同一套规则（空白名字按未命名处理，不摆数据库 id）。 */
function accountLabel(account: UpstreamQuota, t: TFunction): string {
  return accountDisplayName({ accountName: account.accountName }, t)
}

/** 可见标题：有名字时用「账号 名字」，没名字直接用未命名文案。 */
function accountHeading(account: UpstreamQuota, t: TFunction): string {
  const name = (account.accountName ?? '').trim()
  if (!name) return t('upstreams.unnamedAccount')
  return t('balance.accountLabel', { name })
}

/** 这一份额度答复里属于这个平台的账号。 */
function platformOf(
  upstreamId: string,
  quotas: UpstreamQuota[],
): PlatformQuotas {
  return (
    groupQuotasByPlatform(quotas).find(
      (platform) => platform.upstreamId === upstreamId,
    ) ?? { upstreamId, accounts: [] }
  )
}

/**
 * 一个平台一行，默认折叠。
 *
 * 折叠时摘要直接用平台清单里缓存的那一份（`upstream.quota`），打开面板不再为
 * 每家平台发一次 GetBalance；只有点开这一行才问这一家的账号明细。
 */
export function PlatformQuotaRow({
  upstream,
  title,
  refreshing,
}: {
  upstream: Upstream
  /** 行标题：平台的显示名，没有就是 id。 */
  title?: string
  refreshing?: boolean
}) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const upstreamId = upstream.id
  const query = useBalance(upstreamId, { enabled: expanded })
  const loadedPlatform = query.isSuccess
    ? platformOf(upstreamId, query.data?.quotas ?? [])
    : undefined
  const loadedAccounts = (loadedPlatform?.accounts ?? []).filter(hasQuota)
  const accounts = expanded && query.isSuccess ? loadedAccounts : []
  const primary =
    expanded && query.isSuccess
      ? primaryQuota(loadedAccounts)
      : upstream.quota
  const stateText = (
    expanded && query.isSuccess
      ? loadedAccounts.map(quotaStateText)
      : [quotaStateText(upstream.quota)]
  ).find((text) => text) ?? null
  const accountCount =
    expanded && query.isSuccess ? loadedAccounts.length : upstream.accountCount
  const id = detailId(upstreamId)
  const platformTitle = title || upstreamId || t('balance.unknownPlatform')

  return (
    <li aria-label={t('balance.quotaRow', { id: upstreamId })} className='rounded-lg border'>
      <ExpandableRow
        id={id}
        regionLabel={t('balance.quotaDetail', {
          id: upstreamId || t('balance.unknownPlatform'),
        })}
        expanded={expanded}
        onExpandedChange={setExpanded}
        trigger={({ triggerProps, chevron }) => (
          <button
            type='button'
            {...triggerProps}
            aria-label={t(
              expanded ? 'balance.collapseDetail' : 'balance.expandDetail',
              { name: platformTitle },
            )}
            className='flex w-full cursor-pointer items-start justify-between gap-3 px-4 py-3 text-left'
          >
            <span className='flex min-w-0 items-start gap-2'>
              <span className='mt-0.5 text-muted-foreground'>{chevron}</span>
              <span className='grid min-w-0 gap-1'>
                <span className='flex items-center gap-2 text-sm font-medium'>
                  {platformTitle}
                  {refreshing ||
                  (expanded && query.isFetching) ? (
                    <RefreshCw
                      className='size-3 animate-spin text-muted-foreground'
                      aria-label={t('balance.refreshingShort')}
                    />
                  ) : null}
                </span>
                <span className='text-xs text-muted-foreground'>
                  {accountCount > 0
                    ? t('balance.accountCount', { count: accountCount })
                    : t('balance.noAccounts')}
                  {stateText ? ` · ${stateText}` : ''}
                </span>
              </span>
            </span>
            <span className='min-w-0'>
              {primary ? (
                <QuotaSummary quota={primary} align='start' />
              ) : (
                <span className='text-xs text-muted-foreground'>
                  {t('balance.noQuotaData')}
                </span>
              )}
            </span>
          </button>
        )}
        content={({ contentProps }) => (
          <div {...contentProps} className='border-t'>
            {query.isPending ? (
              <QuotaDetailLoading upstreamId={upstreamId} />
            ) : query.isError ? (
              <QuotaDetailError
                upstreamId={upstreamId}
                error={query.error as Error}
                onRetry={() => {
                  void query.refetch()
                }}
              />
            ) : (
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
            )}
          </div>
        )}
      />
    </li>
  )
}

/** 展开之后这一家的账号明细还没回来。 */
function QuotaDetailLoading({ upstreamId }: { upstreamId: string }) {
  const { t } = useTranslation()
  return (
    <div
      aria-label={t('balance.quotaRowLoading', { id: upstreamId })}
      aria-busy='true'
      className='px-6 py-4'
    >
      <span className='text-xs text-muted-foreground'>
        {t('balance.loadingShort')}
      </span>
      <div className='mt-2 h-3 w-40 animate-pulse rounded bg-muted' />
    </div>
  )
}

/** 展开之后这一家的账号明细没问出来：只在明细区里报错。 */
function QuotaDetailError({
  upstreamId,
  error,
  onRetry,
}: {
  upstreamId: string
  error: Error
  onRetry: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      aria-label={t('balance.quotaRowFailed', { id: upstreamId })}
      className='flex flex-wrap items-start justify-between gap-3 px-6 py-4'
    >
      <span className='text-xs text-destructive'>{t('balance.failedShort')}</span>
      <div className='grid justify-items-end gap-2'>
        <span className='text-xs text-muted-foreground'>
          {describeErrorText(error, t)}
        </span>
        <Button variant='outline' size='sm' onClick={onRetry}>
          {t('balance.retry')}
        </Button>
      </div>
    </div>
  )
}
