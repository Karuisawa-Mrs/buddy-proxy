import { useTranslation } from 'react-i18next'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

/**
 * 档位可选项：固定这几档。
 *
 * 目录报的档位与人工写下的档位都落在这张表里显示；老数据里有表外的档位时也照样
 * 摆出来，免得改别的格就把原值丢了。
 */
export const LEVEL_OPTIONS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const

/** 逗号分隔的档位原文 → 那几档。多打的逗号、空白都不算一档。 */
export function splitLevels(text: string): string[] {
  return text
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

/**
 * 档位排成摆出来的那个顺序。
 *
 * 目录报的那几档在前（照目录的顺序）、手工加的跟在后面（照加进来的先后）。
 * 勾选框、chip 上的移除、手敲一档，三处都过这一个函数 —— 界面上的顺序就是存进
 * `effort_options` 的顺序，不另记一份。
 */
export function orderedLevels(
  levels: readonly string[],
  catalogLevels: readonly string[]
): string[] {
  const wanted = new Set(levels)
  return [
    ...catalogLevels.filter((level) => wanted.has(level)),
    ...[...wanted].filter((level) => !catalogLevels.includes(level)),
  ]
}

/**
 * 「可选档位」那一块：下拉框多选。
 *
 * 可选项固定为 LEVEL_OPTIONS；已选着的档位按固定顺序写回 `effortOptions`。
 * 目录或人工数据里有表外的档位时附在后面一起摆，不丢掉原值。
 */
export function LevelsField({
  id = 'model-effort-levels',
  ariaLabel,
  picked,
  disabled,
  problemId,
  onChange,
}: {
  id?: string
  ariaLabel?: string
  /** 现在选着的档位。 */
  picked: string[]
  /** 现在不是「档位可选」：下拉不展开。 */
  disabled: boolean
  /** 这一格的错误在界面上的位置。 */
  problemId: string | undefined
  onChange: (levels: string[]) => void
}) {
  const { t } = useTranslation()
  const pickedSet = new Set(picked)
  const extras = picked.filter(
    (level) => !(LEVEL_OPTIONS as readonly string[]).includes(level)
  )
  const options = [...LEVEL_OPTIONS, ...extras]
  const toggle = (level: string, checked: boolean) => {
    const next = checked
      ? [...picked, level]
      : picked.filter((item) => item !== level)
    onChange(orderedLevels(next, LEVEL_OPTIONS))
  }
  const selectedText = picked.length > 0 ? picked.join(', ') : '—'

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          id={id}
          type='button'
          variant='outline'
          className='w-full justify-between font-normal'
          disabled={disabled}
          aria-label={ariaLabel ?? t('openPlatforms.levelsLabel')}
          aria-invalid={problemId ? true : undefined}
          aria-describedby={problemId}
        >
          <span className='truncate font-mono text-sm'>{selectedText}</span>
          <ChevronDown className='size-4 opacity-50' />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className='w-56'>
        {options.map((level) => (
          <DropdownMenuCheckboxItem
            key={level}
            checked={pickedSet.has(level)}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(checked) => toggle(level, checked === true)}
          >
            <span className='font-mono text-sm'>{level}</span>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
