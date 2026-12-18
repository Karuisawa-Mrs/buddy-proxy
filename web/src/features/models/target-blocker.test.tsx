import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { afterEach, describe, expect, it } from 'vitest'
import { screen } from '@testing-library/react'
import {
  ListPublishedModelsResponseSchema,
  PublishedModelSchema,
  PublishedTargetSchema,
  TargetBlocker,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { setLang } from '@/lib/i18n'
import { PublishedModelsPage } from '@/features/models/index'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

type TargetFields = Omit<
  MessageInitShape<typeof PublishedTargetSchema>,
  '$typeName' | '$unknown'
>

function target(blocker: TargetBlocker, fields: TargetFields = {}) {
  return create(PublishedTargetSchema, {
    groupName: 'g',
    upstreamModel: 'm',
    blocked: true,
    blocker,
    ...fields,
  })
}

function renderTargets(targets: ReturnType<typeof target>[]) {
  const client = mockAdminClient({
    ListPublishedModels: () =>
      create(ListPublishedModelsResponseSchema, {
        models: [
          create(PublishedModelSchema, {
            id: 'model',
            enabled: true,
            published: true,
            targets,
          }),
        ],
      }),
  })
  renderWithClient({ client, children: <PublishedModelsPage /> })
}

describe('模型目标接不了的原因', () => {
  afterEach(async () => {
    await setLang('zh')
    localStorage.removeItem('agentfacade.lang')
  })

  it('标红已足够，不再写「接不了」句子；原因只放在 title 里', async () => {
    const cases: [TargetBlocker, string][] = [
      [TargetBlocker.UPSTREAM_DISABLED, '平台已停用'],
      [TargetBlocker.NO_CREDENTIAL, '没有可用凭据'],
      [TargetBlocker.CREDENTIAL_EXPIRED, '凭据已过期'],
      [TargetBlocker.CREDENTIAL_REJECTED, '凭据被拒绝'],
      [TargetBlocker.OUT_OF_CREDITS, '额度用尽'],
      [TargetBlocker.COOLING, '冷却中'],
      [TargetBlocker.QUEUED, '排队中'],
      [TargetBlocker.LOGGING_IN, '正在登录'],
      [TargetBlocker.UNKNOWN, '这个目标现在接不了'],
    ]
    renderTargets(
      cases.map(([blocker], index) =>
        target(blocker, { upstreamModel: `m-${index}` })
      )
    )

    for (const [index, [, reason]] of cases.entries()) {
      const name = await screen.findByText(`g / m-${index}`)
      expect(name).toHaveAttribute('title', reason)
      expect(name.className).toContain('text-red-600')
    }
    expect(screen.queryByText(/接不了：/)).not.toBeInTheDocument()
  })

  it('冷却与额度用尽只在 title 里补恢复时刻，正文只保留恢复时间', async () => {
    renderTargets([
      target(TargetBlocker.COOLING, {
        upstreamModel: 'cool',
        recoversAtMs: 1793160000000n,
        blockerReason: 'refused',
      }),
      target(TargetBlocker.OUT_OF_CREDITS, {
        upstreamModel: 'credits',
        recoversAtMs: 1793163600000n,
        blockerReason: 'quota',
      }),
    ])

    const cooling = await screen.findByText('g / cool')
    expect(cooling.getAttribute('title')).toMatch(
      /^冷却中，.+ 恢复（上游拒绝服务）$/
    )
    const credits = screen.getByText('g / credits')
    expect(credits.getAttribute('title')).toMatch(/^额度用尽，.+ 恢复（quota）$/)
    expect(screen.getAllByText(/恢复 /)).toHaveLength(2)
    expect(screen.queryByText(/接不了/)).not.toBeInTheDocument()
  })

  it('UNSPECIFIED 不显示，blocked=false 也不显示', async () => {
    renderTargets([
      target(TargetBlocker.UNSPECIFIED, { upstreamModel: 'unspecified' }),
      target(TargetBlocker.COOLING, {
        upstreamModel: 'unblocked',
        blocked: false,
      }),
    ])

    await screen.findByText('主路由当前公布 1 个（共 1 个）。')
    const unspecified = screen.getByText('g / unspecified')
    expect(unspecified).not.toHaveAttribute('title')
    const unblocked = screen.getByText('g / unblocked')
    expect(unblocked).not.toHaveAttribute('title')
    expect(screen.queryByText(/接不了/)).not.toBeInTheDocument()
  })

  it('英文下冷却原因只放在 title 里', async () => {
    await setLang('en')
    renderTargets([
      target(TargetBlocker.COOLING, {
        upstreamModel: 'cool',
        recoversAtMs: 1793160000000n,
        blockerReason: 'refused',
      }),
    ])

    const name = await screen.findByText('g / cool')
    expect(name.getAttribute('title')).toMatch(
      /^Cooling down, .+ \(Upstream refused the request\)$/
    )
    expect(screen.queryByText(/Unavailable:/)).not.toBeInTheDocument()
    expect(screen.queryByText(/接不了/)).not.toBeInTheDocument()
  })
})
