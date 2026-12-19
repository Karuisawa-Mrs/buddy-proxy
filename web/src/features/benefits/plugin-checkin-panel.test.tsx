import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AccountSchema,
  BenefitStatusSchema,
  CheckinState,
  GetBenefitStatusResponseSchema,
  RunBenefitNowResponseSchema,
  UpstreamSchema,
  type BenefitStatus,
  type Upstream,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { PluginCheckinPanel } from '@/features/benefits/plugin-checkin-panel'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

/** 一个平台行（带名字与账号）。 */
function platform(
  id: string,
  label = '',
  accounts: { id: string; alias: string; enabled?: boolean }[] = [],
): Upstream {
  return create(UpstreamSchema, {
    id,
    label,
    accounts: accounts.map((entry) =>
      create(AccountSchema, { enabled: true, ...entry })
    ),
  })
}

function benefit(
  overrides: Partial<Omit<BenefitStatus, '$typeName'>> = {}
): BenefitStatus {
  return create(BenefitStatusSchema, {
    upstreamId: 'minimax',
    accountId: 'a1',
    summary: '今日已签到',
    lines: [],
    checkedAt: 0n,
    credits: 0,
    ok: true,
    checkinState: CheckinState.SIGNED,
    ...overrides,
  })
}

type Options = {
  platforms: Upstream[]
  benefits?: BenefitStatus[]
  runLines?: string[]
  runOk?: boolean
}

function setup(options: Options) {
  let statusCalls = 0
  let runCalls = 0
  const client = mockAdminClient({
    GetBenefitStatus: () => {
      statusCalls += 1
      return create(GetBenefitStatusResponseSchema, {
        benefits: options.benefits ?? [],
      })
    },
    RunBenefitNow: () => {
      runCalls += 1
      return create(RunBenefitNowResponseSchema, {
        ok: options.runOk ?? true,
        lines: options.runLines ?? [],
      })
    },
  })
  return { client, statusCalls: () => statusCalls, runCalls: () => runCalls }
}

