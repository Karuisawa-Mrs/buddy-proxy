import { useTranslation } from 'react-i18next'
import { type TokenPlanWindow } from '@/gen/agentfacade/admin/v1/admin_pb'
import { Progress } from '@/components/ui/progress'
import { formatDateTime } from '@/lib/format'
import i18n from '@/lib/i18n'

/**
 * 窗口的名字按 kind 给：三档标准窗口（interval 是 5 小时那个，weekly 是
 * 每周那个，monthly 是本月那个）。kind 是窗口身份证，label 是自由文本
 * （模型名 / 池名）——认 kind 不认 label。
 */
function windowTitle(kind: string, label: string, index: number): string {
  if (kind === 'interval') return i18n.t('balance.windowInterval')
  if (kind === 'weekly') return i18n.t('balance.windowWeekly')
  if (kind === 'monthly') return i18n.t('balance.windowMonthly')
  if (label) return label
  return i18n.t('balance.windowN', { n: index + 1 })
}


/**
 * 距离重置还有多久。
 *
 * 平台给的是 unix 毫秒时间戳。已经到点就等后端刷新。
 */
export function remainingUntil(endsAt: bigint): string {
  const diff = Number(endsAt) - Date.now()
  if (diff <= 0) return i18n.t('balance.waitRefresh')
  const hours = Math.floor(diff / 3_600_000)
  if (hours < 1) {
    return i18n.t('balance.leftMinutes', {
      count: Math.max(1, Math.round(diff / 60_000)),
    })
  }
  const minutes = Math.floor((diff % 3_600_000) / 60_000)
  return i18n.t('balance.leftHoursMinutes', { hours, minutes })
}

/**
 * 套餐额度：每个窗口各剩多少。
 *
 * 平台给的是「还剩多少个百分点」，所以 100 是全满。每窗一条目，
 * 一行一个 meter（percent + resetsAt）。
 */
export function TokenPlanPanel({
  windows,
}: {
  windows: TokenPlanWindow[]
}) {
  if (windows.length === 0) return null

  return (
    <div className='grid gap-4'>
      {windows.map((window, index) => {
        const name = windowTitle(window.kind, window.label, index)
        // 认得出的名字（kind 三档）旁边再写一遍原名；认不出来的
        // （自由窗名）就只写一次。
        const raw = window.label && window.label !== name ? window.label : ''
        return (
          <div
            key={`${window.label}-${window.kind}-${index}`}
            className='rounded-lg border p-3'
          >
            <div className='mb-3 flex items-center justify-between gap-2'>
              <span className='text-sm font-medium'>{name}</span>
              <span className='text-xs text-muted-foreground'>
                {raw || '—'}
              </span>
            </div>

            <QuotaMeter
              percent={window.remainingPercent}
              endsAt={window.resetsAt}
            />
          </div>
        )
      })}
    </div>
  )
}

function QuotaMeter({
  percent,
  endsAt,
}: {
  percent: number
  endsAt: bigint
}) {
  const { t } = useTranslation()
  const value = Math.max(0, Math.min(100, percent))
  return (
    <div className='grid gap-1.5'>
      <div className='flex items-baseline justify-between gap-2'>
        <span className='font-mono text-sm font-medium'>
          {t('balance.remainingShort', { value: `${value}%` })}
        </span>
      </div>
      <Progress value={value} />
      <span className='text-xs text-muted-foreground'>
        {endsAt > 0n ? (
          <>
            {t('balance.resetAt', {
              time: formatDateTime(endsAt),
              left: remainingUntil(endsAt),
            })}
          </>
        ) : (
          t('balance.noResetTime')
        )}
      </span>
    </div>
  )
}
