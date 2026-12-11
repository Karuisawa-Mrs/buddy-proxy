import { useState } from 'react'
import { getRouteApi } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { PageShell } from '@/components/layout/page-shell'
import {
  ErrorState,
  EmptyState,
  LoadingState,
} from '@/components/async-state'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { cn } from '@/lib/utils'
import { formatDateTime } from '@/lib/format'
import type { ListUpstreamErrorsResponse } from '@/gen/agentfacade/admin/v1/admin_pb'
import { useUpstreamErrors } from '@/features/upstream-errors/api'
import { zh } from '@/lib/i18n/catalogs/zh'

const route = getRouteApi('/_authenticated/errors')

// 时间窗。契约里的取值与后端 windowSince 对齐：today 是本地零点起，
// 24h / 7d 往回数固定一段，all 表示全部。
const WINDOWS = [
  { value: 'today', label: 'errors.windowToday' },
  { value: '24h', label: 'errors.window24h' },
  { value: '7d', label: 'errors.window7d' },
  { value: 'all', label: 'errors.windowAll' },
] as const

/**
 * 归类的机器名是后端分类器的词表。有标签的显示标签，没登记的照原样
 * 显示机器名 —— 后端加一个新归类，面板不至于显示空。
 */
type DictKey = keyof typeof zh

const KIND_LABEL_KEYS = [
  'region',
  'credential',
  'no-balance',
  'rate-limit',
  'timeout',
  'server',
  'request',
  'unreachable',
  'refused',
  'connection',
  'queued',
  'model',
  'quota',
  'pre-commit-silence',
  'unknown',
] as const

export function UpstreamErrorsPage() {
  const { t } = useTranslation()
  const search = route.useSearch()
  const navigate = route.useNavigate()

  // 默认看最近 24 小时：报错页是排查用的，一进来最关心刚发生的。
  const windowFilter = search.window ?? '24h'

  const errors = useUpstreamErrors({ window: windowFilter })

  const [kindFilter, setKindFilter] = useState('')

  return (
    <PageShell
      title={t('errors.title')}
      description={t('errors.description')}
      actions={
        <Select
          value={windowFilter}
          onValueChange={(value) =>
            navigate({
              search: (prev) => ({ ...prev, window: value }),
              replace: true,
            })
          }
        >
          <SelectTrigger className='w-36'>
            <SelectValue placeholder={t('errors.window')} />
          </SelectTrigger>
          <SelectContent>
            {WINDOWS.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {t(item.label)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    >
      <UpstreamErrorsView
        data={errors.data}
        isPending={errors.isPending}
        error={errors.error}
        onRetry={() => void errors.refetch()}
        kindFilter={kindFilter}
        onKindToggle={(kind) =>
          setKindFilter((prev) => (prev === kind ? '' : kind))
        }
      />
    </PageShell>
  )
}

/**
 * 页面本体，与路由解耦（测试直接渲染这一份）。
 *
 * 三块：按归类的合计卡（点一下按该归类过滤，再点取消）、分组表、状态。
 */
export function UpstreamErrorsView({
  data,
  isPending,
  error,
  onRetry,
  kindFilter,
  onKindToggle,
}: {
  data: ListUpstreamErrorsResponse | undefined
  isPending?: boolean
  error?: unknown
  onRetry?: () => void
  kindFilter: string
  onKindToggle: (kind: string) => void
}) {
  const { t } = useTranslation()

  const kindLabel = (kind: string): string => {
    const key = KIND_LABEL_KEYS.includes(kind as never)
      ? (`errors.kind.${kind}` as DictKey)
      : null
    return key ? t(key) : kind
  }

  const groups = data?.groups ?? []
  const rows = kindFilter
    ? groups.filter((group) => group.kind === kindFilter)
    : groups

  return (
    <div className='flex flex-col gap-4'>
      {data && data.byKind.length > 0 ? (
        <div className='flex flex-wrap gap-3'>
          {data.byKind.map((item) => (
            <button
              key={item.kind}
              type='button'
              aria-pressed={kindFilter === item.kind}
              onClick={() => onKindToggle(item.kind)}
              className={cn(
                'flex min-w-32 flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors',
                kindFilter === item.kind
                  ? 'border-primary bg-primary/10'
                  : 'hover:bg-muted/50'
              )}
            >
              <span className='text-sm text-muted-foreground'>
                {kindLabel(item.kind)}
              </span>
              <span className='font-mono text-2xl'>{Number(item.count)}</span>
            </button>
          ))}
        </div>
      ) : null}

      {isPending ? (
        <LoadingState label={t('errors.loading')} />
      ) : error ? (
        <ErrorState error={error} onRetry={onRetry} />
      ) : groups.length === 0 ? (
        <EmptyState title={t('errors.empty')} />
      ) : rows.length === 0 ? (
        <EmptyState title={t('errors.noMatching')} />
      ) : (
        <div className='rounded-md border'>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('errors.headerPlatform')}</TableHead>
                <TableHead>{t('errors.headerModel')}</TableHead>
                <TableHead>{t('errors.headerMessage')}</TableHead>
                <TableHead>{t('errors.headerKind')}</TableHead>
                <TableHead>{t('errors.headerStatus')}</TableHead>
                <TableHead>{t('errors.headerCount')}</TableHead>
                <TableHead>{t('errors.headerFirst')}</TableHead>
                <TableHead>{t('errors.headerLast')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((group, index) => (
                <TableRow key={index}>
                  <TableCell className='text-xs'>
                    {group.upstreamId || '—'}
                  </TableCell>
                  <TableCell className='font-mono text-xs'>
                    {group.model || '—'}
                  </TableCell>
                  <TableCell
                    className='max-w-80 truncate text-xs'
                    title={group.message}
                  >
                    {group.message || '—'}
                  </TableCell>
                  <TableCell className='text-xs'>
                    {kindLabel(group.kind)}
                  </TableCell>
                  <TableCell className='font-mono text-xs'>
                    {group.upstreamStatus || '—'}
                  </TableCell>
                  <TableCell className='font-mono text-xs'>
                    {Number(group.count)}
                  </TableCell>
                  <TableCell className='text-xs whitespace-nowrap'>
                    {formatDateTime(group.firstTs)}
                  </TableCell>
                  <TableCell className='text-xs whitespace-nowrap'>
                    {formatDateTime(group.lastTs)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}
