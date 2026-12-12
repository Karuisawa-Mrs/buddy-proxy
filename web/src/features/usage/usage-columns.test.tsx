import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { create } from '@bufbuild/protobuf'
import { UsageEventSchema } from '@/gen/agentfacade/admin/v1/admin_pb'
import { UsageTable } from '@/features/usage/usage-table'

function event(overrides: Record<string, unknown> = {}) {
  return create(UsageEventSchema, {
    id: 1n,
    ts: 1_700_000_000_000n,
    upstreamId: 'minimax',
    model: 'MiniMax-M3.1-Flash',
    agent: 'MiniMaxCode',
    client: 'MiniMax Code',
    promptTokens: 29_600n,
    completionTokens: 715n,
    reasoningTokens: 0n,
    latencyMs: 14_400n,
    cachedTokens: 28_800n,
    ttftMs: 3_200n,
    status: '200',
    ...overrides,
  })
}

function renderTable(data: ReturnType<typeof event>[]) {
  return render(
    <UsageTable
      data={data}
      search={{}}
      navigate={vi.fn()}
      upstreamOptions={[]}
      modelOptions={[]}
    />
  )
}

/**
 * 参考着 Claude Code 的用量表：输入、缓存命中、输出、平均速度、首字
 * 这几列是从上游报的数字算出来的，面板上得能看见。
 */
describe('用量明细的新列', () => {
  it('表头里有缓存命中、输出、平均速度、首字', () => {
    renderTable([event()])
    expect(screen.getByText('缓存命中')).toBeInTheDocument()
    expect(screen.getByText('输出')).toBeInTheDocument()
    expect(screen.getByText('平均速度')).toBeInTheDocument()
    expect(screen.getByText('首字')).toBeInTheDocument()
  })

  it('缓存命中给出命中数与命中率', () => {
    renderTable([event()])
    // 28.8 K，命中率 28800/29600 ≈ 97%
    expect(screen.getByText(/97%/)).toBeInTheDocument()
  })

  it('平均速度是输出除以耗时', () => {
    renderTable([event()])
    // 715 / 14.4 秒 ≈ 49.7 tok/s
    expect(screen.getByText(/49\.7 tok\/s/)).toBeInTheDocument()
  })

  it('首字时间是毫秒', () => {
    renderTable([event()])
    expect(screen.getByText(/3\.2 秒|3200 毫秒/)).toBeInTheDocument()
  })

  it('没量到首字时间就显示破折号，不拿总耗时顶替', () => {
    renderTable([event({ ttftMs: 0n })])
    // 首字那一格：按表头的位置找，不用「—」这种到处都是的文本去猜。
    const heads = screen.getAllByRole('columnheader')
    const index = heads.findIndex((head) => head.textContent?.trim() === '首字')
    expect(index).toBeGreaterThan(-1)
    const cells = screen.getAllByRole('cell')
    expect(cells[index]?.textContent?.trim()).toBe('—')
    // 同一行的耗时还是照实显示（没被首字那一格顶掉）。
    const latencyIndex = heads.findIndex(
      (head) => head.textContent?.trim() === '耗时'
    )
    expect(cells[latencyIndex]?.textContent?.trim()).not.toBe('—')
  })

  it('键盘也能换列：Alt + ← 把这一列往前挪一格', () => {
    renderTable([event()])
    const heads = screen.getAllByRole('columnheader')
    const grips = heads.map((head) => head.querySelector('button'))
    const modelIndex = heads.findIndex(
      (head) => head.textContent?.trim() === '模型'
    )
    expect(modelIndex).toBeGreaterThan(-1)
    fireEvent.keyDown(grips[modelIndex]!, {
      key: 'ArrowLeft',
      altKey: true,
    })
    const after = screen
      .getAllByRole('columnheader')
      .map((head) => head.textContent?.trim())
    expect(after.indexOf('模型')).toBe(modelIndex - 1)
    expect(after.indexOf('平台')).toBe(modelIndex)
  })

  it('口径混着报导致比例超过 100% 时钳到 100%', () => {
    renderTable([event({ promptTokens: 100n, cachedTokens: 130n })])
    expect(screen.getByText(/100%/)).toBeInTheDocument()
    expect(screen.queryByText(/1[1-9][0-9]%/)).not.toBeInTheDocument()
  })

  it('没有缓存命中就不显示命中率', () => {
    renderTable([event({ cachedTokens: 0n })])
    expect(screen.queryByText(/%/)).not.toBeInTheDocument()
  })
})
