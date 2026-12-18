import { useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'

/** 单开模式：同一组行里最多展开一行，再点已展开的那行就收起。 */
export function useSingleExpanded<T extends string>(initial: T | null = null) {
  const [expanded, setExpanded] = useState<T | null>(initial)
  return {
    expanded,
    isExpanded: (id: T) => expanded === id,
    toggle: (id: T) => setExpanded((current) => (current === id ? null : id)),
    setExpanded,
  }
}

type TriggerProps = {
  'aria-expanded': boolean
  'aria-controls': string
  onClick: () => void
}

type ContentProps = {
  id: string
  role: 'region'
  'aria-label': string
  hidden?: boolean
}

export type ExpandableTriggerRenderProps = {
  expanded: boolean
  toggle: () => void
  triggerProps: TriggerProps
  chevron: ReactNode
}

export type ExpandableContentRenderProps = {
  expanded: boolean
  contentProps: ContentProps
}

/**
 * 可展开行的统一外壳：默认折叠、手动切换、trigger 的 aria 关联、chevron 旋转与
 * 展开区域的 id/role/aria-label 都在这里生成。行容器、触发器与内容长什么样由
 * 调用方通过 render prop 决定。
 *
 * - 受控：传 `expanded` 与 `onExpandedChange`；单开模式用 `useSingleExpanded`。
 * - 非受控：不传 `expanded`，从 `defaultExpanded`（默认 false）开始自己切换。
 * - `unmountOnCollapse`（默认 true）：折叠时不渲染内容；false 时留着内容并加 hidden。
 * - `indicator`：right = 收起朝右、展开朝下；down = 收起朝下、展开朝上。
 */
export function ExpandableRow({
  id,
  regionLabel,
  expanded: controlledExpanded,
  defaultExpanded = false,
  onExpandedChange,
  indicator = 'right',

  unmountOnCollapse = true,
  trigger,
  content,
}: {
  /** 展开区域的 id，同时作为 trigger 的 aria-controls。 */
  id: string
  /** 展开区域的 aria-label。 */
  regionLabel: string
  expanded?: boolean
  defaultExpanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
  indicator?: 'right' | 'down'
  unmountOnCollapse?: boolean
  trigger: (props: ExpandableTriggerRenderProps) => ReactNode
  content: (props: ExpandableContentRenderProps) => ReactNode
}) {
  const [internalExpanded, setInternalExpanded] = useState(defaultExpanded)
  const controlled = controlledExpanded !== undefined
  const expanded = controlled ? controlledExpanded : internalExpanded

  const toggle = () => {
    const next = !expanded
    if (!controlled) setInternalExpanded(next)
    onExpandedChange?.(next)
  }

  const chevron =
    indicator === 'down' ? (
      <ChevronDown
        aria-hidden='true'
        className={cn(
          'size-4 shrink-0 transition-transform',
          expanded && 'rotate-180',
        )}
      />
    ) : (
      <ChevronRight
        aria-hidden='true'
        className={cn(
          'size-4 shrink-0 transition-transform',
          expanded && 'rotate-90',
        )}
      />
    )

  const triggerProps: TriggerProps = {
    'aria-expanded': expanded,
    'aria-controls': id,
    onClick: toggle,
  }

  return (
    <>
      {trigger({ expanded, toggle, triggerProps, chevron })}
      {expanded || !unmountOnCollapse
        ? content({
            expanded,
            contentProps: {
              id,
              role: 'region',
              'aria-label': regionLabel,
              ...(expanded ? {} : { hidden: true }),
            },
          })
        : null}
    </>
  )
}
