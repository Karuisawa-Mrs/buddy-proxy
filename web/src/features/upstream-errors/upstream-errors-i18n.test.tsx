import { afterEach, describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { setLang } from '@/lib/i18n'
import type {
  ListUpstreamErrorsResponse,
  UpstreamErrorGroup,
  UpstreamErrorKindTotal,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { UpstreamErrorsView } from '@/features/upstream-errors'

/**
 * 归类标签必须中英都登记：漏一个，界面上就出现一个没人看得懂的机器名。
 * 这里把面板认识的每个归类都过一遍，两套词典各查一遍，漏了就红。
 */
const KINDS = [
  'region',
  'credential',
  'no-balance',
  'rate-limit',
  'timeout',
  'server',
  'request',
  'unreachable',
  'refused',
  'connection',
  'queued',
  'model',
  'quota',
  'pre-commit-silence',
  'unknown',
] as const

const ZH_LABELS: Record<(typeof KINDS)[number], string> = {
  region: '地区不可用',
  credential: '凭据被拒',
  'no-balance': '额度用尽',
  'rate-limit': '被限流',
  timeout: '超时',
  server: '上游故障',
  request: '请求本身的问题',
  unreachable: '连不上',
  refused: '被拒',
  connection: '连接失败',
  queued: '排队',
  model: '模型不可用',
  quota: '额度用完',
  'pre-commit-silence': '上游没答',
  unknown: '原因不明',
}

const EN_LABELS: Record<(typeof KINDS)[number], string> = {
  region: 'Region blocked',
  credential: 'Credential refused',
  'no-balance': 'Out of quota',
  'rate-limit': 'Rate limited',
  timeout: 'Timeout',
  server: 'Upstream fault',
  request: 'Bad request',
  unreachable: 'Unreachable',
  refused: 'Refused',
  connection: 'Connection failed',
  queued: 'Queued',
  model: 'Model unavailable',
  quota: 'Quota exhausted',
  'pre-commit-silence': 'No answer from upstream',
  unknown: 'Unknown',
}

function renderWithKinds() {
  return render(
    <UpstreamErrorsView
      data={{
        ...({} as ListUpstreamErrorsResponse),
        groups: KINDS.map((kind, index) => ({
          upstreamId: `upstream-${index}`,
          model: `model-${index}`,
          upstreamStatus: 429,
          message: `message for ${kind}`,
          kind,
          count: BigInt(index + 1),
          firstTs: 1700000000000n,
          lastTs: 1700000001000n,
        })) as UpstreamErrorGroup[],
        byKind: KINDS.map((kind, index) => ({
          kind,
          count: BigInt(index + 1),
        })) as UpstreamErrorKindTotal[],
      }}
      kindFilter=''
      onKindToggle={() => {}}
    />
  )
}

describe('报错页（双语）', () => {
  afterEach(async () => {
    // 还原默认语言，别的用例还指望中文。
    await setLang('zh')
    localStorage.removeItem('agentfacade.lang')
  })

  it('中文：每个归类都有标签，界面上不出现机器名', () => {
    renderWithKinds()
    for (const kind of KINDS) {
      // 卡片与表行各出现一次。
      expect(screen.getAllByText(ZH_LABELS[kind]).length).toBe(2)
    }
    // 卡片 + 表行，每个归类至少出现两次（有行数对得上的归类）。
    expect(screen.getAllByText('被限流').length).toBeGreaterThanOrEqual(2)
  })

  it('英文：切到 en 之后标签跟着换', async () => {
    await setLang('en')
    renderWithKinds()
    for (const kind of KINDS) {
      // 卡片与表行各出现一次。
      expect(screen.getAllByText(EN_LABELS[kind]).length).toBe(2)
    }
    expect(screen.queryByText('No upstream rejections in this period'))
      .not.toBeInTheDocument()
    expect(screen.getByText('First seen')).toBeInTheDocument()
    expect(screen.queryByText('首次')).not.toBeInTheDocument()
  })
})
