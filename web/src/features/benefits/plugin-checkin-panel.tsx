import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { ErrorState, LoadingState } from '@/components/async-state'
import { Button } from '@/components/ui/button'
import { useBenefitStatus, useRunBenefitNow } from '@/features/upstreams/benefits'
import { describeErrorText } from '@/lib/errors'
import { useOrderedPlatforms } from '@/lib/platform-order'
import { PlatformCheckinRow } from '@/features/benefits/platform-checkin-row'
import type { BenefitStatus, Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'

/** 停用账号的 id：签到只列启用的账号（停用的签不了，占一行说「未知」是噪声）。 */
export function disabledAccountIds(upstreams: Upstream[]): Set<string> {
  const disabled = new Set<string>()
  for (const upstream of upstreams) {
    for (const account of upstream.accounts) {
      if (!account.enabled) disabled.add(account.id)
    }
  }
  return disabled
}

/**
 * 插件行展开区：这个插件名下平台的签到详情。
 *
 * 行集合来自后端的答复，再按插件匹配到的平台过滤：签到是账号的事，答复里只有
 * 「签得到」的账号，插件名下的平台若压根不出现在答复里，也就不给它占一行。
 * 次序照操作者自己排的那一份（平台页上拖出来的），平台名从平台清单里取。
 *
 * 数据与签到的触发都用签到那套现有能力：一次「立即签到」把所有登记过的账号跑
 * 一遍，结果是全局的，「本次签到」那段照后端给的 lines 原样列出来。
 */
export function PluginCheckinPanel({ platforms }: { platforms: Upstream[] }) {
  const { t } = useTranslation()
  const status = useBenefitStatus()
  const run = useRunBenefitNow()


  // 答复里的账号按平台归堆：upstreamId 是平台，accountId 是账号。
  // 停用的账号签不了，也不该占一行说「状态未知」——只列启用的账号。
  const benefits = useMemo(() => {
    const disabled = disabledAccountIds(platforms)
    const map = new Map<string, BenefitStatus[]>()
    for (const benefit of status.data?.benefits ?? []) {
      if (disabled.has(benefit.accountId)) continue
      const list = map.get(benefit.upstreamId) ?? []
      list.push(benefit)
      map.set(benefit.upstreamId, list)
    }
    return map
  }, [platforms, status.data])

  // 账号别名：明细里每条记录要能看出是哪个账号，拿别名，拿不到退回 id。
  const accountAliases = useMemo(() => {
    const map = new Map<string, string>()
    for (const upstream of platforms) {
      for (const account of upstream.accounts) {
        const alias = account.alias?.trim()
        if (alias) map.set(account.id, alias)
      }
    }
    return map
  }, [platforms])

  const ordered = useOrderedPlatforms(platforms)
  const rows = useMemo(
    () =>
      ordered
        .filter((upstream) => benefits.has(upstream.id))
        .map((upstream) => ({
          upstreamId: upstream.id,
          title: upstream.label?.trim() || upstream.id,
        })),
    [benefits, ordered]
  )

  const runLines = run.data?.lines ?? []

  return (
    <div className='grid gap-3'>
      <div className='flex flex-wrap items-start justify-between gap-2'>
        <div className='grid gap-0.5'>
          <h3 className='text-sm font-medium'>{t('benefits.platformCheckins')}</h3>
          <p className='text-xs text-muted-foreground'>{t('benefits.panelHint')}</p>
        </div>
        <Button size='sm' onClick={() => run.mutate()} disabled={run.isPending}>
          {t(run.isPending ? 'benefits.checking' : 'benefits.checkinNow')}
        </Button>
      </div>

      {status.isPending ? (
        <LoadingState label={t('benefits.loading')} />
      ) : status.isError ? (
        <ErrorState error={status.error} onRetry={() => status.refetch()} />
      ) : rows.length === 0 ? (
        <p className='text-sm text-muted-foreground'>{t('benefits.noPlatforms')}</p>
      ) : (
        <ul aria-label={t('benefits.platformCheckins')} className='grid gap-3'>
          {rows.map((row) => (
            <PlatformCheckinRow
              key={row.upstreamId}
              upstreamId={row.upstreamId}
              title={row.title}
              benefits={benefits.get(row.upstreamId) ?? []}
              accountAliases={accountAliases}
            />
          ))}
        </ul>
      )}

      {run.isError ? (
        <p
          aria-label={t('benefits.checkinFailed')}
          className='rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive'
        >
          {describeErrorText(run.error as Error, t)}
        </p>
      ) : null}

      {run.data ? (
        <div
          aria-label={t('benefits.thisRun')}
          className='grid gap-1 rounded-lg border px-4 py-3'
        >
          <span className='text-sm font-medium'>{t('benefits.thisRun')}</span>
          {runLines.length > 0 ? (
            <ul className='grid gap-0.5 text-sm'>
              {runLines.map((line, index) => (
                <li key={`${index}-${line}`} className='break-words'>
                  {line}
                </li>
              ))}
            </ul>
          ) : (
            <span className='text-sm text-muted-foreground'>
              {t('benefits.noOutput')}
            </span>
          )}
        </div>
      ) : null}
    </div>
  )
}
