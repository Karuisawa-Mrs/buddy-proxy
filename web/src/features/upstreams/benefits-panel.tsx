import { useTranslation } from 'react-i18next'
import { CalendarCheck, Loader2 } from 'lucide-react'
import { ErrorState, LoadingState } from '@/components/async-state'
import { Button } from '@/components/ui/button'
import {
  BenefitRunResult,
  CheckinItem,
} from '@/features/benefits/checkin-item'
import { accountDisplayName } from '@/features/upstreams/account-name'
import type {
  Account,
  BenefitStatus,
  RunBenefitNowResponse,
} from '@/gen/agentfacade/admin/v1/admin_pb'

/**
 * 一个平台的每日签到。
 *
 * 签到是账号的事：这个平台名下的账号里，只有登记了签到的才出现在这里。没有
 * 登记签到的平台（SenseNova、TokenRhythm 这些）整块都不显示。
 *
 * 状态与说明都是后端给的：summary 说什么就是什么，ok 决定要不要标成失败，
 * 面板不自己推断今天签没签。
 */
export function BenefitsPanel({
  accounts,
  benefits,
  loading,
  error,
  running,
  runResult,
  onRun,
  onRetry,
}: {
  /** 这个平台名下的账号。 */
  accounts: Account[]
  /** 后端给的全部签到状态（所有账号的，不分平台）。 */
  benefits: BenefitStatus[]
  /** 状态还在取。 */
  loading: boolean
  /** 状态取不到。 */
  error: unknown
  /** 签到正在跑。 */
  running: boolean
  /** 刚才那次签到的结果。 */
  runResult: RunBenefitNowResponse | null
  /** 点「现在签到」。 */
  onRun: () => void
  /** 状态取不到时重试。 */
  onRetry: () => void
}) {
  const { t } = useTranslation()
  // 签到状态按账号 id 归到平台名下：benefit 里的 upstreamId 是账号 id，
  // 跟平台 id 不是一回事。
  const accountIds = new Set(accounts.map((account) => account.id))
  const rows = benefits.filter((benefit) => accountIds.has(benefit.upstreamId))

  // 这个平台没有账号登记签到：整块不显示。
  if (!loading && !error && rows.length === 0) {
    return null
  }

  return (
    <section className='grid gap-3' aria-label={t('upstreams.benefitsAria')}>
      <div className='flex flex-wrap items-start justify-between gap-2'>
        <div className='grid gap-0.5'>
          <h3 className='text-sm font-medium'>{t('upstreams.benefitsTitle')}</h3>
          <p className='text-xs text-muted-foreground'>
            {t('upstreams.benefitsHint')}
          </p>
        </div>
        <Button
          variant='outline'
          size='sm'
          disabled={running}
          onClick={onRun}
        >
          {running ? (
            <Loader2 className='animate-spin' />
          ) : (
            <CalendarCheck />
          )}
          {running ? t('upstreams.benefitRunning') : t('upstreams.benefitRun')}
        </Button>
      </div>

      {/* 刚才那次签到的结果：成功失败都逐行给出来，失败时不说「失败」了事。 */}
      {runResult ? <BenefitRunResult result={runResult} /> : null}

      {loading ? (
        <LoadingState label={t('benefits.loading')} />
      ) : error ? (
        <ErrorState error={error} onRetry={onRetry} />
      ) : (
        rows.map((benefit) => {
          const account = accounts.find((row) => row.id === benefit.upstreamId)
          return (
            <CheckinItem
              key={benefit.upstreamId}
              benefit={benefit}
              label={accountDisplayName(account, t)}
              credits
              failure='badge'
              className='rounded-md border p-3'
            />
          )
        })
      )}
    </section>
  )
}
