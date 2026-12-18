import { RefreshCw } from 'lucide-react'
import type { ReactNode } from 'react'
import type { Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'
import { Button } from '@/components/ui/button'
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
  onRefreshModels,
  refreshing,
}: {
  upstream: Upstream
  /** 上一次刷新模型目录的结果。 */
  refresh?: RefreshOutcome
  /** 这一家开放平台的刷新入口：插件平台目录不归上游，不传。 */
  onRefreshModels?: () => void
  refreshing?: boolean
}) {
  return (
    <div className='grid gap-0.5 text-xs whitespace-normal text-muted-foreground'>
      <span className='flex items-center gap-1'>
        {modelLine(upstream)}
        {onRefreshModels ? (
          <Button
            variant='ghost'
            size='icon-sm'
            className='size-5 text-muted-foreground'
            disabled={refreshing}
            aria-label={i18n.t('upstreams.refreshModels')}
            title={i18n.t('upstreams.refreshModels')}
            onClick={(event) => {
              event.stopPropagation()
              onRefreshModels()
            }}
          >
            <RefreshCw className={refreshing ? 'size-3 animate-spin' : 'size-3'} />
          </Button>
        ) : null}
      </span>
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
  const count =
    upstream.modelCount > 0 ? upstream.modelCount : upstream.models.length
  // 还没拉过时不写更新时间：没有时刻就不摆那句话，只留模型数。
  if (upstream.modelsFetchedAtMs <= 0n) {
    return i18n.t('openPlatforms.modelsCount', { count })
  }
  const at = formatLocalMoment(upstream.modelsFetchedAtMs)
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
