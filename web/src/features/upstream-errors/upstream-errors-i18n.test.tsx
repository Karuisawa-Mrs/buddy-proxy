import { afterEach, describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { setLang } from '@/lib/i18n'
import type { ListUpstreamErrorsResponse } from '@/gen/agentfacade/admin/v1/admin_pb'
import { UpstreamErrorsView } from '@/features/upstream-errors'

const DATA = {
  groups: [
    {
      upstreamId: 'qoder',
      model: 'qoder-claude-4-5',
      upstreamStatus: 403,
      message: 'RegionError: not available in your country',
      count: 12n,
      firstTs: 1700000000000n,
      lastTs: 1700000001000n,
    },
    {
      upstreamId: 'zcode',
      model: 'glm-5.3',
      upstreamStatus: 429,
      message: 'Rate limit exceeded',
      count: 3n,
      firstTs: 1700000000000n,
      lastTs: 1700000001000n,
    },
  ],
  byStatus: [
    { upstreamStatus: 429, count: 8n },
    { upstreamStatus: 403, count: 12n },
  ],
  total: 2n,
} as unknown as ListUpstreamErrorsResponse

function renderView() {
  return render(
    <UpstreamErrorsView
      data={DATA}
      statusFilter={0}
      onStatusChange={() => {}}
      offset={0}
      limit={50}
      onOffsetChange={() => {}}
    />
  )
}

describe('错误统计页（双语）', () => {
  afterEach(async () => {
    // 还原默认语言，别的用例还指望中文。
    await setLang('zh')
    localStorage.removeItem('agentfacade.lang')
  })

  it('中文：状态码 TAB 与表头都是中文，旧归类文案不出现', () => {
    renderView()
    expect(screen.getByRole('radio', { name: '全部' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: '状态码' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: '次数' })).toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: '归类' })).not.toBeInTheDocument()
    expect(screen.queryByText('地区不可用')).not.toBeInTheDocument()
  })

  it('英文：切到 en 之后 TAB 与表头跟着换', async () => {
    await setLang('en')
    renderView()
    expect(screen.getByRole('radio', { name: 'All' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Status' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'First seen' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Last seen' })).toBeInTheDocument()
    expect(screen.queryByText('首次')).not.toBeInTheDocument()
    expect(screen.queryByText('No upstream rejections in this period'))
      .not.toBeInTheDocument()
  })
})
