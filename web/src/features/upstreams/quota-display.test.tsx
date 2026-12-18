import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AccountSchema,
  BalanceSummarySchema,
  ListCredentialsResponseSchema,
  ListUpstreamsResponseSchema,
  ProviderPolicy,
  TokenPlanSchema,
  TokenPlanWindowSchema,
  UpstreamQuotaSchema,
  UpstreamSchema,
  UpstreamState,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import type { Account } from '@/gen/agentfacade/admin/v1/admin_pb'
import { UpstreamsPage } from '@/features/upstreams/index'
import { mockAdminClient as makeClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

/**
 * 账号的额度。
 *
 * 三样额度，单位不一样：套餐额度（百分比）、积分（点数）、余额（钱）。有套餐
 * 额度就显示套餐额度，没有才显示积分；余额有就另外显示。额度挂在账号上 ——
 * 同一个平台下的两个账号各有多少，是各自的数。
 */
function platform(accounts: Account[]) {
  return create(UpstreamSchema, {
    id: 'tokenrhythm',
    kind: 'tokenrhythm',
    label: 'TokenRhythm',
    state: UpstreamState.READY,
    policy: ProviderPolicy.EXPIRY_FIRST,
    policies: [ProviderPolicy.EXPIRY_FIRST],
    accountCount: accounts.length,
    hasEnabledAccount: true,
    accounts,
  })
}

/** 展开平台那一行，看它名下的账号。 */
async function openAccounts(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    await screen.findByRole('button', {
      name: '展开 tokenrhythm 的账号与凭据',
    })
  )
}

describe('账号的额度', () => {
  it('积分、套餐额度、余额各按各的样子显示', async () => {
    const user = userEvent.setup({ delay: null })
    const client = makeClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            platform([
              create(AccountSchema, {
                id: 'tokenrhythm',
                platform: 'tokenrhythm',
                alias: '有点数的',
                enabled: true,
                status: 'usable',
                credentialCount: 1,
                quota: create(UpstreamQuotaSchema, {
                balance: create(BalanceSummarySchema, {
                  available: 1200,
                  unit: 'credits',
                  total: 2000,
                  used: 800,
                }),
                }),
              }),
              create(AccountSchema, {
                id: 'tokenrhythm-2',
                platform: 'tokenrhythm',
                alias: '有套餐的',
                enabled: true,
                status: 'usable',
                credentialCount: 1,
                quota: create(UpstreamQuotaSchema, {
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
              }),
              create(AccountSchema, {
                id: 'tokenrhythm-3',
                platform: 'tokenrhythm',
                alias: '有钱的',
                enabled: true,
                status: 'usable',
                credentialCount: 1,
                quota: create(UpstreamQuotaSchema, {
                  balance: create(BalanceSummarySchema, {
                    available: 42.5,
                    unit: 'CNY',
                  }),
                }),
              }),
            ]),
          ],
        }),
      ListCredentials: () =>
        create(ListCredentialsResponseSchema, { credentials: [] }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await openAccounts(user)
    await screen.findByText('有点数的')

    // 积分：点数。
    expect(screen.getAllByText('余额').length).toBeGreaterThan(0)
    expect(screen.getByText('1,200 点')).toBeInTheDocument()

    // 套餐额度：百分比，每个窗口带窗口类型标签。
    expect(screen.getByText('套餐额度 · 5 小时')).toBeInTheDocument()
    expect(screen.getByText('套餐额度 · 每周')).toBeInTheDocument()
    expect(screen.getByText('剩 72%')).toBeInTheDocument()
    expect(screen.getByText('剩 15%')).toBeInTheDocument()
    // 余额：钱。
    expect(screen.getAllByText('余额').length).toBeGreaterThan(0)
    expect(screen.getByText('¥42.50')).toBeInTheDocument()
  })

  it('一个账号既有积分又有余额时，两个分开显示，不加起来', async () => {
    const user = userEvent.setup({ delay: null })
    const client = makeClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            platform([
              create(AccountSchema, {
                id: 'tokenrhythm',
                platform: 'tokenrhythm',
                alias: '租户一',
                enabled: true,
                status: 'usable',
                credentialCount: 1,
                quota: create(UpstreamQuotaSchema, {
                  balance: create(BalanceSummarySchema, {
                    available: 1200,
                    unit: 'credits',
                    total: 1200,
                    used: 0,
                  }),
                }),
              }),
              create(AccountSchema, {
                id: 'tokenrhythm-2',
                platform: 'tokenrhythm',
                alias: '租户二',
                enabled: true,
                status: 'usable',
                credentialCount: 1,
                quota: create(UpstreamQuotaSchema, {
                  balance: create(BalanceSummarySchema, {
                    available: 42.5,
                    unit: 'CNY',
                  }),
                }),
              }),
            ]),
          ],
        }),
      ListCredentials: () =>
        create(ListCredentialsResponseSchema, { credentials: [] }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await openAccounts(user)
    await screen.findByText('租户一')

    expect(screen.getAllByText('余额').length).toBeGreaterThan(0)
    expect(screen.getByText('1,200 点')).toBeInTheDocument()
    expect(screen.getByText('¥42.50')).toBeInTheDocument()
    // 没有把点数当钱加起来的那个数。
    expect(screen.queryByText(/1,?242\.50/)).not.toBeInTheDocument()
  })
  it('没有额度的账号给一个横杠', async () => {
    const user = userEvent.setup({ delay: null })
    const client = makeClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            platform([
              create(AccountSchema, {
                id: 'tokenrhythm',
                platform: 'tokenrhythm',
                alias: '租户一',
                enabled: true,
                status: 'usable',
                credentialCount: 1,
              }),
            ]),
          ],
        }),
      ListCredentials: () =>
        create(ListCredentialsResponseSchema, { credentials: [] }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await openAccounts(user)
    await screen.findByText('租户一')

    expect(screen.queryByText('套餐额度')).not.toBeInTheDocument()
    expect(screen.queryByText('余额')).not.toBeInTheDocument()
  })

  it('有套餐额度就显示套餐额度，不并列显示积分', async () => {
    const user = userEvent.setup({ delay: null })
    const client = makeClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            platform([
              create(AccountSchema, {
                id: 'minimax',
                platform: 'minimax',
                alias: '主账号',
                enabled: true,
                status: 'usable',
                credentialCount: 1,
                quota: create(UpstreamQuotaSchema, {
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
              }),
            ]),
          ],
        }),
      ListCredentials: () =>
        create(ListCredentialsResponseSchema, { credentials: [] }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await openAccounts(user)
    await screen.findByText('主账号')

    expect(screen.getByText('套餐额度 · 5 小时')).toBeInTheDocument()
    expect(screen.getByText('套餐额度 · 每周')).toBeInTheDocument()
    expect(screen.queryByText('余额')).not.toBeInTheDocument()
  })
})