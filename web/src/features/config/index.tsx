import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PageShell } from '@/components/layout/page-shell'
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from '@/components/async-state'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useConfig } from '@/features/config/api'
import { ConfigItemsTable, pluginIdOf } from '@/features/config/config-items'
import type { ConfigItem } from '@/gen/agentfacade/admin/v1/admin_pb'

type GroupKey = 'general' | 'gateway'

/**
 * tab 的顺序。
 *
 * 只是排个先后：服务端没给的组不画，冒出来的新组接在后面。
 */
const GROUP_ORDER = ['general', 'gateway']

function groupKey(group: string): `configPage.group.${GroupKey}` | null {
  return (GROUP_ORDER as string[]).includes(group)
    ? `configPage.group.${group as GroupKey}`
    : null
}

export function ConfigPage() {
  const { t } = useTranslation()
  const config = useConfig()
  // 打开配置页停在「常规」那一组。
  const [tab, setTab] = useState('general')

  const groups = useMemo(() => {
    const fixed = new Map<string, ConfigItem[]>()
    for (const item of config.data?.items ?? []) {
      // 插件项不归设置页：它们在插件列表页各自的设置面板里。
      if (pluginIdOf(item)) continue
      const group = item.group || 'general'
      const list = fixed.get(group) ?? []
      list.push(item)
      fixed.set(group, list)
    }
    type TabGroup = {
      key: string
      label: string
      title?: string
      items: ConfigItem[]
    }
    const tabs: TabGroup[] = []
    const known = GROUP_ORDER.filter((group) => fixed.has(group))
    const extra = [...fixed.keys()].filter(
      (group) => !GROUP_ORDER.includes(group)
    )
    for (const group of [...known, ...extra]) {
      const key = groupKey(group)
      tabs.push({
        key: group,
        // 认不出的分组不把组键摆到界面上：说成「其它」，组键只放 title 里。
        label: t(key ?? 'configPage.unknownGroup'),
        title: key ? undefined : group,
        items: fixed.get(group) ?? [],
      })
    }
    return tabs
  }, [config.data, t])

  // 选中的那一组没了（比如重取之后分组变了），退回第一组。
  const activeTab = groups.some((group) => group.key === tab)
    ? tab
    : (groups[0]?.key ?? tab)

  if (config.isPending) {
    return <LoadingState />
  }
  if (config.isError) {
    return <ErrorState error={config.error} onRetry={() => config.refetch()} />
  }

  // 有改了还没生效的东西时，服务端说要重启。面板照它说，不自己猜：
  // 面板能改的那几个今天都是热的，但那是服务端的事。
  const pendingRestart = config.data?.pendingRestart ?? false
  const effectText = t(
    pendingRestart ? 'configPage.effectRestart' : 'configPage.effectLive'
  )

  return (
    <PageShell
      title={t('configPage.title')}
      description={t('configPage.description')}
    >
      {groups.length === 0 ? (
        <Card>
          <CardContent>
            <EmptyState title={t('configPage.empty')} />
          </CardContent>
        </Card>
      ) : (
        <Tabs value={activeTab} onValueChange={setTab}>
          <TabsList className='w-full justify-start overflow-x-auto'>
            {groups.map((group) => (
              <TabsTrigger
                key={group.key}
                value={group.key}
                title={group.title}
              >
                {group.label}
                <span className='text-xs text-muted-foreground'>
                  ({group.items.length})
                </span>
              </TabsTrigger>
            ))}
          </TabsList>

          {groups.map((group) => (
            <TabsContent key={group.key} value={group.key}>
              <Card>
                <CardHeader>
                  <CardTitle className='text-base' title={group.title}>
                    {group.label}
                  </CardTitle>
                  <CardDescription>{effectText}</CardDescription>
                </CardHeader>
                <CardContent className='px-0'>
                  <ConfigItemsTable
                    items={group.items}
                    pendingRestart={pendingRestart}
                  />
                </CardContent>
              </Card>
            </TabsContent>
          ))}
        </Tabs>
      )}
    </PageShell>
  )
}
