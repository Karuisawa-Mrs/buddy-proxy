import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  type ColumnDef,
  type SortingState,
  type VisibilityState,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
} from '@tanstack/react-table'
import { GripVertical } from 'lucide-react'
import type { UsageEvent } from '@/gen/agentfacade/admin/v1/admin_pb'
import { type NavigateFn, useTableUrlState } from '@/hooks/use-table-url-state'
import {
  DataTableColumnHeader,
  DataTablePagination,
  DataTableToolbar,
} from '@/components/data-table'
import { ErrorState, LoadingState } from '@/components/async-state'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatCompact, formatDateTime, formatMillis } from '@/lib/format'
import {
  moveColumn,
  normalizeColumnOrder,
  readColumnOrder,
  writeColumnOrder,
} from '@/features/usage/prefs'

// Radix 的 Select 不让用空字符串当值，用一个哨兵表示「不筛」。
const ALL = '__all__'

type UsageTableProps = {
  data: UsageEvent[]
  /** 明细还在取。 */
  isPending?: boolean
  /** 明细取失败了。 */
  error?: unknown
  onRetry?: () => void
  search: Record<string, unknown>
  navigate: NavigateFn
  upstreamOptions: { label: string; value: string }[]
  modelOptions: { label: string; value: string }[]
  /** 实时刷新开着吗。 */
  live?: boolean
  onLiveChange?: (live: boolean) => void
}

/** 会话 id 太长，表格里只显示头尾。 */
function shortSession(id: string | undefined): string {
  if (!id) return '—'
  if (id.length <= 12) return id
  return `${id.slice(0, 6)}…${id.slice(-4)}`
}

/** 平均速度：输出令牌除以耗时。量不出来就是 0。 */
function tokensPerSecond(event: UsageEvent): number {
  const ms = Number(event.latencyMs)
  if (!Number.isFinite(ms) || ms <= 0) return 0
  return Number(event.completionTokens) / (ms / 1000)
}

/**
 * 缓存命中率：命中缓存的输入占全部输入的几成。
 *
 * 钳在 100% 以内：上游有两种口径（OpenAI 的 prompt_tokens 含缓存、
 * Anthropic 的 input_tokens 不含），碰上口径混着报的时候算出来的比例可能
 * 超过 1 —— 面板上显示 130% 是错的，宁可显示 100%。
 */
function cacheHitRate(event: UsageEvent): number {
  const total = Number(event.promptTokens)
  if (!Number.isFinite(total) || total <= 0) return 0
  const rate = Number(event.cachedTokens) / total
  return Math.min(1, Math.max(0, rate))
}

