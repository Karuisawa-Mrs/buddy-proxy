import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  BalanceSummarySchema,
  GetBalanceResponseSchema,
  ListUpstreamsResponseSchema,
  UpstreamQuotaSchema,
  UpstreamSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { BalancePage } from '@/features/balance/index'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

/** 平台清单：额度页的行集合。 */
function platformList(ids: string[]) {
  return create(ListUpstreamsResponseSchema, {
    upstreams: ids.map((id) =>
      create(UpstreamSchema, { id, quotaPluginId: 'quota' })),
  })
}

/** 一个账号的额度。 */
function quotaFor(upstreamId: string, accountId: string) {
  return create(UpstreamQuotaSchema, {
    upstreamId,
    accountId,
    accountName: `${upstreamId} 主账号`,
    balance: create(BalanceSummarySchema, {
      available: 100,
      unit: 'credits',
      total: 100,
      used: 0,
    }),
  })
}

/** 等一个平台那一行出现，点开看明细。 */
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
  expect(
    screen.getByRole('region', { name: `${upstreamId} 额度明细` })
  ).toBeInTheDocument()
}
/**
 * 按平台并发拉额度：谁先回来谁先渲染。
 *
 * 整页等一次全量，慢的平台会把整页拖住；拆成一条平台一条查询之后，
 * 慢的那家只是它自己那一行慢着。
 */
