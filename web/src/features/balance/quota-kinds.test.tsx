import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  BalanceLotSchema,
  BalanceSummarySchema,
  GetBalanceResponseSchema,
  ListUpstreamsResponseSchema,
  type UpstreamQuota,
  UpstreamQuotaSchema,
  UpstreamSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { BalancePage } from '@/features/balance/index'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

const EXPIRES_AT = BigInt(Date.UTC(2030, 0, 15))

type Client = ReturnType<typeof mockAdminClient>

/** 假客户端：一家平台的清单，加上这一家的额度。 */
function clientWith(upstreamId: string, quotas: UpstreamQuota[]) {
  return mockAdminClient({
    ListUpstreams: () =>
      create(ListUpstreamsResponseSchema, {
        upstreams: [create(UpstreamSchema, {
          id: upstreamId,
          label: upstreamId,
          quotaPluginId: 'quota',
        })],
      }),
    GetBalance: () => create(GetBalanceResponseSchema, { quotas }),
  })
}

/** 摆一个平台，取它的明细区。明细区就是那一份额度。 */
async function openPlatform(client: Client, upstreamId: string) {
  const user = userEvent.setup({ delay: null })
  renderWithClient({ client, children: <BalancePage /> })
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
  return screen.getByRole('region', { name: `${upstreamId} 额度明细` })
}

/**
 * 额度分三种：余额（钱）、积分（点数）、套餐额度（百分比）。
 *
 * 三者不叠加、不换算、不求和 —— 单位不同，加起来的数没有意义。
 */
describe('额度按种类渲染', () => {
  it('积分账号显示点数，不写成钱', async () => {
    const client = clientWith('qoder-cn', [
      create(UpstreamQuotaSchema, {
        upstreamId: 'qoder-cn',
        accountId: 'qoder-cn',
        balance: create(BalanceSummarySchema, {
          available: 1200,
          unit: 'credits',
          total: 2000,
          used: 800,
          note: '每天 100 点，连签 3 天',
          lots: [
            create(BalanceLotSchema, {
              id: 'credit-1',
              sourceLabel: '套餐额度',
              remaining: 1200,
              expiresAt: EXPIRES_AT,
              status: 'active',
            }),
          ],
        }),
      }),
    ])

    const detail = await openPlatform(client, 'qoder-cn')

    expect(within(detail).getByText('余额')).toBeInTheDocument()
    // 剩余、总额、已用都是点数。
    expect(within(detail).getAllByText('1,200 点').length).toBeGreaterThan(0)
    expect(within(detail).getByText('2,000 点')).toBeInTheDocument()
    expect(within(detail).getByText('800 点')).toBeInTheDocument()
    // 明细也在。
    expect(within(detail).getByText('credit-1')).toBeInTheDocument()
    expect(
      within(detail).getByText('每天 100 点，连签 3 天'),
    ).toBeInTheDocument()
    // 点数不是钱。
    expect(within(detail).queryByText(/¥/)).not.toBeInTheDocument()
  })

  it('平台只报剩余、不报总额的时候，剩余那个数照旧显示', async () => {
    const client = clientWith('workbuddy-cn', [
      create(UpstreamQuotaSchema, {
        upstreamId: 'workbuddy-cn',
        accountId: 'workbuddy-cn',
        balance: create(BalanceSummarySchema, {
          available: 42,
          unit: 'credits',
          total: 0,
          used: 0,
        }),
      }),
    ])

    const detail = await openPlatform(client, 'workbuddy-cn')

    expect(within(detail).getByText('余额')).toBeInTheDocument()
    // 平台只报剩余、不报总额（total 为 0）的时候，那个余量是唯一有信息量的
    // 数字，藏起来就只剩一句没有信息的话了。所以照旧显示。
    expect(within(detail).getAllByText('42 点').length).toBeGreaterThan(0)
    // 总额和已用是平台没给的说法，不硬凑。
    expect(within(detail).queryByText('总额')).not.toBeInTheDocument()
    expect(within(detail).queryByText('已用')).not.toBeInTheDocument()
  })

  it('余量是 0：摆出「可用 0 点」，note 也在', async () => {
    const client = clientWith('workbuddy-cn', [
      create(UpstreamQuotaSchema, {
        upstreamId: 'workbuddy-cn',
        accountId: 'workbuddy-cn',
        balance: create(BalanceSummarySchema, {
          available: 0,
          unit: 'credits',
          total: 0,
          used: 0,
          note: '已领到「X」，23:00 生效',
        }),
      }),
    ])

    const detail = await openPlatform(client, 'workbuddy-cn')

    // 服务端给了这一份额度，问过了，余量就是 0：摆在面上是诚实的。
    // 藏掉它等于把「知道是 0」又打回「不知道」。
    expect(detail).toHaveTextContent('可用 0 点')
    // 总额和已用是平台没给的说法，不硬凑。
    expect(within(detail).queryByText('总额')).not.toBeInTheDocument()
    expect(within(detail).queryByText('已用')).not.toBeInTheDocument()
    // 两句并存不矛盾：现在可用额度就是 0，且 23:00 回来。
    expect(
      within(detail).getByText('已领到「X」，23:00 生效'),
    ).toBeInTheDocument()
  })

  it('余额账号显示钱、明细和最早到期', async () => {
    const client = clientWith('tokenrhythm', [
      create(UpstreamQuotaSchema, {
        upstreamId: 'tokenrhythm',
        accountId: 'tokenrhythm:1',
        balance: create(BalanceSummarySchema, {
          available: 42.5,
          unit: 'CNY',
          nextExpiryAt: EXPIRES_AT,
          lots: [
            create(BalanceLotSchema, {
              id: 'balance-1',
              sourceLabel: '新人活动',
              remaining: 42.5,
              expiresAt: EXPIRES_AT,
              status: 'active',
            }),
          ],
        }),
      }),
    ])

    const detail = await openPlatform(client, 'tokenrhythm')

    expect(within(detail).getByText('最早到期')).toBeInTheDocument()
    expect(within(detail).getByText('余额')).toBeInTheDocument()
    expect(within(detail).getAllByText('¥42.50').length).toBeGreaterThan(0)
    expect(within(detail).getByText('balance-1')).toBeInTheDocument()
  })

  it('积分和余额各是各的，不加在一起', async () => {
    const client = clientWith('tokenrhythm', [
      create(UpstreamQuotaSchema, {
        upstreamId: 'tokenrhythm',
        accountId: 'tokenrhythm:1',
        balance: create(BalanceSummarySchema, {
          available: 1200,
          unit: 'credits',
          total: 1200,
          used: 0,
        }),
      }),
      create(UpstreamQuotaSchema, {
        upstreamId: 'tokenrhythm',
        accountId: 'tokenrhythm:2',
        balance: create(BalanceSummarySchema, {
          available: 42.5,
          unit: 'CNY',
        }),
      }),
    ])

    const detail = await openPlatform(client, 'tokenrhythm')

    expect(within(detail).getAllByText('余额').length).toBeGreaterThan(0)
    // 两个数都在。
    expect(within(detail).getAllByText('1,200 点').length).toBeGreaterThan(0)
    expect(within(detail).getAllByText('¥42.50').length).toBeGreaterThan(0)
    // 没有加起来的那个数。
    expect(within(detail).queryAllByText(/1,?242\.50/)).toHaveLength(0)
    expect(within(detail).queryAllByText(/¥1,?242\.50/)).toHaveLength(0)
  })

  it('平台清单本身是空的时候给空状态', async () => {
    const client = mockAdminClient({
      ListUpstreams: () => create(ListUpstreamsResponseSchema, {}),
      GetBalance: () => create(GetBalanceResponseSchema, {}),
    })

    renderWithClient({ client, children: <BalancePage /> })

    expect(await screen.findByText('网关没有返回任何平台')).toBeInTheDocument()
  })
})

