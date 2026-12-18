import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  BalanceSummarySchema,
  GetBalanceResponseSchema,
  ListUpstreamsResponseSchema,
  TokenPlanSchema,
  TokenPlanWindowSchema,
  type UpstreamQuota,
  UpstreamQuotaSchema,
  UpstreamSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { BalancePage } from '@/features/balance/index'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

const RESets_AT = BigInt(Date.UTC(2026, 9, 23, 12, 0, 0))

/** 假客户端：一行平台清单（行集合来自它），加上这一家的额度。 */
function clientWith(upstreamId: string, quotas: UpstreamQuota[]) {
  return mockAdminClient({
    ListUpstreams: () =>
      create(ListUpstreamsResponseSchema, {
        upstreams: [create(UpstreamSchema, { id: upstreamId, quotaPluginId: 'quota' })],
      }),
    GetBalance: () => create(GetBalanceResponseSchema, { quotas }),
  })
}

/** 等这个平台那一行的明细出现。 */
async function openPlatform(upstreamId: string) {
  const user = userEvent.setup({ delay: null })
  const row = await screen.findByRole('listitem', {
    name: `${upstreamId} 额度行`,
  })
  expect(
    screen.queryByRole('region', { name: `${upstreamId} 额度明细` })
  ).toBeNull()
  await user.click(
    within(row).getByRole('button', {
      name: `展开 ${upstreamId} 的额度明细`,
    })
  )
}
/** 一个带套餐额度窗口的账号：每模型两窗拆两条（kind=interval/weekly）。 */
function planQuota(windows: { kind: string; percent: number }[]) {
  return create(UpstreamQuotaSchema, {
    upstreamId: 'minimax',
    accountId: 'minimax',
    tokenPlan: create(TokenPlanSchema, {
      windows: windows.map((window) =>
        create(TokenPlanWindowSchema, {
          label: 'general',
          kind: window.kind,
          remainingPercent: window.percent,
          resetsAt: RESets_AT,
        }),
      ),
    }),
  })
}

/**
 * 套餐额度：每窗一条目，按 kind 给标题，一行一个 meter。
 */
describe('套餐额度', () => {
  it('每个窗口一行，显示剩余百分比和重置时间', async () => {
    const client = clientWith('minimax', [
      planQuota([
        { kind: 'interval', percent: 72 },
        { kind: 'weekly', percent: 15 },
      ]),
    ])

    renderWithClient({ client, children: <BalancePage /> })
    await openPlatform('minimax')

    // 窗口行按 kind 给标题。
    expect((await screen.findAllByText('5 小时')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('每周').length).toBeGreaterThan(0)
    expect(screen.getAllByText('剩 72%').length).toBeGreaterThan(0)
    expect(screen.getAllByText('剩 15%').length).toBeGreaterThan(0)
    // 摘要里每个窗口带窗口类型标签，不是无标签的裸百分比。
    expect(screen.getAllByText('5 小时').length).toBeGreaterThan(0)
    expect(screen.getAllByText('每周').length).toBeGreaterThan(0)
    // 重置时间给出来了。
    expect(screen.getAllByText(/重置/).length).toBeGreaterThan(0)
  })

  it('三个已知档：interval / weekly / monthly 各是各的标题', async () => {
    const client = clientWith('minimax', [
      planQuota([
        { kind: 'interval', percent: 72 },
        { kind: 'weekly', percent: 15 },
        { kind: 'monthly', percent: 90 },
      ]),
    ])

    renderWithClient({ client, children: <BalancePage /> })
    await openPlatform('minimax')

    expect((await screen.findAllByText('5 小时')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('每周').length).toBeGreaterThan(0)
    expect(screen.getAllByText('本月窗').length).toBeGreaterThan(0)
  })

  it('未知 kind 按 label 原样显示，没 label 用「窗口 N」兜底', async () => {
    const client = clientWith('minimax', [
      create(UpstreamQuotaSchema, {
        upstreamId: 'minimax',
        accountId: 'minimax',
        tokenPlan: create(TokenPlanSchema, {
          windows: [
            create(TokenPlanWindowSchema, {
              label: '自定义池',
              kind: 'custom-pool',
              remainingPercent: 50,
              resetsAt: RESets_AT,
            }),
            create(TokenPlanWindowSchema, {
              kind: 'another',
              remainingPercent: 30,
              resetsAt: RESets_AT,
            }),
          ],
        }),
      }),
    ])

    renderWithClient({ client, children: <BalancePage /> })
    await openPlatform('minimax')

    // 未知 kind：label 原样当标题。
    expect((await screen.findAllByText('自定义池')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('剩 50%').length).toBeGreaterThan(0)
    // 没 label：「窗口 2」兜底。
    expect(screen.getAllByText('窗口 2').length).toBeGreaterThan(0)
    expect(screen.getAllByText('剩 30%').length).toBeGreaterThan(0)
  })

  it('平台没给重置时间：不渲染没有重置时间的提示行', async () => {
    const client = clientWith('minimax', [
      create(UpstreamQuotaSchema, {
        upstreamId: 'minimax',
        accountId: 'minimax',
        tokenPlan: create(TokenPlanSchema, {
          windows: [
            create(TokenPlanWindowSchema, {
              label: 'general',
              kind: 'interval',
              remainingPercent: 80,
            }),
            create(TokenPlanWindowSchema, {
              label: 'general',
              kind: 'weekly',
              remainingPercent: 40,
            }),
          ],
        }),
      }),
    ])

    renderWithClient({ client, children: <BalancePage /> })
    await openPlatform('minimax')

    expect(screen.getAllByText(/剩 (80|40)%/).length).toBeGreaterThanOrEqual(2)
    expect(screen.queryByText('平台未给重置时间')).toBeNull()
    expect(screen.queryByText(/重置：/)).toBeNull()
  })

  it('没有套餐额度的时候不显示那一块', async () => {
    const client = clientWith('tokenrhythm', [
      create(UpstreamQuotaSchema, {
        upstreamId: 'tokenrhythm',
        accountId: 'tokenrhythm:1',
        balance: create(BalanceSummarySchema, {
          available: 12.5,
          unit: 'CNY',
        }),
      }),
    ])

    renderWithClient({ client, children: <BalancePage /> })
    await openPlatform('tokenrhythm')

    await screen.findByText('最早到期')
    expect(screen.getAllByText('¥12.50').length).toBeGreaterThan(0)
    expect(screen.queryByText('套餐额度')).not.toBeInTheDocument()
  })
})
