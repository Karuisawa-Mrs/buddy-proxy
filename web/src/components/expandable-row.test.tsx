import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ExpandableRow, useSingleExpanded } from '@/components/expandable-row'

describe('ExpandableRow', () => {
  it('默认折叠，点 trigger 展开并生成 aria 关联与 region，再点收起', async () => {
    const user = userEvent.setup({ delay: null })
    render(
      <ExpandableRow
        id='demo-detail'
        regionLabel='演示明细'
        trigger={({ expanded, triggerProps, chevron }) => (
          <button type='button' {...triggerProps}>
            {chevron}
            {expanded ? '收起' : '展开'}
          </button>
        )}
        content={({ contentProps }) => (
          <div {...contentProps}>明细内容</div>
        )}
      />
    )

    const toggle = screen.getByRole('button', { name: '展开' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveAttribute('aria-controls', 'demo-detail')
    expect(screen.queryByRole('region', { name: '演示明细' })).toBeNull()

    await user.click(toggle)

    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const region = screen.getByRole('region', { name: '演示明细' })
    expect(region).toHaveAttribute('id', 'demo-detail')
    expect(region).toHaveTextContent('明细内容')

    await user.click(toggle)

    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('region', { name: '演示明细' })).toBeNull()
  })

  it('受控单开模式：展开一行会收起另一行，再点已展开的行收起', async () => {
    const user = userEvent.setup({ delay: null })
    function SingleOpenDemo() {
      const rows = useSingleExpanded<'a' | 'b'>()
      return (
        <>
          {(['a', 'b'] as const).map((id) => (
            <ExpandableRow
              key={id}
              id={`row-${id}`}
              regionLabel={`行 ${id} 明细`}
              expanded={rows.isExpanded(id)}
              onExpandedChange={(next) => rows.setExpanded(next ? id : null)}
              trigger={({ triggerProps, chevron }) => (
                <button type='button' {...triggerProps}>
                  {chevron}
                  行 {id}
                </button>
              )}
              content={({ contentProps }) => (
                <div {...contentProps}>明细 {id}</div>
              )}
            />
          ))}
        </>
      )
    }

    render(<SingleOpenDemo />)

    const first = screen.getByRole('button', { name: '行 a' })
    const second = screen.getByRole('button', { name: '行 b' })
    expect(first).toHaveAttribute('aria-expanded', 'false')
    expect(second).toHaveAttribute('aria-expanded', 'false')

    await user.click(first)
    expect(screen.getByRole('region', { name: '行 a 明细' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '行 b 明细' })).toBeNull()

    await user.click(second)
    expect(first).toHaveAttribute('aria-expanded', 'false')
    expect(second).toHaveAttribute('aria-expanded', 'true')
    expect(screen.queryByRole('region', { name: '行 a 明细' })).toBeNull()
    expect(screen.getByRole('region', { name: '行 b 明细' })).toBeInTheDocument()

    await user.click(second)
    expect(second).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('region', { name: '行 b 明细' })).toBeNull()
  })

  it('unmountOnCollapse=false 时折叠也保留内容并标记 hidden', async () => {
    const user = userEvent.setup({ delay: null })
    render(
      <ExpandableRow
        id='kept-detail'
        regionLabel='保留明细'
        unmountOnCollapse={false}
        trigger={({ triggerProps }) => (
          <button type='button' {...triggerProps}>
            切换
          </button>
        )}
        content={({ contentProps }) => (
          <div {...contentProps}>保留内容</div>
        )}
      />
    )

    const region = document.getElementById('kept-detail')
    expect(region).not.toBeNull()
    expect(region).toHaveAttribute('hidden')

    await user.click(screen.getByRole('button', { name: '切换' }))
    expect(region).not.toHaveAttribute('hidden')
    expect(region).toHaveTextContent('保留内容')
  })

  it('chevron 随展开状态旋转', async () => {
    const user = userEvent.setup({ delay: null })
    const { rerender } = render(
      <ExpandableRow
        id='chevron-detail'
        regionLabel='箭头明细'
        trigger={({ triggerProps, chevron }) => (
          <button type='button' {...triggerProps}>
            {chevron}
            切换
          </button>
        )}
        content={({ contentProps }) => <div {...contentProps}>内容</div>}
      />
    )

    const icon = document.querySelector('svg')
    expect(icon?.getAttribute('class')).toContain('transition-transform')
    expect(icon?.getAttribute('class')).not.toContain('rotate-90')

    await user.click(screen.getByRole('button', { name: '切换' }))
    expect(document.querySelector('svg')?.getAttribute('class')).toContain('rotate-90')

    rerender(
      <ExpandableRow
        id='chevron-detail'
        regionLabel='箭头明细'
        indicator='down'
        trigger={({ triggerProps, chevron }) => (
          <button type='button' {...triggerProps}>
            {chevron}
            切换
          </button>
        )}
        content={({ contentProps }) => <div {...contentProps}>内容</div>}
      />
    )
    expect(document.querySelector('svg')?.getAttribute('class')).toContain('rotate-180')
  })
})
