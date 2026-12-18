import { create } from '@bufbuild/protobuf'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AccountSchema,
  ConfigItemSchema,
  ListConfigResponseSchema,
  ListPluginsResponseSchema,
  ListUpstreamsResponseSchema,
  PluginCapability,
  PluginPlatformSchema,
  PluginSchema,
  PluginState,
  SetConfigResponseSchema,
  SetPluginStateResponseSchema,
  UpstreamSchema,
  UpstreamState,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import type { ConfigItem, Plugin, Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'
import { QuotaPluginsPage } from '@/features/quota-plugins/index'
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

function plugin(options: {
  id: string
  label: string
  state?: PluginState
  platformId?: string
  capabilities?: PluginCapability[]
}): Plugin {
  return create(PluginSchema, {
    id: options.id,
    label: options.label,
    state: options.state ?? PluginState.ACTIVE,
    capabilities: options.capabilities ?? [PluginCapability.FORWARD],
    platforms: options.platformId
      ? [
          create(PluginPlatformSchema, {
            platformId: options.platformId,
            label: options.platformId,
            baseUrl: 'https://example.com/v1',
          }),
        ]
      : [],
    fields: [],
  })
}

function platform(id: string, accountCount = 0, pluginId = ''): Upstream {
  return create(UpstreamSchema, {
    id,
    kind: 'openai',
    label: id,
    baseUrl: 'https://example.com/v1',
    state: UpstreamState.READY,
    pluginIds: pluginId ? [pluginId] : [],
    accountCount,
    accounts: Array.from({ length: accountCount }, (_, index) =>
      create(AccountSchema, {
        id: `${id}-acc-${index + 1}`,
        platform: id,
        alias: '',
        enabled: true,
        status: 'usable',
        credentialCount: 1,
      })
    ),
  })
}

function configItem(
  key: string,
  label: string,
  pluginId: string,
  extra: Partial<{ value: string; source: string }> = {}
): ConfigItem {
  return create(ConfigItemSchema, {
    key,
    group: pluginId ? '' : 'general',
    label,
    value: extra.value ?? '1000',
    source: extra.source ?? 'default',
    fallback: '1000',
    description: '',
    secret: false,
    hasValue: true,
    pluginId,
  })
}

function clientOf(options: {
  plugins: Plugin[]
  upstreams?: Upstream[]
  items?: ConfigItem[]
  onSetConfig?: (input: { key?: string; value?: string }) => void
}) {
  return mockAdminClient({
    ListPlugins: () => create(ListPluginsResponseSchema, { plugins: options.plugins }),
    ListUpstreams: () =>
      create(ListUpstreamsResponseSchema, { upstreams: options.upstreams ?? [] }),
    ListConfig: () =>
      create(ListConfigResponseSchema, { items: options.items ?? [] }),
    SetConfig: (input) => {
      options.onSetConfig?.(input)
      return create(SetConfigResponseSchema, { ok: true, message: '已保存' })
    },
    SetPluginState: () => create(SetPluginStateResponseSchema, { ok: true }),
  })
}

describe('插件列表页', () => {
  beforeEach(() => {
    toastSuccess.mockClear()
    toastError.mockClear()
    window.history.replaceState(null, '', '/')
  })

  it('一行一个插件：名字摆出来，每行一个开关', async () => {
    const client = clientOf({
      plugins: [
        plugin({ id: 'qiniu', label: '七牛云资源包' }),
        plugin({ id: 'wallet', label: 'TokenRhythm 钱包', state: PluginState.OFF }),
      ],
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const list = await screen.findByRole('list', { name: '插件列表' })
    expect(
      within(list).getByRole('listitem', { name: '插件 七牛云资源包' })
    ).toBeInTheDocument()
    expect(within(list).getAllByRole('switch')).toHaveLength(2)
    expect(
      within(list).getByRole('switch', { name: '七牛云资源包 的开关' })
    ).toBeChecked()
    expect(
      within(list).getByRole('switch', { name: 'TokenRhythm 钱包 的开关' })
    ).not.toBeChecked()
  })

  it('启用的插件匹配到有账号的平台时名字右边标「已生效」', async () => {
    const client = clientOf({
      plugins: [
        plugin({ id: 'qiniu', label: '七牛云资源包', platformId: 'my-qiniu' }),
        plugin({ id: 'lonely', label: '没账号的插件', platformId: 'no-account' }),
        plugin({
          id: 'off',
          label: '停用的插件',
          state: PluginState.OFF,
          platformId: 'off-platform',
          capabilities: [PluginCapability.QUOTA],
        }),
      ],
      upstreams: [
        platform('my-qiniu', 1, 'qiniu'),
        platform('no-account', 0, 'lonely'),
        platform('off-platform', 1, 'off'),
      ],
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const activeRow = await screen.findByRole('listitem', {
      name: '插件 七牛云资源包',
    })
    expect(within(activeRow).getByText('已生效')).toBeInTheDocument()
    expect(
      within(screen.getByRole('listitem', { name: '插件 没账号的插件' })).queryByText('已生效')
    ).toBeNull()
    expect(
      within(screen.getByRole('listitem', { name: '插件 停用的插件' })).queryByText('已生效')
    ).toBeNull()
  })

  it('展开插件显示它的设置项，固定设置项不混进来，并且可以编辑保存', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { key?: string; value?: string }[] = []
    const client = clientOf({
      plugins: [plugin({ id: 'qiniu', label: '七牛云资源包' })],
      items: [
        configItem('QINIU_INTERVAL_MS', '刷新间隔', 'qiniu', { value: '30000' }),
        configItem('REQUIRE_API_KEY', '是否开启 API KEY 验证', ''),
      ],
      onSetConfig: (input) => sent.push({ key: input.key, value: input.value }),
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const toggle = await screen.findByRole('button', {
      name: '展开 七牛云资源包 的设置',
    })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveAttribute('aria-controls', 'plugin-settings-qiniu')
    expect(screen.queryByRole('region', { name: '插件 七牛云资源包' })).toBeNull()
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const region = screen.getByRole('region', { name: '插件 七牛云资源包' })
    expect(region).toHaveAttribute('id', 'plugin-settings-qiniu')

    expect(await screen.findByText('刷新间隔')).toBeInTheDocument()
    expect(screen.queryByText('是否开启 API KEY 验证')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '改' }))
    const input = screen.getByLabelText('新值')
    await user.clear(input)
    await user.type(input, '60000')
    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(sent).toEqual([{ key: 'QINIU_INTERVAL_MS', value: '60000' }])
    })
  })

  it('没有设置项的插件展开后写「插件无设置项」', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientOf({
      plugins: [plugin({ id: 'qiniu', label: '七牛云资源包' })],
      items: [configItem('REQUIRE_API_KEY', '是否开启 API KEY 验证', '')],
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    await user.click(
      await screen.findByRole('button', { name: '展开 七牛云资源包 的设置' })
    )
    expect(await screen.findByText('插件无设置项')).toBeInTheDocument()
  })

  it('单开：展开另一个插件时前一个收起', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientOf({
      plugins: [
        plugin({ id: 'qiniu', label: '七牛云资源包' }),
        plugin({ id: 'wallet', label: 'TokenRhythm 钱包' }),
      ],
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const first = await screen.findByRole('button', {
      name: '展开 七牛云资源包 的设置',
    })
    const second = screen.getByRole('button', {
      name: '展开 TokenRhythm 钱包 的设置',
    })
    await user.click(first)
    expect(
      screen.getByRole('region', { name: '插件 七牛云资源包' })
    ).toBeInTheDocument()

    await user.click(second)
    expect(first).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('region', { name: '插件 七牛云资源包' })).toBeNull()
    expect(
      screen.getByRole('region', { name: '插件 TokenRhythm 钱包' })
    ).toBeInTheDocument()
  })
})
