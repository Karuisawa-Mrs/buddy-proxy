import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { BalanceLotSchema } from '@/gen/agentfacade/admin/v1/admin_pb'
import { BalanceLotsTable } from '@/features/balance/balance-lots'

// 平台的「永不过期」标记：2099-12-31。
// 契约里的时间戳是 Unix 毫秒。
const NEVER = BigInt(Date.UTC(2099, 11, 31))
const SOON = BigInt(Date.UTC(2030, 0, 15))
const PAST = BigInt(Date.UTC(2020, 0, 1))

/**
 * 数值面里的每一笔：钱与积分同一张表，单位由 unit 说清。
 */
describe('余额批次', () => {
  it('把每一笔赠金列出来（钱，CNY）', () => {
    render(
      <BalanceLotsTable
        lots={[
          create(BalanceLotSchema, {
            id: 'lot-1',
            sourceLabel: '新人活动',
            remaining: 12.5,
            expiresAt: SOON,
            status: 'active',
          }),
        ]}
        unit='CNY'
      />
    )

    expect(screen.getByText('lot-1')).toBeInTheDocument()
    expect(screen.getByText('新人活动')).toBeInTheDocument()
    expect(screen.getByText('¥12.50')).toBeInTheDocument()
    // 列名带上单位。
    expect(screen.getByText('剩余 (CNY)')).toBeInTheDocument()
    const row = screen.getByText('lot-1').closest('tr')
    expect(row?.textContent).toContain('2030')
  })

  it('积分批次（点数，不是钱）：不加 ¥', () => {
    render(
      <BalanceLotsTable
        lots={[
          create(BalanceLotSchema, {
            id: 'lot-1',
            sourceLabel: '新人活动',
            remaining: 1250,
            expiresAt: SOON,
            status: 'active',
          }),
        ]}
        unit='credits'
      />
    )

    expect(screen.getByText('lot-1')).toBeInTheDocument()
    expect(screen.getByText('新人活动')).toBeInTheDocument()
    expect(screen.getByText('1,250 点')).toBeInTheDocument()
    expect(screen.queryByText(/¥/)).not.toBeInTheDocument()
    expect(screen.getByText('剩余 (credits)')).toBeInTheDocument()
  })

  it('2099-12-31 原样显示，倒计时那一列给「—」', () => {
    render(
      <BalanceLotsTable
        lots={[
          create(BalanceLotSchema, {
            id: 'lot-never',
            sourceLabel: '永久赠金',
            remaining: 100,
            expiresAt: NEVER,
            status: 'active',
          }),
        ]}
        unit='CNY'
      />
    )

    // 日期原样透出，不翻译成「永不过期」
    const row = screen.getByText('lot-never').closest('tr')
    expect(row?.textContent).toContain('2099')
    expect(row?.textContent).toContain('12')
    expect(row?.textContent).toContain('31')
    expect(row?.textContent).not.toContain('永不过期')
    expect(row?.textContent).toContain('—')
  })

  it('已经到期的批次标出来', () => {
    render(
      <BalanceLotsTable
        lots={[
          create(BalanceLotSchema, {
            id: 'lot-past',
            remaining: 1,
            expiresAt: PAST,
            status: 'expired',
          }),
        ]}
        unit='CNY'
      />
    )

    expect(screen.getByText('已到期')).toBeInTheDocument()
  })

  it('没有批次的时候给空状态', () => {
    render(<BalanceLotsTable lots={[]} />)
    expect(screen.getByText('没有余额批次')).toBeInTheDocument()
  })

  it('只留还有数的批次，按到期时间排（积分批次口径）', () => {
    render(
      <BalanceLotsTable
        lots={[
          create(BalanceLotSchema, {
            id: 'lot-empty',
            remaining: 0,
            expiresAt: SOON,
            status: 'active',
          }),
          create(BalanceLotSchema, {
            id: 'lot-never',
            remaining: 9,
            expiresAt: NEVER,
            status: 'active',
          }),
          create(BalanceLotSchema, {
            id: 'lot-late',
            remaining: 8,
            expiresAt: BigInt(Date.UTC(2031, 5, 1)),
            status: 'active',
          }),
          create(BalanceLotSchema, {
            id: 'lot-soon',
            remaining: 7,
            expiresAt: SOON,
            status: 'active',
          }),
        ]}
        unit='credits'
      />
    )

    // 没点的批次不渲染。
    expect(screen.queryByText('lot-empty')).toBeNull()
    expect(screen.getByText('lot-soon')).toBeInTheDocument()
    expect(screen.getByText('lot-late')).toBeInTheDocument()
    expect(screen.getByText('lot-never')).toBeInTheDocument()

    const ids = screen
      .getAllByRole('row')
      .slice(1)
      .map((row) => row.textContent ?? '')
    expect(ids[0]).toContain('lot-soon')
    expect(ids[1]).toContain('lot-late')
    expect(ids[2]).toContain('lot-never')
  })
})
