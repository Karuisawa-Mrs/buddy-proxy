import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import { formatLocalMoment } from '@/lib/format'
import {
  CheckinState,
  type BenefitStatus,
  type RunBenefitNowResponse,
} from '@/gen/agentfacade/admin/v1/admin_pb'

/**
 * 上次签到到底算不算失败。
 *
 * `ok` 说的是「上次签到成不成功」。从来没问过（checkedAt 是 0）时后端也给
 * ok=false，那不是失败，只是没有记录：没有记录就不标失败。签到页与平台明细
 * 都照这一条判，别各写一遍。
 */
export function checkinFailed(benefit: BenefitStatus): boolean {
  return !benefit.ok && benefit.checkedAt > 0n
}

/**
 * 签到时刻那一行。
 *
 * 没问过（checkedAt 是 0）就什么都不摆 —— 「不知道」不能说成「没签过」。问过
 * 了才写时刻，并按后端给的状态分「上次查询」与「上次签到」。
 */
export function checkinMoment(benefit: BenefitStatus): string | null {
  if (benefit.checkedAt <= 0n) return null
  return formatLocalMoment(benefit.checkedAt)
}

/**
 * 一个账号的签到结论：名字、积分、失败标记、时刻、摘要与逐条明细。
 *
 * 三个地方（平台展开区、统一签到区、平台行明细）摆的是同一份数据，判据与文案
 * 都收在这里；外层的卡片样式与名字来源由调用方给。
 */
export function CheckinItem({
  benefit,
  label,
  credits = false,
  failure = 'text',
  ariaLabel,
  className,
}: {
  benefit: BenefitStatus
  /** 这一项叫什么：账号别名，拿不到时由调用方给兜底。 */
  label: string
  /** 是否在名字旁边显示这次加的积分。 */
  credits?: boolean
  /** 上次没成功时怎么标：徽章 / 一行小字 / 不标。 */
  failure?: 'badge' | 'text' | 'none'
  /** 外面那一块的读屏名字：平台明细里每一条要能单独指到。 */
  ariaLabel?: string
  className?: string
}) {
  const { t } = useTranslation()
  const failed = checkinFailed(benefit)
  const moment = checkinMoment(benefit)
  return (
    <div aria-label={ariaLabel} className={cn('grid gap-1', className)}>
      <div className='flex items-center justify-between gap-3'>
        <span className='text-sm font-medium'>{label}</span>
        <div className='flex items-center gap-2'>
          {credits && benefit.credits > 0 ? (
            <Badge>{t('benefits.points', { n: benefit.credits })}</Badge>
          ) : null}
          {failed && failure === 'badge' ? (
            <Badge variant='destructive'>{t('benefits.notSucceeded')}</Badge>
          ) : null}
          {failed && failure === 'text' ? (
            <span className='text-xs text-muted-foreground'>
              {t('benefits.notSucceeded')}
            </span>
          ) : null}
        </div>
      </div>
      {moment ? (
        <span className='text-xs text-muted-foreground'>
          {t(
            benefit.checkinState === CheckinState.UNKNOWN
              ? 'benefits.lastChecked'
              : 'benefits.lastCheckin',
            { time: moment }
          )}
        </span>
      ) : null}
      {benefit.summary.trim() ? (
        <span className='text-sm text-muted-foreground'>
          {benefit.summary}
        </span>
      ) : null}
      {benefit.lines.length > 0 ? (
        <ul className='grid gap-0.5 text-xs text-muted-foreground'>
          {benefit.lines.map((line, index) => (
            <li key={`${index}-${line}`} className='break-words'>
              {line}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/**
 * 本次签到的结果：成功失败都逐行给出来。
 *
 * 失败时标题写明「有账号未成功」，具体是哪个账号、出了什么事在 lines 里；没有
 * 输出时也说一句，不摆一个空盒子。
 */
export function BenefitRunResult({
  result,
  className,
}: {
  result: RunBenefitNowResponse
  className?: string
}) {
  const { t } = useTranslation()
  return (
    <div
      aria-label={t('benefits.thisRun')}
      className={cn('grid gap-1 rounded-lg border p-3', className)}
    >
      <span className='text-sm font-medium'>
        {t(result.ok ? 'benefits.thisRun' : 'benefits.thisRunPartial')}
      </span>
      {result.lines.length > 0 ? (
        <ul className='grid gap-0.5 text-xs text-muted-foreground'>
          {result.lines.map((line, index) => (
            <li key={`${index}-${line}`} className='break-words'>
              {line}
            </li>
          ))}
        </ul>
      ) : (
        <span className='text-xs text-muted-foreground'>
          {t('benefits.noOutput')}
        </span>
      )}
    </div>
  )
}