describe('额度按平台并发拉', () => {
  it('平台清单还没回来：先摆骨架行，页面本身已经在', async () => {
    const client = mockAdminClient({
      ListUpstreams: () => new Promise<never>(() => {}),
    })

    renderWithClient({ client, children: <BalancePage /> })

    expect(await screen.findByText('正在读取额度…')).toBeInTheDocument()
    // 页面标题在：不是整页转圈。
    expect(screen.getAllByText('额度').length).toBeGreaterThan(0)
  })

  it('默认不问，点开哪家问哪家：一家一次', async () => {
    const user = userEvent.setup({ delay: null })
    const asked: string[] = []
    const client = mockAdminClient({
      ListUpstreams: () => platformList(['minimax', 'qoder']),
      GetBalance: (input) => {
        const upstreamId = input.upstreamId ?? ''
        asked.push(upstreamId)
        return create(GetBalanceResponseSchema, {
          quotas: upstreamId ? [quotaFor(upstreamId, `acc-${upstreamId}`)] : [],
        })
      },
    })

    renderWithClient({ client, children: <BalancePage /> })

    const minimax = await screen.findByRole('listitem', { name: 'minimax 额度行' })
    const qoder = await screen.findByRole('listitem', { name: 'qoder 额度行' })
    expect(asked).toEqual([])
    await user.click(
      within(minimax).getByRole('button', { name: '展开 minimax 的额度明细' })
    )
    await waitFor(() => expect(asked).toEqual(['minimax']))
    await user.click(
      within(qoder).getByRole('button', { name: '展开 qoder 的额度明细' })
    )
    await waitFor(() => expect(asked).toEqual(['minimax', 'qoder']))
  })

  it('慢的那家自己慢着，快的那家先渲染', async () => {
    const client = mockAdminClient({
      ListUpstreams: () => platformList(['fast', 'slow']),
      GetBalance: (input) => {
        const upstreamId = input.upstreamId ?? ''
        if (upstreamId === 'slow') return new Promise<never>(() => {})
        return create(GetBalanceResponseSchema, {
          quotas: [quotaFor(upstreamId, `acc-${upstreamId}`)],
        })
      },
    })

    renderWithClient({ client, children: <BalancePage /> })

    // 快的那家已经出数了。
    await screen.findByRole('listitem', { name: 'fast 额度行' })
    await openPlatform('fast')
    expect(screen.getByText('账号 fast 主账号')).toBeInTheDocument()
    // 慢的那家还没回来：占着位置，也没报错。
    expect(screen.queryByText('账号 slow 主账号')).toBeNull()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
    expect(
      screen.getByRole('listitem', { name: 'slow 额度行' }),
    ).toBeInTheDocument()
  })

  it('一家平台问崩了，只有它那一行报错，别的照常', async () => {
    const client = mockAdminClient({
      ListUpstreams: () => platformList(['good', 'bad']),
      GetBalance: (input) => {
        const upstreamId = input.upstreamId ?? ''
        if (upstreamId === 'bad') throw new Error('这一家炸了')
        return create(GetBalanceResponseSchema, {
          quotas: [quotaFor(upstreamId, `acc-${upstreamId}`)],
        })
      },
    })

    renderWithClient({ client, children: <BalancePage /> })

    const user = userEvent.setup({ delay: null })
    // 好的一家点开照常出数。
    await openPlatform('good')
    expect(screen.getByText('账号 good 主账号')).toBeInTheDocument()
    // 崩的那家点开后自己报错，可以自己重试。
    const badRow = screen.getByRole('listitem', { name: 'bad 额度行' })
    await user.click(
      within(badRow).getByRole('button', { name: '展开 bad 的额度明细' })
    )
    await screen.findByRole('button', { name: '重试' }, { timeout: 15000 })
  }, 20000)

  it('两家都点开都失败：逐行各自重试，没有统一入口', async () => {
    const user = userEvent.setup({ delay: null })
    const asked: string[] = []
    const client = mockAdminClient({
      ListUpstreams: () => platformList(['minimax', 'qoder']),
      GetBalance: (input) => {
        const upstreamId = input.upstreamId ?? ''
        asked.push(upstreamId)
        throw new Error('这一家炸了')
      },
    })

    renderWithClient({ client, children: <BalancePage /> })

    const minimax = await screen.findByRole('listitem', { name: 'minimax 额度行' })
    const qoder = await screen.findByRole('listitem', { name: 'qoder 额度行' })
    await user.click(
      within(minimax).getByRole('button', { name: '展开 minimax 的额度明细' })
    )
    await user.click(
      within(qoder).getByRole('button', { name: '展开 qoder 的额度明细' })
    )
    await waitFor(() => {
      expect(asked.filter((id) => id === 'minimax')).toHaveLength(1)
      expect(asked.filter((id) => id === 'qoder')).toHaveLength(1)
    })
    const retries = await screen.findAllByRole('button', { name: '重试' })
    expect(retries).toHaveLength(2)
    expect(screen.queryByRole('button', { name: '全部重试' })).toBeNull()

    await user.click(retries[0])
    await waitFor(() => {
      expect(asked.filter((id) => id === 'minimax')).toHaveLength(2)
      expect(asked.filter((id) => id === 'qoder')).toHaveLength(1)
    })
  }, 20000)

  it('只有一家失败：不出统一入口，还是逐行各自报错', async () => {
    const client = mockAdminClient({
      ListUpstreams: () => platformList(['good', 'bad']),
      GetBalance: (input) => {
        const upstreamId = input.upstreamId ?? ''
        if (upstreamId === 'bad') throw new Error('这一家炸了')
        return create(GetBalanceResponseSchema, {
          quotas: [quotaFor(upstreamId, `acc-${upstreamId}`)],
        })
      },
    })

    renderWithClient({ client, children: <BalancePage /> })

    const user = userEvent.setup({ delay: null })
    await screen.findByRole('listitem', { name: 'good 额度行' })
    const badRow = await screen.findByRole('listitem', { name: 'bad 额度行' })
    // 崩的那家点开后自己报错，可以自己重试。
    await user.click(
      within(badRow).getByRole('button', { name: '展开 bad 的额度明细' })
    )
    await screen.findByRole('button', { name: '重试' }, { timeout: 15000 })
    // 只有一家失败：没有统一入口。
    expect(screen.queryByRole('button', { name: '全部重试' })).toBeNull()
    expect(screen.queryByText('所有平台都没问出来')).toBeNull()
  }, 20000)

  it('刷新发一趟全量；点开某家才问那一家', async () => {
    const user = userEvent.setup({ delay: null })
    const asked: { upstreamId: string; force: boolean }[] = []
    const client = mockAdminClient({
      ListUpstreams: () => platformList(['minimax']),
      GetBalance: (input) => {
        asked.push({ upstreamId: input.upstreamId ?? '', force: Boolean(input.force) })
        return create(GetBalanceResponseSchema, {
          quotas: [quotaFor('minimax', 'acc-minimax')],
        })
      },
    })

    renderWithClient({ client, children: <BalancePage /> })
    const row = await screen.findByRole('listitem', { name: 'minimax 额度行' })
    expect(asked).toEqual([])

    await user.click(screen.getByRole('button', { name: '刷新额度' }))

    await waitFor(() => {
      expect(asked).toEqual([{ upstreamId: '', force: true }])
    })
    await user.click(
      within(row).getByRole('button', { name: '展开 minimax 的额度明细' })
    )
    await waitFor(() => {
      expect(asked.filter((c) => c.upstreamId === 'minimax')).toHaveLength(1)
      expect(asked[0]).toEqual({ upstreamId: '', force: true })
    })
  })
})
