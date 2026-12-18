import { create } from '@bufbuild/protobuf'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  ConfigItemSchema,
  ConfigKind,
  GenerateGatewayAPIKeyResponseSchema,
  GetGatewayAPIKeyResponseSchema,
  ListConfigResponseSchema,
  SetConfigResponseSchema,
  SetGatewayAPIKeyResponseSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { ConfigPage } from '@/features/config/index'
import { maskGatewayApiKey } from '@/features/config/config-items'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

const { toastSuccess, toastError } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), {
    error: toastError,
    success: toastSuccess,
  }),
  Toaster: () => null,
}))

const API_KEY = 'oc-1234567890abcdef9f3a'
const GENERATED_KEY = 'oc-fedcba09876543211234'

function requireApiKeyItem(value = 'false') {
  return create(ConfigItemSchema, {
    key: 'REQUIRE_API_KEY',
    label: '是否开启 API KEY 验证',
    value,
    source: 'default',
    fallback: 'false',
    group: 'gateway',
    kind: ConfigKind.BOOLEAN,
    description: '开启后，调用网关的 agent 必须带 API KEY',
  })
}

function apiKeyRow(): HTMLElement {
  const row = screen
    .getAllByRole('row')
    .find((candidate) => candidate.textContent?.includes('调用方放在'))
  if (!row) throw new Error('界面上没有 API KEY 这一行')
  return row
}

const writeText = vi.fn().mockResolvedValue(undefined)

beforeEach(() => {
  writeText.mockClear()
  toastSuccess.mockClear()
  toastError.mockClear()
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  })
})

async function renderPage({
  configValue = 'false',
  apiKey = '',
  generateKey = GENERATED_KEY,
}: {
  configValue?: string
  apiKey?: string
  generateKey?: string
} = {}) {
  const state = { configValue, apiKey }
  const sentConfig: { key?: string; value?: string; clear?: boolean }[] = []
  const sentKeys: string[] = []
  const events: string[] = []
  let generateCalls = 0
  let getCalls = 0

  const client = mockAdminClient({
    ListConfig: () =>
      create(ListConfigResponseSchema, {
        items: [requireApiKeyItem(state.configValue)],
      }),
    GetGatewayAPIKey: () => {
      getCalls++
      return create(GetGatewayAPIKeyResponseSchema, { apiKey: state.apiKey })
    },
    SetGatewayAPIKey: (input) => {
      events.push('setApiKey')
      sentKeys.push(input.apiKey ?? '')
      state.apiKey = input.apiKey ?? ''
      return create(SetGatewayAPIKeyResponseSchema, { ok: true })
    },
    GenerateGatewayAPIKey: () => {
      generateCalls++
      return create(GenerateGatewayAPIKeyResponseSchema, {
        apiKey: generateKey,
      })
    },
    SetConfig: (input) => {
      events.push('setConfig')
      sentConfig.push({
        key: input.key,
        value: input.value,
        clear: input.clear,
      })
      if (input.key === 'REQUIRE_API_KEY') state.configValue = input.value ?? ''
      return create(SetConfigResponseSchema, { ok: true })
    },
  })

  renderWithClient({ client, children: <ConfigPage /> })
  const user = userEvent.setup({ delay: null })
  await user.click(await screen.findByRole('tab', { name: /网关/ }))
  await screen.findByText('是否开启 API KEY 验证')
  return {
    user,
    state,
    sentConfig,
    sentKeys,
    events,
    generateCalls: () => generateCalls,
    getCalls: () => getCalls,
  }
}