/** 插件行展开区：只列这个插件名下平台的签到。 */
describe('插件签到详情', () => {
  it('只列插件名下的平台：答复里别的平台不占行', async () => {
    const { client } = setup({
      platforms: [platform('minimax')],
      benefits: [
        benefit({ upstreamId: 'minimax', accountId: 'a1' }),
        benefit({ upstreamId: 'qiniu', accountId: 'b1' }),
      ],
    })

    renderWithClient({
      client,
      children: <PluginCheckinPanel platforms={[platform('minimax')]} />,
    })

    const row = await screen.findByRole('listitem', { name: 'minimax 签到行' })
    expect(within(row).getByText('今日已签到')).toBeInTheDocument()
    expect(screen.queryByRole('listitem', { name: 'qiniu 签到行' })).toBeNull()
  })

  it('插件名下平台没有签到记录时说清没有需要签到的平台', async () => {
    const { client } = setup({
      platforms: [platform('minimax')],
      benefits: [benefit({ upstreamId: 'qiniu' })],
    })

    renderWithClient({
      client,
      children: <PluginCheckinPanel platforms={[platform('minimax')]} />,
    })

    expect(
      await screen.findByText('没有需要签到的平台')
    ).toBeInTheDocument()
  })

  it('聚合：混合时说清比例', async () => {
    const { client } = setup({
      platforms: [platform('minimax')],
      benefits: [
        benefit({ accountId: 'a1', checkinState: CheckinState.SIGNED }),
        benefit({ accountId: 'a2', checkinState: CheckinState.NOT_SIGNED }),
        benefit({ accountId: 'a3', checkinState: CheckinState.NOT_SIGNED }),
      ],
    })

    renderWithClient({
      client,
      children: <PluginCheckinPanel platforms={[platform('minimax')]} />,
    })

    expect(
      within(await screen.findByRole('listitem', { name: 'minimax 签到行' })).getByText(
        '3 个账号中 1 个已签到'
      )
    ).toBeInTheDocument()
  })

  it('反证：UNKNOWN 不算「尚未签到」', async () => {
    const { client } = setup({
      platforms: [platform('minimax')],
      benefits: [
        benefit({ accountId: 'a1', checkinState: CheckinState.UNKNOWN }),
        benefit({ accountId: 'a2', checkinState: CheckinState.UNKNOWN }),
      ],
    })

    renderWithClient({
      client,
      children: <PluginCheckinPanel platforms={[platform('minimax')]} />,
    })

    const row = await screen.findByRole('listitem', { name: 'minimax 签到行' })
    expect(within(row).getByText('今日签到状态未知')).toBeInTheDocument()
    expect(within(row).queryByText('今日尚未签到')).toBeNull()
  })

  it('停用的账号不在签到行里占位', async () => {
    const withDisabled = platform('minimax', '', [
      { id: 'a1', alias: '主号' },
      { id: 'a2', alias: '停用号', enabled: false },
    ])
    const { client } = setup({
      platforms: [withDisabled],
      benefits: [
        benefit({ accountId: 'a1', checkinState: CheckinState.SIGNED }),
        benefit({
          accountId: 'a2',
          checkinState: CheckinState.UNKNOWN,
          summary: '状态未知',
        }),
      ],
    })

    renderWithClient({
      client,
      children: <PluginCheckinPanel platforms={[withDisabled]} />,
    })

    const row = await screen.findByRole('listitem', { name: 'minimax 签到行' })
    expect(within(row).getByText('今日已签到')).toBeInTheDocument()
    expect(within(row).queryByText('停用号')).toBeNull()
    expect(within(row).queryByText('状态未知')).toBeNull()
  })

  it('平台显示名用 label，没有 label 用 id；明细里账号用别名，空白别名写未命名账号', async () => {
    const user = userEvent.setup({ delay: null })
    const { client } = setup({
      platforms: [
        platform('minimax', 'MiniMax', [
          { id: 'a1', alias: '主号' },
          { id: 'a2', alias: '' },
        ]),
        platform('qoder-cn'),
      ],
      benefits: [
        benefit({ upstreamId: 'minimax', accountId: 'a1', credits: 5 }),
        benefit({ upstreamId: 'minimax', accountId: 'a2', summary: '签到未成功', ok: false }),
        benefit({ upstreamId: 'qoder-cn', accountId: 'b1' }),
      ],
    })

    renderWithClient({
      client,
      children: (
        <PluginCheckinPanel
          platforms={[platform('minimax', 'MiniMax', [
            { id: 'a1', alias: '主号' },
            { id: 'a2', alias: '' },
          ]), platform('qoder-cn')]}
        />
      ),
    })

    expect(
      within(await screen.findByRole('listitem', { name: 'minimax 签到行' })).getByText(
        'MiniMax'
      )
    ).toBeInTheDocument()
    expect(
      within(screen.getByRole('listitem', { name: 'qoder-cn 签到行' })).getByText(
        'qoder-cn'
      )
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'minimax 签到' }))
    const detail = screen.getByRole('region', { name: 'minimax 签到明细' })
    expect(within(detail).getByText('主号')).toBeInTheDocument()
    expect(within(detail).getByText('未命名账号')).toBeInTheDocument()
    expect(within(detail).getByText('签到未成功')).toBeInTheDocument()
  })

  it('点「立即签到」调 RunBenefitNow 并逐条显示返回的 lines', async () => {
    const { client, runCalls, statusCalls } = setup({
      platforms: [platform('minimax')],
      benefits: [benefit({ upstreamId: 'minimax', accountId: 'a1' })],
      runLines: ['minimax: +12 点', 'qoder-cn: +8 点'],
    })

    renderWithClient({
      client,
      children: <PluginCheckinPanel platforms={[platform('minimax')]} />,
    })

    const button = await screen.findByRole('button', { name: '立即签到' })
    await userEvent.click(button)

    await waitFor(() => {
      expect(runCalls()).toBe(1)
    })
    const result = await screen.findByLabelText('本次签到')
    expect(within(result).getByText('minimax: +12 点')).toBeInTheDocument()
    expect(within(result).getByText('qoder-cn: +8 点')).toBeInTheDocument()

    await waitFor(() => {
      expect(statusCalls()).toBeGreaterThan(1)
    })
  })
})
