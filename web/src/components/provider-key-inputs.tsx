import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { ProviderKeyField } from '@/features/accounts/provider-key-fields'

/**
 * 填凭据的那几格。
 *
 * 格子是什么、几格由服务端的种类声明说（见 provider-key-fields）；这里只管
 * 怎么摆：一格一个带标签的密码框，位置就是 key 数组的顺序。空着的那一格表示
 * 保持不变（不是清掉）—— 面板读不回密钥原文，空提交不能等于删除。
 */
export function ProviderKeyInputs({
  fields,
  idPrefix = '',
  values,
  onChange,
  className = 'grid gap-3',
}: {
  fields: ProviderKeyField[]
  /** 输入框 id 的前缀：同一页上有两个平台的格子时靠它分开。 */
  idPrefix?: string
  /** 每一格的原文：下标就是位置。 */
  values: string[]
  /** 改某一格：下标 + 新原文。 */
  onChange: (index: number, value: string) => void
  /** 外层容器那几格排布（写出入口径不同，默认竖排）。 */
  className?: string
}) {
  return (
    <div className={className}>
      {fields.map((field, index) => (
        <div className='grid gap-2' key={field.id}>
          <Label htmlFor={`${idPrefix}${field.id}`}>{field.label}</Label>
          <Input
            id={`${idPrefix}${field.id}`}
            type='password'
            placeholder={field.placeholder}
            value={values[index] ?? ''}
            onChange={(event) => onChange(index, event.target.value)}
            className='font-mono text-xs'
            autoComplete='off'
          />
          {field.hint ? (
            <p className='text-xs text-muted-foreground'>{field.hint}</p>
          ) : null}
        </div>
      ))}
    </div>
  )
}