export function UsageTable({
  data,
  isPending,
  error,
  onRetry,
  search,
  navigate,
  upstreamOptions,
  modelOptions,
  live = true,
  onLiveChange,
}: UsageTableProps) {
  const { t } = useTranslation()
  const [sorting, setSorting] = useState<SortingState>([])
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({})

  const {
    columnFilters,
    onColumnFiltersChange,
    pagination,
    onPaginationChange,
    globalFilter,
    onGlobalFilterChange,
    ensurePageInRange,
  } = useTableUrlState({
    search,
    navigate,
    pagination: { defaultPage: 1, defaultPageSize: 20 },
    globalFilter: { enabled: true, key: 'q' },
    columnFilters: [
      { columnId: 'upstream', searchKey: 'upstream', type: 'string' },
      { columnId: 'model', searchKey: 'model', type: 'string' },
    ],
  })

  const columns = useMemo<ColumnDef<UsageEvent>[]>(
    () => [
      {
        id: 'ts',
        accessorKey: 'ts',
        header: t('usage.headerTime'),
        cell: ({ row }) => (
          <span className='font-mono text-xs whitespace-nowrap'>
            {formatDateTime(row.original.ts)}
          </span>
        ),
      },
      {
        id: 'upstream',
        accessorKey: 'upstreamId',
        header: t('usage.headerPlatform'),
        filterFn: 'equalsString',
        cell: ({ row }) => (
          <span className='text-xs'>{row.original.upstreamId || '—'}</span>
        ),
      },
      {
        id: 'model',
        accessorKey: 'model',
        header: t('usage.headerModel'),
        filterFn: 'equalsString',
        cell: ({ row }) => (
          <span className='font-mono text-xs'>{row.original.model || '—'}</span>
        ),
      },
      {
        id: 'agent',
        accessorKey: 'agent',
        header: t('usage.headerAgent'),
        cell: ({ row }) => (
          <span className='text-xs'>{row.original.agent || '—'}</span>
        ),
      },
      {
        id: 'session',
        accessorKey: 'sessionId',
        header: t('usage.headerSession'),
        cell: ({ row }) => (
          <span className='font-mono text-xs' title={row.original.sessionId}>
            {shortSession(row.original.sessionId)}
          </span>
        ),
      },
      {
        id: 'parentSession',
        accessorKey: 'parentSessionId',
        // The direct parent of that request. The card above rolls the whole
        // chain up into the main session.
        header: t('usage.headerParentSession'),
        cell: ({ row }) => (
          <span className='font-mono text-xs' title={row.original.parentSessionId}>
            {row.original.parentSessionId
              ? shortSession(row.original.parentSessionId)
              : t('usage.mainAgent')}
          </span>
        ),
      },
      {
        id: 'agentName',
        accessorKey: 'agentName',
        header: t('usage.headerAgentName'),
        cell: ({ row }) => (
          <span className='text-xs'>{row.original.agentName || '—'}</span>
        ),
      },
      {
        id: 'client',
        accessorKey: 'client',
        header: t('usage.headerClient'),
        cell: ({ row }) => (
          <span className='text-xs'>{row.original.client || '—'}</span>
        ),
      },
      {
        id: 'input',
        accessorKey: 'promptTokens',
        header: t('usage.headerInput'),
        cell: ({ row }) => (
          <span className='font-mono text-xs whitespace-nowrap'>
            {formatCompact(row.original.promptTokens)}
          </span>
        ),
      },
      {
        id: 'cached',
        accessorKey: 'cachedTokens',
        header: t('usage.headerCached'),
        cell: ({ row }) => {
          const cached = Number(row.original.cachedTokens)
          if (!cached) return <span className='text-xs'>—</span>
          return (
            <span
              className='font-mono text-xs whitespace-nowrap'
              title={t('usage.cachedHint', {
                total: formatCompact(row.original.promptTokens),
                cached: formatCompact(cached),
              })}
            >
              {formatCompact(cached)}
              {/* 括号隔开：不然「952」和「0%」连在一起看着像「9520%」。 */}
              <span className='ms-1 text-muted-foreground'>
                ({Math.round(cacheHitRate(row.original) * 100)}%)
              </span>
            </span>
          )
        },
      },
      {
        id: 'output',
        accessorKey: 'completionTokens',
        header: t('usage.headerOutput'),
        cell: ({ row }) => (
          <span className='font-mono text-xs whitespace-nowrap'>
            {formatCompact(row.original.completionTokens)}
            {row.original.reasoningTokens > 0n
              ? ` / ${formatCompact(row.original.reasoningTokens)}`
              : ''}
          </span>
        ),
      },
      {
        id: 'speed',
        accessorFn: (row) => tokensPerSecond(row),
        header: t('usage.headerSpeed'),
        cell: ({ row }) => {
          const speed = tokensPerSecond(row.original)
          if (!speed) return <span className='text-xs'>—</span>
          return (
            <span className='font-mono text-xs whitespace-nowrap'>
              {speed.toFixed(1)} tok/s
            </span>
          )
        },
      },
      {
        id: 'ttft',
        accessorKey: 'ttftMs',
        header: t('usage.headerTtft'),
        cell: ({ row }) => {
          const ttft = Number(row.original.ttftMs)
          // 0 = 没量到（老行、失败、非流式）：不拿总耗时冒充首字时间。
          if (!ttft) return <span className='text-xs'>—</span>
          return (
            <span className='font-mono text-xs whitespace-nowrap'>
              {formatMillis(ttft)}
            </span>
          )
        },
      },
      {
        id: 'latency',
        accessorKey: 'latencyMs',
        header: t('usage.headerLatency'),
        cell: ({ row }) => (
          <span className='font-mono text-xs whitespace-nowrap'>
            {formatMillis(row.original.latencyMs)}
          </span>
        ),
      },
      {
        id: 'status',
        accessorKey: 'status',
        header: t('usage.headerStatus'),
        cell: ({ row }) => (
          <div className='grid gap-0.5'>
            <span className='text-xs'>{row.original.status || '—'}</span>
            {row.original.error ? (
              <span className='text-xs text-destructive'>
                {row.original.error}
              </span>
            ) : null}
          </div>
        ),
      },
    ],
    [t]
  )

  // 已知有哪些列：直接从列定义里取，不另抄一份名单（抄两份迟早会漏）。
  const knownColumnIds = useMemo(
    () => columns.map((column) => column.id ?? '').filter(Boolean),
    [columns]
  )
  // 列顺序：上次拖出来的排法（在本地存着），没有就用默认的。
  const [columnOrder, setColumnOrder] = useState<string[]>(() =>
    normalizeColumnOrder(readColumnOrder(), knownColumnIds)
  )
  // 面板加了新列（本地存的那份顺序里没有）：补到后面，别把新列弄丢。
  useEffect(() => {
    setColumnOrder((prev) => {
      const next = normalizeColumnOrder(prev, knownColumnIds)
      return next.join(',') === prev.join(',') ? prev : next
    })
  }, [knownColumnIds])

  const table = useReactTable({
    data,
    columns,
    state: {
      sorting,
      pagination,
      columnFilters,
      columnVisibility,
      columnOrder,
      globalFilter: globalFilter ?? '',
    },
    onSortingChange: setSorting,
    onPaginationChange,
    onColumnFiltersChange,
    onColumnVisibilityChange: setColumnVisibility,
    onColumnOrderChange: setColumnOrder,
    onGlobalFilterChange,
    globalFilterFn: 'includesString',
    getPaginationRowModel: getPaginationRowModel(),
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getSortedRowModel: getSortedRowModel(),
  })

  // 页码超出范围就退回第一页（放在 effect 里，render 的时候别改路由）。
  useEffect(() => {
    ensurePageInRange(table.getPageCount())
  }, [table, ensurePageInRange])

  const filterValue = (columnId: string) => {
    const found = columnFilters.find((item) => item.id === columnId)
    const value = found?.value
    return typeof value === 'string' && value !== '' ? value : ALL
  }

  // ── 拖动表头调列序 ───────────────────────────────────────────────────
  //
  // 拖的是表头左边那个手柄，不是表头本身：表头上还有排序菜单，抢走点击
  // 就没法排序了。手柄用 Pointer Events（触屏上 draggable 不触发）。
  //
  // 落点按几何位置判：指针在哪个表头格上，就是落到那一列（elementFromPoint
  // 命中的是手柄自己也没关系，往上找一层表头格就是）。不靠 ref 记表头位置
  // —— 那样表头一重排就可能对不上。
  const [drag, setDrag] = useState<{ id: string; overId: string } | null>(null)
  // 拖动过程里读的是最新的一份（监听器挂在 window 上，别闭包住旧的）。
  // 写的时候两处一起写：不在 render 期改 ref，也就不会有一帧旧值。
  const dragRef = useRef<{ id: string; overId: string } | null>(null)
  // 拖动期间挂在 window 上的那些监听器：结束时摘掉。
  const detachRef = useRef<(() => void) | null>(null)

  /** 指针落在哪一列上。 */
  const columnAt = useCallback((clientX: number, clientY: number): string | null => {
    const el = document.elementFromPoint(clientX, clientY)
    const cell = el?.closest('th[data-column-id]') as HTMLElement | null
    return cell?.dataset.columnId ?? null
  }, [])

  const commitOrder = useCallback(
    (from: number, to: number) => {
      if (from < 0 || to < 0 || from === to) return
      const next = moveColumn(columnOrder, from, to)
      setColumnOrder(next)
      writeColumnOrder(next)
    },
    [columnOrder]
  )

  /** 拖到一半结束：摘监听、清拖拽态，落位就落位。 */
  const endDrag = useCallback(() => {
    detachRef.current?.()
    detachRef.current = null
    const current = dragRef.current
    dragRef.current = null
    setDrag(null)
    if (!current) return
    const from = columnOrder.indexOf(current.id)
    const to = columnOrder.indexOf(current.overId)
    if (from < 0 || to < 0 || from === to) return
    const next = moveColumn(columnOrder, from, to)
    setColumnOrder(next)
    writeColumnOrder(next)
  }, [columnOrder])

  /**
   * 开始拖：把监听器**当场**挂到 window 上。
   *
   * 不放在 effect 里：effect 是被动触发的，而 pointermove 紧跟在 pointerdown
   * 后面（人手一按就动），effect 还没跑，那一帧移动就丢了 —— 表现是「拖了
   * 没反应」。当场挂上就没有这个空档。
   */
  const startDrag = useCallback(
    (columnId: string) => {
      const current = { id: columnId, overId: columnId }
      dragRef.current = current
      setDrag(current)
      const onMove = (event: PointerEvent) => {
        const now = dragRef.current
        if (!now) return
        const over = columnAt(event.clientX, event.clientY)
        if (!over || over === now.overId) return
        dragRef.current = { id: now.id, overId: over }
        setDrag(dragRef.current)
      }
      const onUp = () => endDrag()
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
      // 不监听 window 的 blur：页面失焦在很多场合都会来（点别处、切窗口），
      // 它会把正在进行的拖拽直接收掉。指针在窗口外松开由 pointercancel 兜。
      detachRef.current = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
      }
    },
    [columnAt, endDrag]
  )

  // 页面在拖到一半被换掉：把监听器摘了，别让它一直挂着。
  useEffect(
    () => () => {
      detachRef.current?.()
    },
    []
  )

  return (
    <div className='flex flex-col gap-4'>
      <DataTableToolbar
        table={table}
        searchPlaceholder={t('usage.searchPlaceholder')}
        extra={
          <>
            <Select
              value={filterValue('upstream')}
              onValueChange={(value) =>
                table
                  .getColumn('upstream')
                  ?.setFilterValue(value === ALL ? undefined : value)
              }
            >
              <SelectTrigger className='h-8 w-40'>
                <SelectValue placeholder={t('usage.allPlatforms')} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>{t('usage.allPlatforms')}</SelectItem>
                {upstreamOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={filterValue('model')}
              onValueChange={(value) =>
                table
                  .getColumn('model')
                  ?.setFilterValue(value === ALL ? undefined : value)
              }
            >
              <SelectTrigger className='h-8 w-40'>
                <SelectValue placeholder={t('usage.allModels')} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>{t('usage.allModels')}</SelectItem>
                {modelOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <label className='flex items-center gap-2 ps-1 text-xs text-muted-foreground'>
              <Switch
                checked={live}
                onCheckedChange={(value) => onLiveChange?.(value)}
                aria-label={t('usage.liveRefresh')}
              />
              {t('usage.liveRefresh')}
            </label>
          </>
        }
      />

      {isPending ? (
        <LoadingState label={t('usage.loadingEvents')} />
      ) : error ? (
        <ErrorState error={error} onRetry={onRetry} />
      ) : (
        <>
          <div className='rounded-md border'>
            <Table>
              <TableHeader>
                {table.getHeaderGroups().map((headerGroup) => (
                  <TableRow key={headerGroup.id}>
                    {headerGroup.headers.map((header) => {
                      const columnId = header.column.id
                      const isOver = drag?.overId === columnId && drag.id !== columnId
                      return (
                        <TableHead
                          key={header.id}
                          data-column-id={columnId}
                          className={isOver ? 'ring-2 ring-primary' : undefined}
                        >
                          <div className='flex items-center gap-1'>
                            <button
                              type='button'
                              title={t('usage.reorderColumn')}
                              aria-label={t('usage.reorderColumn')}
                              className='shrink-0 cursor-grab touch-none rounded p-0.5 text-muted-foreground/60 hover:text-muted-foreground active:cursor-grabbing'
                              onPointerDown={(event) => {
                                if (event.button !== 0 || !event.isPrimary) return
                                startDrag(columnId)
                                event.currentTarget.setPointerCapture?.(event.pointerId)
                              }}
                              onKeyDown={(event) => {
                                if (!event.altKey) return
                                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
                                  return
                                }
                                // 方向键一律先拦下来：Alt + ← 是浏览器的后退，
                                // 到头也不该把这一页带回去。
                                event.preventDefault()
                                const from = columnOrder.indexOf(columnId)
                                if (event.key === 'ArrowLeft' && from > 0) {
                                  commitOrder(from, from - 1)
                                }
                                if (
                                  event.key === 'ArrowRight' &&
                                  from < columnOrder.length - 1
                                ) {
                                  commitOrder(from, from + 1)
                                }
                              }}
                            >
                              <GripVertical className='size-3.5' aria-hidden />
                            </button>
                            {header.isPlaceholder ? null : header.column.getCanSort() ? (
                              <DataTableColumnHeader
                                column={header.column}
                                title={String(header.column.columnDef.header ?? '')}
                              />
                            ) : (
                              flexRender(
                                header.column.columnDef.header,
                                header.getContext()
                              )
                            )}
                          </div>
                        </TableHead>
                      )
                    })}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {table.getRowModel().rows.length === 0 ? (
                  <TableRow>
                    <TableCell
                      colSpan={table.getAllColumns().length}
                      className='h-24 text-center text-muted-foreground'
                    >
                      {t('usage.noMatching')}
                    </TableCell>
                  </TableRow>
                ) : (
                  table.getRowModel().rows.map((row) => (
                    <TableRow key={row.id}>
                      {row.getVisibleCells().map((cell) => (
                        <TableCell key={cell.id}>
                          {flexRender(
                            cell.column.columnDef.cell,
                            cell.getContext()
                          )}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
          <DataTablePagination table={table} />
        </>
      )}
    </div>
  )
}
