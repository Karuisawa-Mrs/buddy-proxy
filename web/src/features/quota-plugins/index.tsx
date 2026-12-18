import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { ExpandableRow, useSingleExpanded } from '@/components/expandable-row'
import { PageShell } from '@/components/layout/page-shell'
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from '@/components/async-state'
import { Card, CardContent } from '@/components/ui/card'
import { Switch } from '@/components/ui/switch'
import { useConfig } from '@/features/config/api'
import { ConfigItemsTable, pluginIdOf } from '@/features/config/config-items'
import { usePlugins, useSetPluginState } from '@/features/open-platforms/api'
import { useUpstreams } from '@/features/upstreams/api'
import {
  PluginState,
  type PluginPlatform,
  type Upstream,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { platformVisibleFor } from '@/lib/server-data'

/**
 * 插件列表页：服务端登记的全部插件，一行一个，带开关。
 *
 * 每行 Switch 直接改插件 state（OFF/ACTIVE）；成功后失效 plugins/
 * upstreams 两键（失效表在 server-data.ts，这里不手写 key）。
 * 启用的插件如果匹配到了有账号的平台，名字右边标「已生效」。
 * 展开区是这个插件的设置面板（配置项来自 ListConfig，按 plugin_id 归位）。
 */
export function QuotaPluginsPage() {
  const { t } = useTranslation()
  const pluginsQuery = usePlugins()
  const upstreams = useUpstreams()
  const config = useConfig()
  const setPluginState = useSetPluginState()

  /** 展开着的那个插件。 */
  const expandedRows = useSingleExpanded<string>()
  const plugins = useMemo(
    () => pluginsQuery.data?.plugins ?? [],
    [pluginsQuery.data]
  )
  const platforms = useMemo(
    () => upstreams.data?.upstreams ?? [],
    [upstreams.data]
  )
  /** 平台 id → 平台行：插件自带的平台清单只有 id，账号要回表里拿。 */
  const upstreamOf = useMemo(
    () => new Map(platforms.map((upstream) => [upstream.id, upstream])),
    [platforms]
  )

  if (pluginsQuery.isPending || upstreams.isPending) {
    return <LoadingState />
  }
  if (pluginsQuery.isError) {
    return (
      <ErrorState
        error={pluginsQuery.error}
        onRetry={() => pluginsQuery.refetch()}
      />
    )
  }
  if (upstreams.isError) {
    return (
      <ErrorState error={upstreams.error} onRetry={() => upstreams.refetch()} />
    )
  }

  // 插件自带清单 ∩ 可见行（off 时前端不渲染它的行，与平台页同一判据）。
  const matchedOf = (pluginId: string): Upstream[] =>
    (plugins.find((plugin) => plugin.id === pluginId)?.platforms ?? [])
      .map((entry: PluginPlatform) => upstreamOf.get(entry.platformId))
      .filter(
        (row): row is Upstream =>
          row !== undefined && platformVisibleFor(row, plugins)
      )

  const configItemsOf = (pluginId: string) =>
    (config.data?.items ?? []).filter(
      (item) => pluginIdOf(item) === pluginId
    )

  return (
    <PageShell
      title={t('quotaPlugins.title')}
      description={t('quotaPlugins.description')}
    >
      <Card>
        <CardContent className='px-0'>
          {plugins.length === 0 ? (
            <EmptyState title={t('quotaPlugins.empty')} />
          ) : (
            <div
              role='list'
              aria-label={t('quotaPlugins.listAria')}
              className='grid gap-0'
            >
              {plugins.map((plugin) => {
                const isExpanded = expandedRows.isExpanded(plugin.id)
                const active = plugin.state === PluginState.ACTIVE
                const effective =
                  active &&
                  matchedOf(plugin.id).some(
                    (upstream) => (upstream.accounts?.length ?? 0) > 0
                  )
                const items = configItemsOf(plugin.id)
                return (
                  <div
                    key={plugin.id}
                    role='listitem'
                    aria-label={t('quotaPlugins.itemAria', {
                      label: plugin.label,
                    })}
                    className='border-b last:border-b-0'
                  >
                    <ExpandableRow
                      id={`plugin-settings-${plugin.id}`}
                      regionLabel={t('quotaPlugins.itemAria', {
                        label: plugin.label,
                      })}
                      expanded={isExpanded}
                      onExpandedChange={(next) =>
                        expandedRows.setExpanded(next ? plugin.id : null)
                      }
                      trigger={({ triggerProps, chevron }) => (
                        <div className='flex items-center gap-2 px-4 py-3'>
                          <button
                            type='button'
                            {...triggerProps}
                            aria-label={t('quotaPlugins.expandAria', {
                              action: t(
                                isExpanded
                                  ? 'quotaPlugins.collapse'
                                  : 'quotaPlugins.expand'
                              ),
                              label: plugin.label,
                            })}
                            className='flex min-w-0 flex-1 items-center gap-2 text-left hover:bg-accent'
                          >
                            {chevron}
                            <span className='font-medium'>{plugin.label}</span>
                            {effective ? (
                              <span className='text-xs text-emerald-600 dark:text-emerald-400'>
                                {t('quotaPlugins.effective')}
                              </span>
                            ) : null}
                          </button>
                          <Switch
                            checked={active}
                            disabled={
                              setPluginState.isPending &&
                              setPluginState.variables?.pluginId === plugin.id
                            }
                            onCheckedChange={(checked) =>
                              setPluginState.mutate({
                                pluginId: plugin.id,
                                state: checked
                                  ? PluginState.ACTIVE
                                  : PluginState.OFF,
                              })
                            }
                            aria-label={t('quotaPlugins.switchAria', {
                              label: plugin.label,
                            })}
                          />
                        </div>
                      )}
                      content={({ contentProps }) => (
                        <div
                          {...contentProps}
                          className='grid gap-4 px-4 pb-4 ps-10'
                        >
                          {config.isPending ? (
                            <LoadingState label={t('quotaPlugins.settingsLoading')} />
                          ) : config.isError ? (
                            <ErrorState
                              error={config.error}
                              onRetry={() => config.refetch()}
                            />
                          ) : items.length === 0 ? (
                            <p className='text-sm text-muted-foreground'>
                              {t('quotaPlugins.noSettings')}
                            </p>
                          ) : (
                            <div className='overflow-x-auto rounded-md border'>
                              <ConfigItemsTable
                                items={items}
                                pendingRestart={
                                  config.data?.pendingRestart ?? false
                                }
                              />
                            </div>
                          )}
                        </div>
                      )}
                    />
                  </div>
                )
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </PageShell>
  )
}
