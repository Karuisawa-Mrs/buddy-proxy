import { getRouteApi } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { PageShell } from '@/components/layout/page-shell'
import {
  ErrorState,
  EmptyState,
  LoadingState,
} from '@/components/async-state'
import { Button } from '@/components/ui/button'
import { SegmentedFilter } from '@/components/segmented-filter'
import { WindowSelect } from '@/components/window-select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatDateTime } from '@/lib/format'
import type { ListUpstreamErrorsResponse } from '@/gen/agentfacade/admin/v1/admin_pb'
import {
  UPSTREAM_ERRORS_LIMIT,
  useUpstreamErrors,
} from '@/features/upstream-errors/api'

const route = getRouteApi('/_authenticated/errors')

// 时间窗。契约里的取值与后端 windowSince 对齐：today 是本地零点起，
// 24h / 7d 往回数固定一段，all 表示全部。
const WINDOWS = [
  { value: 'today', label: 'errors.windowToday' },
  { value: '24h', label: 'errors.window24h' },
  { value: '7d', label: 'errors.window7d' },
  { value: 'all', label: 'errors.windowAll' },
] as const

export function UpstreamErrorsPage() {
  const { t } = useTranslation()
  const search = route.useSearch()
  const navigate = route.useNavigate()

  // 默认看最近 24 小时：错误统计是排查用的，一进来最关心刚发生的。
  const windowFilter = search.window ?? '24h'
  const statusFilter = search.status ?? 0
  const offset = search.offset ?? 0
  const limit = UPSTREAM_ERRORS_LIMIT

  const errors = useUpstreamErrors({
    window: windowFilter,
    upstreamStatus: statusFilter,
    offset,
    limit,
  })

  return (
    <PageShell
      title={t('errors.title')}
      description={t('errors.description')}
      actions={
        <WindowSelect
          windows={WINDOWS}
          value={windowFilter}
          placeholder='errors.window'
          onChange={(value) =>
            navigate({
              search: (prev) => ({ ...prev, window: value, offset: undefined }),
              replace: true,
            })
          }
        />
      }
    >
      <UpstreamErrorsView
        data={errors.data}
        isPending={errors.isPending}
        error={errors.error}
        onRetry={() => void errors.refetch()}
        statusFilter={statusFilter}
        onStatusChange={(status) =>
          navigate({
            search: (prev) => ({
              ...prev,
              status: status > 0 ? status : undefined,
              offset: undefined,
            }),
            replace: true,
          })
        }
        offset={offset}
        limit={limit}
        onOffsetChange={(next) =>
          navigate({
            search: (prev) => ({
              ...prev,
              offset: next > 0 ? next : undefined,
            }),
            replace: true,
          })
        }
      />
    </PageShell>
  )
}

/**
 * 页面本体，与路由解耦（测试直接渲染这一份）。
 *
 * 三块：按状态码分的 TAB（由服务端 byStatus 给出，点击后按该状态码筛选）、
 * 分组表、分页。筛选与分页都由服务端算：groups 就是当前页。
 */
export function UpstreamErrorsView({
  data,
  isPending,
  error,
  onRetry,
  statusFilter,
  onStatusChange,
  offset,
  limit,
  onOffsetChange,
}: {
  data: ListUpstreamErrorsResponse | undefined
  isPending?: boolean
  error?: unknown
  onRetry?: () => void
  statusFilter: number
  onStatusChange: (status: number) => void
  offset: number
  limit: number
  onOffsetChange: (offset: number) => void
}) {
  const { t } = useTranslation()

  const groups = data?.groups ?? []
  const byStatus = data?.byStatus ?? []
  const total = Number(data?.total ?? 0n)
  const filtered = statusFilter !== 0
  const totalPages = Math.max(1, Math.ceil(total / limit))
  const page = Math.floor(offset / limit) + 1

  return (
    <div className='flex flex-col gap-4'>
      {data ? (
        <SegmentedFilter
          ariaLabel={t('errors.statusFilterAria')}
          value={String(statusFilter)}
          onChange={(value) => onStatusChange(Number(value))}
          options={[
            { value: '0', label: <span>{t('errors.allStatuses')}</span> },
            ...byStatus.map((item) => ({
              value: String(item.upstreamStatus),
              label: (
                <>
                  <span className='font-mono'>{item.upstreamStatus}</span>
                  <span className='font-mono text-xs text-muted-foreground'>
                    {Number(item.count)}
                  </span>
                </>
              ),
            })),
          ]}
        />
      ) : null}

      {isPending ? (
        <LoadingState label={t('errors.loading')} />
      ) : error ? (
        <ErrorState error={error} onRetry={onRetry} />
      ) : groups.length === 0 ? (
        <EmptyState
          title={filtered ? t('errors.noMatching') : t('errors.empty')}
        />
      ) : (
        <div className='rounded-md border'>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('errors.headerPlatform')}</TableHead>
                <TableHead>{t('errors.headerModel')}</TableHead>
                <TableHead>{t('errors.headerMessage')}</TableHead>
                <TableHead>{t('errors.headerStatus')}</TableHead>
                <TableHead>{t('errors.headerCount')}</TableHead>
                <TableHead>{t('errors.headerFirst')}</TableHead>
                <TableHead>{t('errors.headerLast')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {groups.map((group, index) => (
                <TableRow key={index}>
                  <TableCell className='text-xs'>
                    {group.upstreamId || '—'}
                  </TableCell>
                  <TableCell className='font-mono text-xs'>
                    {group.model || '—'}
                  </TableCell>
                  <TableCell
                    className='min-w-80 max-w-xl whitespace-pre-wrap break-all text-xs'
                    title={group.message}
                  >
                    {group.message || '—'}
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

      {!isPending && !error && total > 0 ? (
        <div className='flex items-center justify-end gap-3 text-sm'>
          <span className='text-muted-foreground'>
            {t('errors.totalGroups', { count: total })}
          </span>
          <span className='font-mono text-xs'>
            {page} / {totalPages}
          </span>
          <Button
            variant='outline'
            size='sm'
            disabled={offset <= 0}
            onClick={() => onOffsetChange(Math.max(0, offset - limit))}
          >
            {t('errors.prevPage')}
          </Button>
          <Button
            variant='outline'
            size='sm'
            disabled={offset + limit >= total}
            onClick={() => onOffsetChange(offset + limit)}
          >
            {t('errors.nextPage')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
