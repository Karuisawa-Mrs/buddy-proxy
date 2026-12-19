import { describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Code, ConnectError } from '@connectrpc/connect'
import type {
  ListUpstreamErrorsResponse,
  UpstreamErrorGroup,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { UpstreamErrorsView } from '@/features/upstream-errors'

function group(input: {
  upstreamId: string
  model: string
  upstreamStatus: number
  message: string
  count: bigint
}): UpstreamErrorGroup {
  return {
    upstreamId: input.upstreamId,
    model: input.model,
    upstreamStatus: input.upstreamStatus,
    message: input.message,
    count: input.count,
    firstTs: 1700000000000n,
    lastTs: 1700000001000n,
  } as UpstreamErrorGroup
}

const LONG_MESSAGE =
  'RegionError: not available in your country\nplease retry from another network region'

const DATA: ListUpstreamErrorsResponse = {
  groups: [
    group({
      upstreamId: 'qoder',
      model: 'qoder-claude-4-5',
      upstreamStatus: 403,
      message: LONG_MESSAGE,
      count: 12n,
    }),
    group({
      upstreamId: 'qoder',
      model: 'qoder-claude-4-5',
      upstreamStatus: 429,
      message: 'Too many requests',
      count: 5n,
    }),
    group({
      upstreamId: 'zcode',
      model: 'glm-5.3',
      upstreamStatus: 429,
      message: 'Rate limit exceeded',
      count: 3n,
    }),
  ],
  byStatus: [
    { upstreamStatus: 429, count: 8n },
    { upstreamStatus: 403, count: 12n },
  ],
  total: 3n,
} as unknown as ListUpstreamErrorsResponse

function renderView(
  props: Partial<Parameters<typeof UpstreamErrorsView>[0]> = {}
) {
  return render(
    <UpstreamErrorsView
      data={DATA}
      statusFilter={0}
      onStatusChange={vi.fn()}
      offset={0}
      limit={50}
      onOffsetChange={vi.fn()}
      {...props}
    />
  )
}

/**
 * 错误统计页的状态、状态码 TAB 与分页：加载中、出错、空要说得出来，
 * TAB 由服务端 byStatus 生成，分页按服务端 total 算并传 offset。
 */
describe('错误统计页', () => {
  it('还在取的时候显示加载中，不说「没有记录」', () => {
    renderView({
      data: undefined,
      isPending: true,
      statusFilter: 0,
      onStatusChange: vi.fn(),
      offset: 0,
      limit: 50,
      onOffsetChange: vi.fn(),
    })
    expect(screen.getByText('正在加载报错…')).toBeInTheDocument()
    expect(
      screen.queryByText('这段时间没有上游拒绝的记录')
    ).not.toBeInTheDocument()
  })

  it('取失败的时候显示错误，不说「没有记录」', () => {
    renderView({
      data: undefined,
      error: new ConnectError('炸了', Code.Internal),
      onRetry: () => {},
    })
    expect(screen.getByText(/网关内部错误/)).toBeInTheDocument()
    expect(
      screen.queryByText('这段时间没有上游拒绝的记录')
    ).not.toBeInTheDocument()
  })

  it('真的是空的时候才说这段时间没有上游拒绝的记录', () => {
    renderView({
      data: {
        groups: [],
        byStatus: [],
        total: 0n,
      } as unknown as ListUpstreamErrorsResponse,
    })
    expect(
      screen.getByText('这段时间没有上游拒绝的记录')
    ).toBeInTheDocument()
    expect(screen.queryByText('没有这个状态的记录')).not.toBeInTheDocument()
  })

  it('列表显示服务端给的行与完整消息，不再有归类列', () => {
    renderView()
    expect(screen.getByText(/RegionError: not available/)).toBeInTheDocument()
    expect(screen.getByText('Too many requests')).toBeInTheDocument()
    expect(screen.getByText('Rate limit exceeded')).toBeInTheDocument()
    expect(
      screen.queryByRole('columnheader', { name: '归类' })
    ).not.toBeInTheDocument()
    // 旧场景标签不再出现。
    expect(screen.queryByText('地区不可用')).not.toBeInTheDocument()
    expect(screen.queryByText('被限流')).not.toBeInTheDocument()

    const cell = screen.getByText(/RegionError: not available/).closest('td')
    expect(cell).not.toBeNull()
    expect(cell?.getAttribute('title')).toBe(LONG_MESSAGE)
    expect(cell?.className).toContain('whitespace-pre-wrap')
    expect(cell?.className).toContain('break-all')
    expect(cell?.className).not.toContain('truncate')
  })

  it('TAB 是「全部」加服务端 byStatus 的每个状态码与次数，顺序照服务端', () => {
    renderView()
    const tabs = screen.getAllByRole('radio')
    expect(tabs).toHaveLength(3)
    expect(tabs[0]).toHaveTextContent('全部')
    expect(tabs[0]).toHaveAttribute('aria-checked', 'true')
    expect(tabs[1]).toHaveTextContent('429')
    expect(tabs[1]).toHaveTextContent('8')
    expect(tabs[2]).toHaveTextContent('403')
    expect(tabs[2]).toHaveTextContent('12')
  })

  it('点某个状态码 TAB 把该状态码交给回调，点全部交回 0', async () => {
    const user = userEvent.setup()
    const onStatusChange = vi.fn()
    renderView({ onStatusChange })

    await user.click(screen.getByRole('radio', { name: /429/ }))
    expect(onStatusChange).toHaveBeenCalledWith(429)

    await user.click(screen.getByRole('radio', { name: '全部' }))
    expect(onStatusChange).toHaveBeenCalledWith(0)
  })

  it('筛选组按单选组走键盘：只有选中那档在 Tab 序列，方向键换档并带走焦点', async () => {
    const user = userEvent.setup()
    const onStatusChange = vi.fn()
    renderView({ onStatusChange })

    const all = screen.getByRole('radio', { name: '全部' })
    const rateLimited = screen.getByRole('radio', { name: /429/ })
    // 组里只有一档能被 Tab 停住，其余靠方向键走。
    expect(all).toHaveAttribute('tabindex', '0')
    expect(rateLimited).toHaveAttribute('tabindex', '-1')

    all.focus()
    await user.keyboard('{ArrowRight}')
    expect(onStatusChange).toHaveBeenLastCalledWith(429)
    expect(rateLimited).toHaveFocus()

    await user.keyboard('{ArrowLeft}')
    expect(onStatusChange).toHaveBeenLastCalledWith(0)
    expect(all).toHaveFocus()
  })

  it('筛选生效时对应 TAB 选中，且不按状态码在页内二次过滤', () => {
    renderView({ statusFilter: 429 })
    expect(screen.getByRole('radio', { name: /429/ })).toHaveAttribute(
      'aria-checked',
      'true'
    )
    expect(screen.getByRole('radio', { name: '全部' })).toHaveAttribute(
      'aria-checked',
      'false'
    )
    expect(screen.getByText('Too many requests')).toBeInTheDocument()
    expect(screen.getByText('Rate limit exceeded')).toBeInTheDocument()
  })

  it('筛选后没有行时说没有这个状态的记录，不是「这段时间没有」', () => {
    renderView({
      statusFilter: 429,
      data: {
        groups: [],
        byStatus: [{ upstreamStatus: 429, count: 0n }],
        total: 0n,
      } as unknown as ListUpstreamErrorsResponse,
    })
    expect(screen.getByText('没有这个状态的记录')).toBeInTheDocument()
    expect(
      screen.queryByText('这段时间没有上游拒绝的记录')
    ).not.toBeInTheDocument()
  })

  it('按 total 显示总组数，首页上一页禁用，翻页回调传 offset', async () => {
    const user = userEvent.setup()
    const onOffsetChange = vi.fn()
    renderView({
      data: {
        groups: DATA.groups,
        byStatus: DATA.byStatus,
        total: 120n,
      } as unknown as ListUpstreamErrorsResponse,
      onOffsetChange,
    })

    expect(screen.getByText('共 120 组')).toBeInTheDocument()
    expect(screen.getByText('1 / 3')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '上一页' })).toBeDisabled()
    const next = screen.getByRole('button', { name: '下一页' })
    expect(next).toBeEnabled()
    await user.click(next)
    expect(onOffsetChange).toHaveBeenCalledWith(50)

    cleanup()
    renderView({
      data: {
        groups: DATA.groups,
        byStatus: DATA.byStatus,
        total: 120n,
      } as unknown as ListUpstreamErrorsResponse,
      offset: 50,
      onOffsetChange,
    })
    expect(screen.getByText('2 / 3')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '上一页' }))
    expect(onOffsetChange).toHaveBeenCalledWith(0)

    cleanup()
    renderView({
      data: {
        groups: DATA.groups,
        byStatus: DATA.byStatus,
        total: 120n,
      } as unknown as ListUpstreamErrorsResponse,
      offset: 100,
      onOffsetChange,
    })
    expect(screen.getByText('3 / 3')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '下一页' })).toBeDisabled()
  })
})
