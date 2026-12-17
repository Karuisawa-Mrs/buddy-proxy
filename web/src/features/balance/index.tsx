import { RefreshCw } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useQueryClient } from '@tanstack/react-query'
import { PageShell } from '@/components/layout/page-shell'
import { ErrorState } from '@/components/async-state'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import {
  balanceKeys,
  useBalances,
  useRefreshBalance,
} from '@/features/balance/api'
import {
  groupQuotasByPlatform,
  platformHasQuotaData,
  type PlatformQuotas,
} from '@/features/balance/platform-quotas'
import {
  PlatformQuotaError,
  PlatformQuotaRow,
  PlatformQuotaSkeleton,
} from '@/features/balance/platform-row'
import { useUpstreams } from '@/features/upstreams/api'
import { useOrderedPlatforms } from '@/lib/platform-order'
import type { UpstreamQuota } from '@/gen/agentfacade/admin/v1/admin_pb'

/** 额度页上的一行：平台清单里的一家，加它这一趟的额度查询。 */
type PlatformRow = {
  /** 平台 id。行容器的 aria-label 用它：名字改得了，id 改不了。 */
  upstreamId: string
  /** 行标题：平台的显示名。 */
  title: string
  query: ReturnType<typeof useBalances>[number]
}

/** 这一行属于哪个平台：按平台 id 从这一趟的答复里挑出它的账号。 */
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

/** 一行平台额度：还没回来摆骨架，崩了报错，到手了给摘要与明细。 */
function PlatformRowEntry({ row, refreshing }: { row: PlatformRow; refreshing: boolean }) {
  const { upstreamId, title, query } = row
  if (query.isPending) {
    return <PlatformQuotaSkeleton upstreamId={upstreamId} title={title} />
  }
  if (query.isError) {
    return (
      <PlatformQuotaError
        upstreamId={upstreamId}
        title={title}
        error={query.error as Error}
        onRetry={() => {
          void query.refetch()
        }}
      />
    )
  }
  return (
    <PlatformQuotaRow
      platform={platformOf(upstreamId, query.data?.quotas ?? [])}
      title={title}
      refreshing={refreshing}
    />
  )
}

/**
 * 额度页：有额度数据的平台全部平铺，每个平台直接展示账号明细。
 *
 * 行集合来自平台清单（`ListUpstreams`），额度（`GetBalance`）按平台并进去；
 * 没有额度数据的平台不展示，出错与加载中的平台仍保留位置。
 */
export function BalancePage() {
  const { t } = useTranslation()
  const platforms = useUpstreams()
  const refresh = useRefreshBalance('')
  const queryClient = useQueryClient()

  // 平台清单：行集合由它定；次序照操作者自己排的那一份（平台页上拖出来的）。
  const platformList = useOrderedPlatforms(
    useMemo(() => platforms.data?.upstreams ?? [], [platforms.data]),
  )

  // 该问哪几家额度：平台清单说一家问一趟。
  const platformIds = useMemo(
    () => platformList.map((upstream) => upstream.id),
    [platformList],
  )

  // 每家平台各问一趟：谁先回来谁先渲染，慢的不拖累快的。
  const queries = useBalances(platformIds)

  const onRefresh = () => {
    refresh.mutate(undefined, {
      onSuccess: () => {
        // 全量刷完，各家那条也重新问一遍，行里的数换成刚问回来的。
        for (const upstreamId of platformIds) {
          queryClient.invalidateQueries({
            queryKey: balanceKeys.all(upstreamId),
          })
        }
      },
    })
  }

  // 全家都没问出来：给一个统一入口，不用一行一行点重试。
  // 只有部分失败不算 —— 那时逐行报错更清楚是哪几家出的问题。
  const allFailed = queries.length > 0 && queries.every((query) => query.isError)

  const onRetryAll = () => {
    for (const query of queries) {
      if (query.isError) {
        void query.refetch()
      }
    }
  }

  // 一行一个平台：平台清单是左表，额度按 id 并进去。
  const baseRows: PlatformRow[] = platformList.map(
    (upstream, index) => ({
      upstreamId: upstream.id,
      // 面板别处都是「有名字写名字，没名字写 id」。
      title: upstream.label?.trim() || upstream.id,
      query: queries[index],
    }),
  )
  // 已经问完且没有任何额度数据的平台不展示；加载中/出错的保留占位。
  const rows = baseRows.filter((row) => {
    const query = row.query
    if (!query || query.isPending || query.isError) return true
    return platformHasQuotaData(platformOf(row.upstreamId, query.data?.quotas ?? []))
  })
  const emptyText =
    platformList.length === 0
      ? t('balance.noPlatforms')
      : t('balance.noQuotaPlatforms')

  return (
    <PageShell
      title={t('balance.title')}
      description={t('balance.description')}
      actions={
        <Button
          variant='outline'
          size='sm'
          disabled={refresh.isPending}
          onClick={onRefresh}
        >
          <RefreshCw
            className={refresh.isPending ? 'size-4 animate-spin' : 'size-4'}
          />
          {t(refresh.isPending ? 'balance.refreshing' : 'balance.refresh')}
        </Button>
      }
    >
      {platforms.isPending ? (
        <QuotaSkeletonList />
      ) : platforms.isError ? (
        <ErrorState
          error={platforms.error}
          onRetry={() => platforms.refetch()}
        />
      ) : rows.length === 0 ? (
        <EmptyQuotaCard title={emptyText} />
      ) : (
        <>
          {allFailed ? (
            <AllUpstreamsFailedNotice onRetry={onRetryAll} />
          ) : null}
          <ul aria-label={t('balance.platformQuotas')} className='grid gap-3'>
            {rows.map((row) =>
              row.query ? (
                <PlatformRowEntry
                  key={row.upstreamId}
                  row={row}
                  refreshing={refresh.isPending || row.query.isFetching}
                />
              ) : (
                <PlatformQuotaSkeleton
                  key={row.upstreamId}
                  upstreamId={row.upstreamId}
                  title={row.title}
                />
              ),
            )}
          </ul>
        </>
      )}
    </PageShell>
  )
}

/**
 * 所有平台都没问出来：一行提示加一个统一重试。
 *
 * 逐行点重试在「全军覆没」时最烦人 —— 每一行底下都有一个重试按钮，
 * 用户得挨个点。这里一次全部重问。
 */
function AllUpstreamsFailedNotice({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <div className='mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3'>
      <p className='text-sm text-destructive'>{t('balance.allFailed')}</p>
      <Button variant='outline' size='sm' onClick={onRetry}>
        {t('balance.retryAll')}
      </Button>
    </div>
  )
}

/**
 * 骨架：平台清单还没回来，先把位置占住。
 */
function QuotaSkeletonList() {
  const { t } = useTranslation()
  return (
    <div>
      <p className='mb-4 text-sm text-muted-foreground'>{t('balance.loading')}</p>
      <ul aria-label={t('balance.platformQuotas')} className='grid gap-3'>
        {[0, 1, 2].map((index) => (
          <li key={index} className='rounded-lg border px-4 py-3'>
            <div className='h-4 w-24 animate-pulse rounded bg-muted' />
            <div className='mt-2 h-3 w-16 animate-pulse rounded bg-muted' />
          </li>
        ))}
      </ul>
    </div>
  )
}

/** 没有可展示的平台。 */
function EmptyQuotaCard({ title }: { title: string }) {
  return (
    <Card>
      <CardContent className='py-12 text-center text-sm text-muted-foreground'>
        {title}
      </CardContent>
    </Card>
  )
}
