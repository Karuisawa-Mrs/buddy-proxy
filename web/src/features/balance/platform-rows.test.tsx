import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import {
  BalanceSummarySchema,
  GetBalanceResponseSchema,
  ListUpstreamsResponseSchema,
  TokenPlanSchema,
  TokenPlanWindowSchema,
  UpstreamQuotaSchema,
  UpstreamSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { BalancePage } from '@/features/balance/index'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

/** 平台清单里的一行。额度页的行集合来自它。 */
function platform(id: string, label = '') {
  return create(UpstreamSchema, { id, label })
}

/** 一份平台清单：`ListUpstreams` 的答复。 */
function platformList(upstreams: ReturnType<typeof platform>[]) {
  return create(ListUpstreamsResponseSchema, { upstreams })
}

/** 一条积分额度。总额大于 0：0 是「平台没报总额」，不是「额度是 0」。 */
function balanceQuota(
  upstreamId: string,
  accountId: string,
  remaining: number,
  accountName = '',
) {
  return create(UpstreamQuotaSchema, {
    upstreamId,
    accountId,
    accountName,
    balance: create(BalanceSummarySchema, {
      available: remaining,
      unit: 'credits',
      total: remaining + 800,
      used: 800,
    }),
  })
}

/**
 * 一个平台一行，摘要与各账号明细直接平铺。
 */
describe('一个平台一行', () => {
  it('同一平台的两个账号收在一行里，明细直接可见', async () => {
    const client = mockAdminClient({
      ListUpstreams: () => platformList([platform('tokenrhythm')]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: [
            balanceQuota('tokenrhythm', 'tenant-1', 1200, '租户一'),
            balanceQuota('tokenrhythm', 'tenant-2', 800, '租户二'),
          ],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', {
      name: 'tokenrhythm 额度行',
    })
    expect(within(row).getByText('2 个账号')).toBeInTheDocument()
    const detail = within(row).getByRole('region', {
      name: 'tokenrhythm 额度明细',
    })
    expect(within(detail).getByText('租户一')).toBeInTheDocument()
    expect(within(detail).getByText('租户二')).toBeInTheDocument()
  })

  it('明细平铺，没有手动展开按钮', async () => {
    const client = mockAdminClient({
      ListUpstreams: () => platformList([platform('qoder-cn')]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: [balanceQuota('qoder-cn', 'acc-1', 1200)],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', { name: 'qoder-cn 额度行' })
    const detail = within(row).getByRole('region', { name: 'qoder-cn 额度明细' })
    expect(within(detail).getByText('1,200 点')).toBeInTheDocument()
    expect(within(row).queryByRole('button')).toBeNull()
  })

  it('摘要挑最有信息量的那一档：有套餐额度就写套餐额度', async () => {
    const client = mockAdminClient({
      ListUpstreams: () => platformList([platform('minimax')]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: [
            // 一个只有余额的账号排在前，摘要仍应挑有套餐额度的那个。
            create(UpstreamQuotaSchema, {
              upstreamId: 'minimax',
              accountId: 'acc-money',
              balance: create(BalanceSummarySchema, {
                available: 8,
                unit: 'CNY',
              }),
            }),
            create(UpstreamQuotaSchema, {
              upstreamId: 'minimax',
              accountId: 'acc-plan',
              tokenPlan: create(TokenPlanSchema, {
                windows: [
                  create(TokenPlanWindowSchema, {
                    label: 'general',
                    kind: 'interval',
                    remainingPercent: 72,
                    resetsAt: 0n,
                  }),
                  create(TokenPlanWindowSchema, {
                    label: 'general',
                    kind: 'weekly',
                    remainingPercent: 15,
                    resetsAt: 0n,
                  }),
                ],
              }),
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', {
      name: 'minimax 额度行',
    })
    expect(within(row).getAllByText(/剩 72%/).length).toBeGreaterThan(0)
  })
})

/**
 * 没有额度数据的平台不展示；加载中与出错的平台仍保留位置。
 */
describe('平台清单与额度数据的可见性', () => {
  it('额度答复里只有别家：没有额度数据的平台不显示', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        platformList([platform('minimax'), platform('sense-nova')]),
      GetBalance: (input) =>
        create(GetBalanceResponseSchema, {
          quotas:
            (input.upstreamId ?? '') === 'minimax'
              ? [balanceQuota('minimax', 'acc-1', 100)]
              : [],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    await screen.findByRole('listitem', { name: 'minimax 额度行' })
    await waitFor(() => {
      expect(
        screen.queryByRole('listitem', { name: 'sense-nova 额度行' })
      ).toBeNull()
    })
    expect(screen.queryByText('sense-nova')).toBeNull()
  })

  it('额度还在读：写正在读取，不是暂无额度数据', async () => {
    const client = mockAdminClient({
      ListUpstreams: () => platformList([platform('minimax')]),
      // 平台清单到了，这一家的额度还没回来。
      GetBalance: () => new Promise<never>(() => {}),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', {
      name: 'minimax 额度行 正在读取',
    })
    expect(row).toHaveTextContent('正在读取')
    expect(row).not.toHaveTextContent('暂无额度数据')
  })

  it('标题用平台的显示名，行容器仍按 id 定位', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        platformList([platform('minimax', 'MiniMax Code')]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: [balanceQuota('minimax', 'acc-1', 100)],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', {
      name: 'minimax 额度行',
    })
    expect(within(row).getByText('MiniMax Code')).toBeInTheDocument()
  })

  it('平台没设名字：标题退回 id', async () => {
    const client = mockAdminClient({
      ListUpstreams: () => platformList([platform('qoder', '')]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: [balanceQuota('qoder', 'acc-1', 100)],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', { name: 'qoder 额度行' })
    expect(within(row).getByText('qoder')).toBeInTheDocument()
  })
})

describe('没有额度数据的平台不展示', () => {
  it('平台没有报额度：不占行，页面写明暂无额度数据', async () => {
    const client = mockAdminClient({
      ListUpstreams: () => platformList([platform('zcode')]),
      GetBalance: () => create(GetBalanceResponseSchema, { quotas: [] }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    expect(
      await screen.findByText('暂无可展示额度的平台')
    ).toBeInTheDocument()
    expect(screen.queryByRole('listitem', { name: 'zcode 额度行' })).toBeNull()
  })

  it('服务端给了结论：有数据，平台仍显示并写服务端给的那一句', async () => {
    const noQuota = create(UpstreamQuotaSchema, {
      upstreamId: 'zcode',
      accountId: 'acc-1',
      quotaState: 'no_quota',
    })
    const client = mockAdminClient({
      ListUpstreams: () => platformList([platform('zcode')]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, { quotas: [noQuota] }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', { name: 'zcode 额度行' })
    expect(row).toHaveTextContent('额度用尽')
  })
})

describe('有额度的平台全部平铺', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']

  function client() {
    return mockAdminClient({
      ListUpstreams: () => platformList(ids.map((id) => platform(id))),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: ids.map((id, index) =>
            balanceQuota(id, `${id}-acc`, 100 - index),
          ),
        }),
    })
  }

  it('7 个有数据的平台全部出现，没有展开全部按钮', async () => {
    renderWithClient({ client: client(), children: <BalancePage /> })

    await screen.findByRole('listitem', { name: 'p1 额度行' })
    for (const id of ids) {
      expect(
        screen.getByRole('listitem', { name: `${id} 额度行` })
      ).toBeInTheDocument()
    }
    expect(
      screen.queryByRole('button', { name: /展开全部/ })
    ).toBeNull()
  })
})

describe('余量是 0', () => {
  it('总额是 0、余量是 0：摆出「0 点」，note 也在', async () => {
    const client = mockAdminClient({
      ListUpstreams: () => platformList([platform('zcode')]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: [
            create(UpstreamQuotaSchema, {
              upstreamId: 'zcode',
              accountId: 'acc-1',
              balance: create(BalanceSummarySchema, {
                available: 0,
                unit: 'credits',
                total: 0,
                used: 0,
                note: '已领到「X」，23:00 生效',
              }),
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', { name: 'zcode 额度行' })
    await waitFor(() => {
      expect(row).toHaveTextContent('0 点')
    })
    const detail = within(row).getByRole('region', { name: 'zcode 额度明细' })
    expect(detail).toHaveTextContent('可用 0 点')
    // 两句并存不矛盾：现在可用额度就是 0，且 23:00 回来。
    expect(
      within(detail).getByText('已领到「X」，23:00 生效')
    ).toBeInTheDocument()
  })
})
