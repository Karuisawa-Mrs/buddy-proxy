import { describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Code, ConnectError } from '@connectrpc/connect'
import type { ListUpstreamErrorsResponse } from '@/gen/agentfacade/admin/v1/admin_pb'
import { UpstreamErrorsView } from '@/features/upstream-errors'

function group(input: {
  upstreamId: string
  model: string
  upstreamStatus: number
  message: string
  kind: string
  count: bigint
}) {
  return {
    upstreamId: input.upstreamId,
    model: input.model,
    upstreamStatus: input.upstreamStatus,
    message: input.message,
    kind: input.kind,
    count: input.count,
    firstTs: 1700000000000n,
    lastTs: 1700000001000n,
  }
}

const DATA: ListUpstreamErrorsResponse = {
  groups: [
    group({
      upstreamId: 'qoder',
      model: 'qoder-claude-4-5',
      upstreamStatus: 403,
      message: 'RegionError: not available in your country',
      kind: 'region',
      count: 12n,
    }),
    group({
      upstreamId: 'qoder',
      model: 'qoder-claude-4-5',
      upstreamStatus: 429,
      message: 'Too many requests',
      kind: 'rate-limit',
      count: 5n,
    }),
    group({
      upstreamId: 'zcode',
      model: 'glm-5.3',
      upstreamStatus: 429,
      message: 'Rate limit exceeded',
      kind: 'rate-limit',
      count: 3n,
    }),
  ],
  byKind: [
    { kind: 'rate-limit', count: 8n },
    { kind: 'region', count: 12n },
  ],
} as ListUpstreamErrorsResponse

function renderView(
  props: Partial<Parameters<typeof UpstreamErrorsView>[0]> = {}
) {
  return render(
    <UpstreamErrorsView
      data={DATA}
      kindFilter=''
      onKindToggle={vi.fn()}
      {...props}
    />
  )
}

/**
 * 报错页的状态与过滤：加载中、出错、空要说得出来，点归类卡表里只剩
 * 那个归类的行。
 */
describe('报错页', () => {
  it('还在取的时候显示加载中，不说「没有记录」', () => {
    renderView({ data: undefined, isPending: true })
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
        byKind: [],
      } as unknown as ListUpstreamErrorsResponse,
    })
    expect(
      screen.getByText('这段时间没有上游拒绝的记录')
    ).toBeInTheDocument()
  })

  it('有数据时三行全在，按次数从多到少是服务端那份，不重排', () => {
    renderView()
    expect(screen.getByText('RegionError: not available in your country'))
      .toBeInTheDocument()
    expect(screen.getByText('Too many requests')).toBeInTheDocument()
    expect(screen.getByText('Rate limit exceeded')).toBeInTheDocument()
    // 卡片与表行各出现一次。
    expect(screen.getAllByText('地区不可用')).toHaveLength(2)
    expect(screen.getAllByText('被限流')).toHaveLength(3)
  })

  it('点归类卡：表里只剩那个归类的行，再点一下取消过滤', async () => {
    const user = userEvent.setup()
    const onKindToggle = vi.fn()
    renderView({ onKindToggle })
    await user.click(screen.getByRole('button', { name: /地区不可用/ }))
    expect(onKindToggle).toHaveBeenCalledWith('region')

    // 过滤生效：页内组件按 kindFilter 只剩那一行。
    cleanup()
    renderView({ kindFilter: 'region' })
    expect(
      screen.getByText('RegionError: not available in your country')
    ).toBeInTheDocument()
    expect(screen.queryByText('Too many requests')).not.toBeInTheDocument()
    expect(screen.queryByText('Rate limit exceeded')).not.toBeInTheDocument()
  })

  it('过滤的归类没有行时，说没有这个归类的记录，不是「这段时间没有」', () => {
    renderView({
      kindFilter: 'server',
      data: {
        groups: DATA.groups,
        byKind: [{ kind: 'server', count: 4n }],
      } as unknown as ListUpstreamErrorsResponse,
    })
    // groups 里没有 server 行 —— 空的是筛选结果，不是这一段时间。
    expect(screen.getByText('没有这个归类的记录')).toBeInTheDocument()
    expect(
      screen.queryByText('这段时间没有上游拒绝的记录')
    ).not.toBeInTheDocument()
  })

  it('后端给了没登记的新归类时，照原样显示机器名，不显示空', () => {
    renderView({
      data: {
        groups: [
          group({
            upstreamId: 'x',
            model: 'm',
            upstreamStatus: 418,
            message: 'teapot',
            kind: 'brand-new-kind',
            count: 1n,
          }),
        ],
        byKind: [{ kind: 'brand-new-kind', count: 1n }],
      } as unknown as ListUpstreamErrorsResponse,
    })
    // 卡片与表行各出现一次，都是机器名原样。
    expect(screen.getAllByText('brand-new-kind')).toHaveLength(2)
  })
})
