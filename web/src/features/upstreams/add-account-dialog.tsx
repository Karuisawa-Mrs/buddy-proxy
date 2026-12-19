import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ProviderKeyInputs } from '@/components/provider-key-inputs'
import type { ProviderKeyField } from '@/features/accounts/provider-key-fields'

/**
 * 在一个平台下加一个账号。
 *
 * 平台是表里的一行（插件注册平台与自建平台）；能加的是账号 —— 同一个
 * 平台下可以有好几个（主账号与 M plan、中转站的每个租户）。
 *
 * 别名可以不给：不给就由服务端起一个（「账号 2」这种）。
 */
export function AddAccountDialog({
  open,
  platform,
  platformLabel,
  onSubmit,
  onOpenChange,
  pending,
}: {
  open: boolean
  /** 在哪个平台下加：九个模板之一的 id。 */
  platform: string
  /** 这个平台叫什么，给人看。 */
  platformLabel: string
  onSubmit: (input: { platform: string; alias: string }) => void
  onOpenChange: (open: boolean) => void
  pending: boolean
}) {
  const { t } = useTranslation()
  const [alias, setAlias] = useState('')

  const reset = () => setAlias('')

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset()
        onOpenChange(next)
      }}
    >
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle className='flex items-center gap-2'>
            <Plus className='size-4' />
            {t('upstreams.addAccountTitle')}
          </DialogTitle>
          <DialogDescription>
            {t('upstreams.addAccountDescription', { platform: platformLabel })}
          </DialogDescription>
        </DialogHeader>
        <AliasField
          id='account-alias'
          value={alias}
          onChange={setAlias}
          onEnter={() => {
            if (pending) return
            onSubmit({ platform, alias: alias.trim() })
          }}
        />
        <DialogFooter>
          <Button
            variant='outline'
            onClick={() => {
              reset()
              onOpenChange(false)
            }}
          >
            {t('upstreams.cancel')}
          </Button>
          <Button
            disabled={pending}
            onClick={() => onSubmit({ platform, alias: alias.trim() })}
          >
            {t('upstreams.add')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * 开放平台新增账号：同一张弹窗里填可选别名与凭据格子，提交时前端按顺序
 * 调 AddAccount → SetProviderKeys（不新增后端接口）。
 */
export function AddAccountKeyDialog({
  open,
  platformLabel,
  fields,
  onSubmit,
  onOpenChange,
  pending,
}: {
  open: boolean
  platformLabel: string
  fields: ProviderKeyField[]
  onSubmit: (input: { alias: string; keys: string[] }) => void
  onOpenChange: (open: boolean) => void
  pending: boolean
}) {
  const { t } = useTranslation()
  const [alias, setAlias] = useState('')
  const [values, setValues] = useState<string[]>([])

  const reset = () => {
    setAlias('')
    setValues([])
  }
  const keys = fields.map((_, index) => values[index] ?? '')
  const hasKey = keys.some((value) => value.trim() !== '')

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset()
        onOpenChange(next)
      }}
    >
      <DialogContent className='sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle className='flex items-center gap-2'>
            <Plus className='size-4' />
            {t('upstreams.addAccountTitle')}
          </DialogTitle>
          <DialogDescription>
            {t('upstreams.addAccountDescription', { platform: platformLabel })}
          </DialogDescription>
        </DialogHeader>
        <div className='grid gap-3'>
          <AliasField id='open-account-alias' value={alias} onChange={setAlias} />
          <ProviderKeyInputs
            fields={fields}
            idPrefix='open-account-'
            values={values}
            onChange={(index, value) =>
              setValues((prev) => {
                const next = [...prev]
                next[index] = value
                return next
              })
            }
            className='grid gap-3'
          />
        </div>
        <DialogFooter>
          <Button
            variant='outline'
            onClick={() => {
              reset()
              onOpenChange(false)
            }}
          >
            {t('upstreams.cancel')}
          </Button>
          <Button
            disabled={pending || !hasKey}
            onClick={() =>
              onSubmit({ alias: alias.trim(), keys })
            }
          >
            {t('upstreams.add')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * 别名那一格：两个新增账号的弹窗都有它。
 *
 * 别名可以不给：不给就由服务端起一个。按回车提交只在第一个弹窗里（那里别名的
 * 下一步就是提交）；第二个还要填凭据，回车不该先交出去。
 */
function AliasField({
  id,
  value,
  onChange,
  onEnter,
}: {
  id: string
  value: string
  onChange: (value: string) => void
  onEnter?: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className='grid gap-2'>
      <Label htmlFor={id}>{t('upstreams.aliasLabel')}</Label>
      <Input
        id={id}
        value={value}
        placeholder={t('upstreams.aliasPlaceholder')}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={
          onEnter
            ? (event) => {
                if (event.key !== 'Enter') return
                onEnter()
              }
            : undefined
        }
      />
      <p className='text-xs text-muted-foreground'>
        {t('upstreams.aliasHint')}
      </p>
    </div>
  )
}
