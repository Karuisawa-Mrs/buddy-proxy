import { useTranslation } from 'react-i18next'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import type { zh } from '@/lib/i18n/catalogs/zh'

/** 三态：继承上一层的值、自己指定开、自己指定关。 */
export type TriState = 'inherit' | 'yes' | 'no'

/**
 * 三态下拉：继承 / 支持 / 不支持。
 *
 * 自定义模型弹窗的「思考」「工具调用」与开放平台的「工具调用」是同一种格子，
 * 文案由调用方给（两处的词不一样），选项顺序与取值这一份钉死。
 */
export function TriStateSelect({
  id,
  ariaLabel,
  value,
  onChange,
  labels,
}: {
  id: string
  /** 标签没写进格子的 aria-label 时用这个。 */
  ariaLabel: string
  value: TriState
  onChange: (value: TriState) => void
  /** 三项的文案：继承那项各弹窗叫法不同，支持/不支持也一样。 */
  labels: Record<TriState, keyof typeof zh>
}) {
  const { t } = useTranslation()
  return (
    <Select value={value} onValueChange={(next) => onChange(next as TriState)}>
      <SelectTrigger id={id} aria-label={ariaLabel}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {(Object.keys(labels) as TriState[]).map((state) => (
          <SelectItem key={state} value={state}>
            {t(labels[state])}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
