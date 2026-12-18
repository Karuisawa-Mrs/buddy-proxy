import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  BalanceLotSchema,
  BalanceSummarySchema,
  GetBalanceResponseSchema,
  ListUpstreamsResponseSchema,
  TokenPlanSchema,
  TokenPlanWindowSchema,
  UpstreamQuotaSchema,
  UpstreamSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { BalancePage } from '@/features/balance/index'
import { mergeQuotas } from '@/features/balance/platform-quotas'
import { BalanceLotsTable } from '@/features/balance/balance-lots'
import { TokenPlanPanel } from '@/features/balance/token-plan'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

/** 契约里的时间戳是 Unix 毫秒。 */
const SOON = BigInt(Date.UTC(2030, 0, 15))
const LATER = BigInt(Date.UTC(2031, 5, 1))
/** 平台用 2099-12-31 标记「永不过期」。 */
const NEVER = BigInt(Date.UTC(2099, 11, 31))

/**
 * 归并：同一账号的多条额度记录只渲染一张卡。
 *
 * 单位不同（套餐额度是百分点，余额是钱或积分），所以归并不求和；
 * 余额同单位才相加，不同单位只取第一个带数的。
 */
describe('额度归并', () => {
  it('把同一账号的两条记录并成一条，各取第一个带数的，不求和', () => {
    const merged = mergeQuotas([
      create(UpstreamQuotaSchema, {
        upstreamId: 'minimax',
        accountId: 'acc-1',
        tokenPlan: create(TokenPlanSchema, { windows: [] }),
        balance: create(BalanceSummarySchema, {
          available: 60,
          total: 100,
          used: 40,
          unit: 'credits',
        }),
      }),
      create(UpstreamQuotaSchema, {
        upstreamId: 'minimax',
        accountId: 'acc-1',
        tokenPlan: create(TokenPlanSchema, {
          windows: [
            create(TokenPlanWindowSchema, {
              label: 'general',
              kind: 'interval',
              remainingPercent: 80,
            }),
          ],
        }),
        balance: create(BalanceSummarySchema, {
          available: 100,
          total: 200,
          used: 100,
          unit: 'credits',
        }),
      }),
      create(UpstreamQuotaSchema, {
        upstreamId: 'qoder-cn',
        accountId: 'acc-2',
        balance: create(BalanceSummarySchema, {
          available: 7,
          unit: 'credits',
        }),
      }),
    ])

    // 两个账号，两条记录。
    expect(merged).toHaveLength(2)

    const first = merged[0]
    expect(first.upstreamId).toBe('minimax')
    expect(first.accountId).toBe('acc-1')
    // 套餐额度取第一个有窗口的那条。
    expect(first.tokenPlan?.windows).toHaveLength(1)
    // 余额同单位：相加（60 + 100 = 160），不是只取第一个带数的。
    expect(first.balance?.available).toBe(160)
    expect(first.balance?.unit).toBe('credits')

    // 首次出现的顺序保留。
    expect(merged[1].upstreamId).toBe('qoder-cn')
    expect(merged[1].accountId).toBe('acc-2')
  })

  it('两个不同单位的余额不汇总：只取第一个带数的', () => {
    const merged = mergeQuotas([
      create(UpstreamQuotaSchema, {
        upstreamId: 'tokenrhythm',
        accountId: 'acc-1',
        balance: create(BalanceSummarySchema, {
          available: 12.5,
          unit: 'CNY',
        }),
      }),
      create(UpstreamQuotaSchema, {
        upstreamId: 'tokenrhythm',
        accountId: 'acc-1',
        balance: create(BalanceSummarySchema, {
          available: 99,
          unit: 'USD',
        }),
      }),
    ])

    expect(merged).toHaveLength(1)
    // 不同单位禁止相加：只取第一个带数的（CNY 那条）。
    expect(merged[0].balance?.available).toBe(12.5)
    expect(merged[0].balance?.unit).toBe('CNY')
  })

  it('同单位多条：lots 拼接、nextExpiryAt 取最早、unit/note 取首个非空', () => {
    const merged = mergeQuotas([
      create(UpstreamQuotaSchema, {
        upstreamId: 'tokenrhythm',
        accountId: 'acc-1',
        balance: create(BalanceSummarySchema, {
          available: 10,
          unit: 'CNY',
          lots: [
            create(BalanceLotSchema, {
              id: 'lot-1',
              remaining: 10,
              expiresAt: LATER,
              status: 'active',
            }),
          ],
          nextExpiryAt: LATER,
          note: '',
        }),
      }),
      create(UpstreamQuotaSchema, {
        upstreamId: 'tokenrhythm',
        accountId: 'acc-1',
        balance: create(BalanceSummarySchema, {
          available: 5,
          unit: '',
          lots: [],
          nextExpiryAt: SOON,
          note: '钱包备注',
        }),
      }),
    ])

    expect(merged).toHaveLength(1)
    expect(merged[0].balance?.available).toBe(15)
    // lots 拼接。
    expect(merged[0].balance?.lots).toHaveLength(1)
    // nextExpiryAt 取最早。
    expect(merged[0].balance?.nextExpiryAt).toBe(SOON)
    // unit 取首个非空，note 取首个非空。
    expect(merged[0].balance?.unit).toBe('CNY')
    expect(merged[0].balance?.note).toBe('钱包备注')
  })

  it('面板上同一账号只有一张卡', async () => {
    const client = mockAdminClient({
      // 行集合来自平台清单：这一家一定有行。
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [create(UpstreamSchema, { id: 'minimax', quotaPluginId: 'quota' })],
        }),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: [
            create(UpstreamQuotaSchema, {
              upstreamId: 'minimax',
              accountId: 'acc-1',
              accountName: '主账号',
              balance: create(BalanceSummarySchema, {
                available: 100,
                unit: 'credits',
              }),
            }),
            create(UpstreamQuotaSchema, {
              upstreamId: 'minimax',
              accountId: 'acc-1',
              accountName: '主账号',
              balance: create(BalanceSummarySchema, {
                available: 200,
                unit: 'credits',
              }),
            }),
          ],
        }),
    })

    const user = userEvent.setup({ delay: null })
    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', { name: 'minimax 额度行' })
    expect(
      within(row).queryByRole('region', { name: 'minimax 额度明细' })
    ).toBeNull()
    await user.click(
      within(row).getByRole('button', { name: '展开 minimax 的额度明细' })
    )
    // 一条：账号名只出现一次，也不显示数据库 id。
    expect(screen.getAllByText('账号 主账号')).toHaveLength(1)
    expect(screen.queryByText('acc-1')).toBeNull()
  })
})

