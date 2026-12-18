import type { ReactNode } from 'react'
import type { Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'
import { formatLocalMoment } from '@/lib/format'
import i18n from '@/lib/i18n'

/** 一次「刷新模型目录」的结果：服务端给的，面板照它显示。 */
export type RefreshOutcome = {
  ok: boolean
  message: string
  models: string[]
}

/**
 * 开放平台名字下面只写模型目录那一行（含上次拉取时刻）。
 *
 * 额度不写在这里：平台行没有账号粒度，额度归账号表的额度列。地址也不摆：
 * 目录与时刻是服务端给的（Upstream 上的那两格）。
 */
export function OpenPlatformFacts({
  upstream,
  refresh,
}: {
  upstream: Upstream
  /** 上一次刷新模型目录的结果。 */
  refresh?: RefreshOutcome
}) {
  return (
    <div className='grid gap-0.5 text-xs whitespace-normal text-muted-foreground'>
      <span>{modelLine(upstream)}</span>
      {refresh ? (
        <span className={refresh.ok ? undefined : 'text-destructive'}>
          {i18n.t('openPlatforms.refreshPrefix', { message: refresh.message })}
        </span>
      ) : null}
    </div>
  )
}

/**
 * 模型目录：几个模型，外加上次拉取的时刻。
 *
 * 目录与时刻都是服务端给的（Upstream 上的那两格）。开放平台的目录一律从上游
 * 拉，所以不说来源。时刻是 0 的时候说「没拉过」—— 别显示 0，也别显示 1970
 * （那是 Unix 纪元，不是「没拉过」）。
 */
function modelLine(upstream: Upstream): ReactNode {
  const at =
    upstream.modelsFetchedAtMs > 0n
      ? formatLocalMoment(upstream.modelsFetchedAtMs)
      : i18n.t('openPlatforms.neverFetched')
  const count =
    upstream.modelCount > 0 ? upstream.modelCount : upstream.models.length
  // 词典里是一整句；用占位符取出 at 前后两段，好把时刻单独上色。
  const slot = '\u0000'
  const [label, tail = ''] = i18n
    .t('openPlatforms.modelsLine', { count, at: slot })
    .split(slot)
  return (
    <>
      <span className='text-muted-foreground'>{label}</span>
      <span className='text-foreground'>{at}</span>
      {tail}
    </>
  )
}
