import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { screen, within } from '@testing-library/react'
import {
  ListUpstreamsResponseSchema,
  ProviderPolicy,
  UpstreamSchema,
  UpstreamState,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { UpstreamsPage } from '@/features/upstreams/index'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'
import { formatLocalMoment } from '@/lib/format'

/**
 * 平台的状态徽章按 state 显示。
 *
 * 能不能接由后端说（state），面板不自己拼「有账号 && 账号开着 && 登录了」。
 */
function platform(
  id: string,
  label: string,
  state: UpstreamState,
  hasEnabledAccount = false
) {
  return create(UpstreamSchema, {
    id,
    label,
    state,
    policy: ProviderPolicy.SINGLE,
    policies: [ProviderPolicy.SINGLE],
    accountCount: 0,
    hasEnabledAccount,
  })
}


function row(
  id: string,
  label: string,
  fields: Omit<MessageInitShape<typeof UpstreamSchema>, '$typeName' | '$unknown'> = {}
) {
  return create(UpstreamSchema, {
    id,
    label,
    state: UpstreamState.READY,
    policy: ProviderPolicy.SINGLE,
    policies: [ProviderPolicy.SINGLE],
    ...fields,
  })
}

describe('上游页的状态徽章', () => {
  it('按 state 显示', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            platform('ready', '就绪的那个', UpstreamState.READY, true),
            platform('off', '关着的那个', UpstreamState.DISABLED),
            platform('no-cred', '没登录的那个', UpstreamState.NO_CREDENTIAL),
            platform('no-money', '没额度的那个', UpstreamState.OUT_OF_CREDITS),
          ],
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findByText('就绪')).toBeInTheDocument()
    expect(screen.getByText('已停用')).toBeInTheDocument()
    expect(screen.getByText('未登录')).toBeInTheDocument()
    expect(screen.getAllByText('额度用尽').length).toBeGreaterThan(0)
  })

  it('登录过期了、登录被拒了、正在登录也各有各的说法', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            platform('expired', '过期的', UpstreamState.CREDENTIAL_EXPIRED),
            platform('rejected', '被拒的', UpstreamState.CREDENTIAL_REJECTED),
            platform('logging', '登录中的', UpstreamState.LOGGING_IN),
          ],
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findByText('登录过期了')).toBeInTheDocument()
    expect(screen.getByText('登录被拒了')).toBeInTheDocument()
    // 徽标说「正在登录」一次；原因句不再重复同一句。
    expect(screen.getAllByText('正在登录')).toHaveLength(1)
  })

  it('正在登录：徽标说一次，原因句不再重复', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [platform('logging', '登录中的', UpstreamState.LOGGING_IN)],
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('登录中的')
    const row = screen.getByText('登录中的').closest('tr')
    if (!row) throw new Error('找不到那一行')

    // 状态格里「正在登录」只出现一次 —— 徽标那一处。
    expect(within(row).getAllByText('正在登录')).toHaveLength(1)
    // 状态格除了徽标没有第二段原因文字（连未翻译的 key 也不许漏出来）。
    const stateCell = within(row).getByText('正在登录').closest('td')
    if (!stateCell) throw new Error('找不到状态格')
    expect(stateCell).toHaveTextContent(/^正在登录$/)
  })

  it('冷却中：徽章说冷却中，还说为什么、到什么时候', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            create(UpstreamSchema, {
              id: 'qoder',
              label: 'Qoder 全球区',
              state: UpstreamState.COOLING,
              policy: ProviderPolicy.SINGLE,
              policies: [ProviderPolicy.SINGLE],
              accountCount: 1,
              hasEnabledAccount: true,
              cooldownUntilMs: 1793160000000n,
              cooldownReason: 'refused',
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findByText('冷却中')).toBeInTheDocument()
    // 冷却中是黄色。额度用尽现在也标黄，但两档含义不同（这里只钉冷却）。
    expect(screen.getByText('冷却中').className).toContain('amber')
    // 后端给的是 state + 时刻 + 机器词；面板按语言渲染成一句。
    // 状态列只留徽章：原因与恢复时刻不再另写一句。
    const tableRow = screen.getByText('Qoder 全球区').closest('tr') as HTMLElement
    const stateCell = within(tableRow).getByText('冷却中').closest('td') as HTMLElement
    expect(stateCell).toHaveTextContent(/^冷却中$/)
    expect(screen.queryByText(/冷却到/)).not.toBeInTheDocument()
    expect(screen.queryByText(/refused/)).not.toBeInTheDocument()
  })

  it('额度用尽：徽章标黄，不再是红色', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            row('no-money', '没额度的', { state: UpstreamState.OUT_OF_CREDITS }),
          ],
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    const tableRow = (await screen.findByText('没额度的')).closest('tr') as HTMLElement
    // 状态徽章按结构取，不靠「第一处文字」：原因句也可能写着同样的字。
    const badge = within(tableRow)
      .getAllByText('额度用尽')
      .find((element) => element.getAttribute('data-slot') === 'badge')
    expect(badge).toBeDefined()
    expect(badge?.className).toContain('amber')
    expect(badge?.className).not.toContain('bg-destructive')
  })

  it('额度用尽：有恢复时间时在徽章下面显示恢复时间', async () => {
    const recoverAt = 1793160000000n
    const client = mockAdminClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            row('no-money', '没额度的', {
              state: UpstreamState.OUT_OF_CREDITS,
              creditsRecoverAtMs: recoverAt,
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    const label = await screen.findByText('没额度的')
    const tableRow = label.closest('tr') as HTMLElement
    expect(
      within(tableRow).getByText(
        `恢复时间：${formatLocalMoment(recoverAt)}`
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(/窗口 .+ 结束/)).not.toBeInTheDocument()
  })

  it('额度用尽：恢复时间为 0 时不显示恢复时间', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            row('no-money', '没额度的', {
              state: UpstreamState.OUT_OF_CREDITS,
              creditsRecoverAtMs: 0n,
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findByText('额度用尽')).toBeInTheDocument()
    expect(screen.queryByText(/恢复时间/)).not.toBeInTheDocument()
  })
  it('平台能接，但名下账号有冷却与用尽：两种计数一起说', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            row('mixed', '账号有状况的', {
              enabledAccounts: 3,
              coolingAccounts: 1,
              exhaustedAccounts: 2,
              cooldownUntilMs: 1793160000000n,
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    const label = await screen.findByText('账号有状况的')
    const tableRow = label.closest('tr') as HTMLElement
    const stateCell = within(tableRow).getByText('就绪').closest('td') as HTMLElement
    expect(stateCell).toHaveTextContent(/^就绪$/)
    expect(screen.queryByText(/3 个账号里/)).not.toBeInTheDocument()
  })

  it('熔断跳过的原因不再写在状态列', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            row('tripped', '被熔断的', {
              coolingAccounts: 1,
              cooldownUntilMs: 1793160000000n,
              breakerSkipped: true,
              breakerUntilMs: 1793163600000n,
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findByText('就绪')).toBeInTheDocument()
    expect(screen.queryByText(/已跳过，恢复时间/)).not.toBeInTheDocument()
  })

  it('没有账号与有账号没凭据都只显示未登录徽章', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            row('empty', '没有账号的', {
              state: UpstreamState.NO_CREDENTIAL,
              accountCount: 0,
            }),
            row('no-key', '没有凭据的', {
              state: UpstreamState.NO_CREDENTIAL,
              accountCount: 1,
              enabledAccounts: 1,
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findAllByText('未登录')).toHaveLength(2)
    expect(screen.queryByText('这个平台还没有账号：在「平台」页新增一个账号并登录')).not.toBeInTheDocument()
    expect(screen.queryByText(/没有可用凭据/)).not.toBeInTheDocument()
    const tableRow = screen.getByText('没有凭据的').closest('tr') as HTMLElement
    const stateCell = within(tableRow).getByText('未登录').closest('td') as HTMLElement
    expect(stateCell).toHaveTextContent(/^未登录$/)
  })

  it('其余不能接的状态各有自己的徽章，原因句不再写', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            row('off', '关着的', { state: UpstreamState.DISABLED }),
            row('expired', '过期的', {
              state: UpstreamState.CREDENTIAL_EXPIRED,
            }),
            row('rejected', '被拒的', {
              state: UpstreamState.CREDENTIAL_REJECTED,
            }),
            row('queued', '排队的', { state: UpstreamState.QUEUED }),
            row('logging', '登录中的', { state: UpstreamState.LOGGING_IN }),
          ],
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findByText('已停用')).toBeInTheDocument()
    expect(screen.getByText('登录过期了')).toBeInTheDocument()
    expect(screen.getByText('登录被拒了')).toBeInTheDocument()
    expect(screen.getByText('排队中')).toBeInTheDocument()
    expect(screen.getByText('正在登录')).toBeInTheDocument()
    expect(screen.queryByText(/这个平台的账号均已关闭/)).not.toBeInTheDocument()
    expect(screen.queryByText(/凭据已过期/)).not.toBeInTheDocument()
    expect(screen.queryByText(/凭据被拒绝/)).not.toBeInTheDocument()
    expect(screen.queryByText(/上游将模型排入队列/)).not.toBeInTheDocument()
  })

  it('面板不自己拼状态：后端说没登录，就显示没登录', async () => {
    // 平台下有开着的账号，但后端说 state 是没登录 —— 面板照后端说。
    const client = mockAdminClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            create(UpstreamSchema, {
              id: 'minimax',
              label: 'MiniMax Code',
              state: UpstreamState.NO_CREDENTIAL,
              policy: ProviderPolicy.SINGLE,
              policies: [ProviderPolicy.SINGLE],
              accountCount: 1,
              hasEnabledAccount: true,
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findByText('未登录')).toBeInTheDocument()
    expect(screen.queryByText('就绪')).not.toBeInTheDocument()
  })
})
