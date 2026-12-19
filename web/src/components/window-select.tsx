import { useTranslation } from 'react-i18next'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import type { zh } from '@/lib/i18n/catalogs/zh'

/** 时间窗的一档：值是后端认的那一个，文案走词条。 */
export interface WindowOption {
  value: string
  label: keyof typeof zh
}

/**
 * 时间窗下拉。
 *
 * 用量页与错误统计页用的是同一个外壳，窗口列表各自给（两页后端认的值不一样）。
 * 只负责画出来与交回选中的值：切窗口时怎么复位 offset 是调用方的事。
 */
export function WindowSelect({
  windows,
  value,
  onChange,
  placeholder,
  className,
}: {
  windows: readonly WindowOption[]
  value: string
  onChange: (value: string) => void
  /** 没选中时的占位（默认那档总会选中，一般用不上）。 */
  placeholder?: keyof typeof zh
  className?: string
}) {
  const { t } = useTranslation()
  return (
    <Select
      value={value}
      onValueChange={onChange}
    >
      <SelectTrigger className={className ?? 'w-36'}>
        <SelectValue
          {...(placeholder ? { placeholder: t(placeholder) } : {})}
        />
      </SelectTrigger>
      <SelectContent>
        {windows.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {t(item.label)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