describe('设置页的 API KEY', () => {
  it('未配置时当前值与来源都说未设置，操作是填写', async () => {
    const { getCalls } = await renderPage()

    const row = apiKeyRow()
    expect(within(row).getAllByText('未设置')).toHaveLength(2)
    expect(within(row).getByRole('button', { name: '填写' })).toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: '修改' })).toBeNull()
    expect(within(row).queryByText(/尚未配置 API KEY/)).toBeNull()
    await waitFor(() => expect(getCalls()).toBeGreaterThan(0))
  })

  it('已有 KEY 时显示掩码、已配置与修改，完整 KEY 不出现在界面上', async () => {
    const { user } = await renderPage({ apiKey: API_KEY })

    await screen.findByText(maskGatewayApiKey(API_KEY))
    const row = apiKeyRow()
    expect(screen.queryByText(API_KEY)).toBeNull()
    expect(within(row).getByText('已配置')).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: '修改' })).toBeInTheDocument()
    expect(screen.queryByText(/尚未配置 API KEY/)).toBeNull()

    await user.click(within(row).getByRole('button', { name: '修改' }))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'API KEY' })).toHaveValue('')
  })

  it('手动填写后保存才写 SetGatewayAPIKey，界面按服务端返回更新', async () => {
    const { user, sentKeys, sentConfig } = await renderPage()
    await screen.findAllByText('未设置')

    await user.click(screen.getByRole('button', { name: '填写' }))
    const input = screen.getByRole('textbox', { name: 'API KEY' }) as HTMLInputElement
    await user.type(input, API_KEY)
    expect(sentKeys).toEqual([])

    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(sentKeys).toEqual([API_KEY]))
    expect(toastSuccess).toHaveBeenCalledWith('API KEY 已保存')
    expect(sentConfig).toEqual([])
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
    await screen.findByText(maskGatewayApiKey(API_KEY))
    const row = apiKeyRow()
    expect(within(row).getByText('已配置')).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: '修改' })).toBeInTheDocument()
    expect(screen.queryByText(API_KEY)).toBeNull()
  })

  it('生成只把候选值填进输入框，保存后才写入网关', async () => {
    const { user, sentKeys, generateCalls } = await renderPage()
    await screen.findAllByText('未设置')

    await user.click(screen.getByRole('button', { name: '填写' }))
    await user.click(screen.getByRole('button', { name: '生成' }))

    await waitFor(() => expect(generateCalls()).toBe(1))
    expect(screen.getByRole('textbox', { name: 'API KEY' })).toHaveValue(GENERATED_KEY)
    expect(sentKeys).toEqual([])

    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(sentKeys).toEqual([GENERATED_KEY]))
    await screen.findByText(maskGatewayApiKey(GENERATED_KEY))
  })

  it('空值（或全空白）保存时显示红框和错误，不发请求', async () => {
    const { user, sentKeys } = await renderPage()
    await screen.findAllByText('未设置')

    await user.click(screen.getByRole('button', { name: '填写' }))
    await user.click(screen.getByRole('button', { name: '保存' }))

    expect(await screen.findByText('API KEY 不能为空')).toBeInTheDocument()
    const input = screen.getByRole('textbox', { name: 'API KEY' })
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(sentKeys).toEqual([])

    await user.type(input, '   ')
    await user.click(screen.getByRole('button', { name: '保存' }))
    expect(screen.getByText('API KEY 不能为空')).toBeInTheDocument()
    expect(sentKeys).toEqual([])
  })

  it('没有 KEY 时打开 REQUIRE_API_KEY：先弹框，取消不开启', async () => {
    const { user, sentConfig, sentKeys } = await renderPage()
    await screen.findAllByText('未设置')

    const toggle = screen.getByRole('switch', {
      name: '是否开启 API KEY 验证',
    })
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    await user.click(toggle)

    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(sentConfig).toEqual([])
    expect(sentKeys).toEqual([])

    await user.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
    expect(sentConfig).toEqual([])
    expect(sentKeys).toEqual([])
    expect(
      screen.getByRole('switch', { name: '是否开启 API KEY 验证' })
    ).toHaveAttribute('aria-checked', 'false')
  })

  it('没有 KEY 时打开 REQUIRE_API_KEY：保存 KEY 成功后再写 REQUIRE_API_KEY=true', async () => {
    const { user, sentConfig, sentKeys, events } = await renderPage()
    await screen.findAllByText('未设置')

    await user.click(
      screen.getByRole('switch', { name: '是否开启 API KEY 验证' })
    )
    await user.type(await screen.findByRole('textbox', { name: 'API KEY' }), API_KEY)
    expect(sentConfig).toEqual([])

    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(sentKeys).toEqual([API_KEY]))
    await waitFor(() =>
      expect(sentConfig).toEqual([
        { key: 'REQUIRE_API_KEY', value: 'true', clear: false },
      ])
    )
    expect(events).toEqual(['setApiKey', 'setConfig'])
    await waitFor(() => {
      expect(
        screen.getByRole('switch', { name: '是否开启 API KEY 验证' })
      ).toHaveAttribute('aria-checked', 'true')
    })
  })

  it('已有 KEY 时开关直接生效，不弹填写框', async () => {
    const { user, sentConfig, sentKeys } = await renderPage({
      apiKey: API_KEY,
    })
    await screen.findByText(maskGatewayApiKey(API_KEY))

    await user.click(
      screen.getByRole('switch', { name: '是否开启 API KEY 验证' })
    )

    await waitFor(() =>
      expect(sentConfig).toEqual([
        { key: 'REQUIRE_API_KEY', value: 'true', clear: false },
      ])
    )
    expect(sentKeys).toEqual([])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(
        screen.getByRole('switch', { name: '是否开启 API KEY 验证' })
      ).toHaveAttribute('aria-checked', 'true')
    })
  })

  it('关闭开关直接写 false，不弹填写框', async () => {
    const { user, sentConfig, sentKeys } = await renderPage({
      configValue: 'true',
      apiKey: API_KEY,
    })
    await screen.findByText(maskGatewayApiKey(API_KEY))

    const toggle = screen.getByRole('switch', {
      name: '是否开启 API KEY 验证',
    })
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    await user.click(toggle)

    await waitFor(() =>
      expect(sentConfig).toEqual([
        { key: 'REQUIRE_API_KEY', value: 'false', clear: false },
      ])
    )
    expect(sentKeys).toEqual([])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('复制按钮把完整 KEY 写进剪贴板并提示已复制', async () => {
    const { user } = await renderPage({ apiKey: API_KEY })
    await screen.findByText(maskGatewayApiKey(API_KEY))

    const copySpy = vi.spyOn(navigator.clipboard, 'writeText')
    await user.click(
      within(apiKeyRow()).getByRole('button', { name: '复制 API KEY' })
    )

    await waitFor(() => expect(copySpy).toHaveBeenCalledWith(API_KEY))
    expect(toastSuccess).toHaveBeenCalledWith('已复制 API KEY')
  })

  it('开启验证但没有 KEY 时在说明行给黄色警告', async () => {
    await renderPage({ configValue: 'true', apiKey: '' })
    const warning = await screen.findByText(
      '尚未配置 API KEY，所有调用都会被拒绝'
    )
    expect(warning).toBeInTheDocument()
    expect(warning.className).toContain('text-amber-600')
  })
})
