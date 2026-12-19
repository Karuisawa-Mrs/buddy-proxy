import { useRef, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

/** 一档筛选：值交给调用方，内容自己画（状态码与次数不是一回事）。 */
export interface SegmentedOption {
  value: string
  label: ReactNode
  /** 无障碍名字：内容里有数字时别让读屏只念数字。 */
  ariaLabel?: string
}

/**
 * 一排互斥的筛选按钮。
 *
 * 这是筛选不是页签：点一下只是把列表按这一档重查，下面没有「另一个面板」要切
 * 过去，所以用 radiogroup 的语义（role=radio + aria-checked），不冒充 tablist。
 * 键盘按单选组那套走：只有选中那一档在 Tab 序列里，左右/上下方向键换档，Home /
 * End 到两头，换档后焦点跟着走。
 */
export function SegmentedFilter({
  options,
  value,
  onChange,
  ariaLabel,
  className,
}: {
  options: readonly SegmentedOption[]
  value: string
  onChange: (value: string) => void
  ariaLabel: string
  className?: string
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const selected = options.findIndex((option) => option.value === value)
  // 没有一档对得上（例如链接里带着服务端还没报过的状态码）：第一档进 Tab 序列，
  // 用户仍能用方向键走完整组。
  const tabStop = selected >= 0 ? selected : 0

  const selectAt = (index: number) => {
    const option = options[index]
    if (!option) return
    onChange(option.value)
    refs.current[index]?.focus()
  }

  const move = (from: number, delta: number) => {
    const length = options.length
    if (length === 0) return
    selectAt((from + delta + length) % length)
  }

  return (
    <div
      role='radiogroup'
      aria-label={ariaLabel}
      className={cn('flex flex-wrap gap-2', className)}
    >
      {options.map((option, index) => {
        const checked = index === selected
        return (
          <button
            key={option.value}
            ref={(element) => {
              refs.current[index] = element
            }}
            type='button'
            role='radio'
            aria-checked={checked}
            aria-label={option.ariaLabel}
            tabIndex={index === tabStop ? 0 : -1}
            data-selected={checked || undefined}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => {
              switch (event.key) {
                case 'ArrowRight':
                case 'ArrowDown':
                  event.preventDefault()
                  move(index, 1)
                  break
                case 'ArrowLeft':
                case 'ArrowUp':
                  event.preventDefault()
                  move(index, -1)
                  break
                case 'Home':
                  event.preventDefault()
                  selectAt(0)
                  break
                case 'End':
                  event.preventDefault()
                  selectAt(options.length - 1)
                  break
              }
            }}
            className={cn(
              'flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm transition-colors',
              checked ? 'border-primary bg-primary/10' : 'hover:bg-muted/50'
            )}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