/**
 * 余额批次：只留还有数的批次，按到期时间排。
 */
describe('余额批次', () => {
  it('不渲染已经没数的批次', () => {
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
            id: 'lot-alive',
            remaining: 5,
            expiresAt: SOON,
            status: 'active',
          }),
        ]}
        unit='CNY'
      />
    )

    expect(screen.queryByText('lot-empty')).toBeNull()
    expect(screen.getByText('lot-alive')).toBeInTheDocument()
  })

  it('按到期时间升序排，永不过期的排最后', () => {
    render(
      <BalanceLotsTable
        lots={[
          create(BalanceLotSchema, {
            id: 'lot-never',
            remaining: 9,
            expiresAt: NEVER,
            status: 'active',
          }),
          create(BalanceLotSchema, {
            id: 'lot-late',
            remaining: 8,
            expiresAt: LATER,
            status: 'active',
          }),
          create(BalanceLotSchema, {
            id: 'lot-soon',
            remaining: 7,
            expiresAt: SOON,
            status: 'active',
          }),
        ]}
        unit='CNY'
      />
    )

    const ids = screen
      .getAllByRole('row')
      .slice(1)
      .map((row) => row.textContent ?? '')
    expect(ids[0]).toContain('lot-soon')
    expect(ids[1]).toContain('lot-late')
    expect(ids[2]).toContain('lot-never')
  })
})

/**
 * 套餐额度：重置时间常态显示，不看百分比。
 */
describe('套餐额度的重置时间', () => {
  it('百分比还有的时候也显示重置时间', () => {
    const resetsAt = BigInt(Date.now() + 3 * 60 * 60 * 1000)
    render(
      <TokenPlanPanel
        windows={[
          create(TokenPlanWindowSchema, {
            label: 'general',
            kind: 'interval',
            remainingPercent: 80,
            resetsAt,
          }),
        ]}
      />
    )

    // 每窗一个 meter。
    expect(screen.getAllByText(/重置：/)).toHaveLength(1)
    expect(screen.getAllByText(/剩 \d+%/)).toHaveLength(1)
  })

  it('平台没给重置时间：不渲染提示行', () => {
    render(
      <TokenPlanPanel
        windows={[
          create(TokenPlanWindowSchema, {
            label: 'general',
            kind: 'weekly',
            remainingPercent: 40,
          }),
        ]}
      />
    )

    expect(screen.getAllByText(/剩 \d+%/)).toHaveLength(1)
    expect(screen.queryByText('平台未给重置时间')).toBeNull()
    expect(screen.queryByText(/重置：/)).toBeNull()
  })
})