/**
 * 明细里每个账号写它的名字，没名字才退回 id。
 *
 * 光看 id 认不出是哪个账号：同一个平台下几个账号的 id 都是序号。
 */
describe('明细里的账号写名字', () => {
  function balance() {
    return create(BalanceSummarySchema, {
      available: 100,
      unit: 'credits',
      total: 100,
      used: 0,
    })
  }

  it('有名字：写名字，不显示账号 id', async () => {
    const client = clientWith('minimax', [
      create(UpstreamQuotaSchema, {
        upstreamId: 'minimax',
        accountId: '8',
        accountName: 'Token Plan',
        balance: balance(),
      }),
    ])

    const detail = await openPlatform(client, 'minimax')

    expect(within(detail).getByText('账号 Token Plan')).toBeInTheDocument()
    expect(within(detail).queryByText('8')).toBeNull()
    expect(within(detail).queryByText(/账号 8/)).toBeNull()
  })

  it('账号 id 与平台 id 相同：同样只写名字', async () => {
    const client = clientWith('qoder-cn', [
      create(UpstreamQuotaSchema, {
        upstreamId: 'qoder-cn',
        accountId: 'qoder-cn',
        accountName: 'Sync Bot',
        balance: balance(),
      }),
    ])

    const detail = await openPlatform(client, 'qoder-cn')

    expect(within(detail).getByText('账号 Sync Bot')).toBeInTheDocument()
    expect(within(detail).queryByText(/qoder-cn/)).toBeNull()
  })

  it('没名字：写未命名账号，不显示数字 id', async () => {
    const client = clientWith('minimax', [
      create(UpstreamQuotaSchema, {
        upstreamId: 'minimax',
        accountId: '8',
        accountName: '',
        balance: balance(),
      }),
    ])

    const detail = await openPlatform(client, 'minimax')

    expect(within(detail).getByText('未命名账号')).toBeInTheDocument()
    expect(within(detail).queryByText('8')).toBeNull()
    expect(within(detail).queryByText(/账号 8/)).toBeNull()
  })
})
