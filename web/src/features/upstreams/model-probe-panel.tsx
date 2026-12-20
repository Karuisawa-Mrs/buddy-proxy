import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { FlaskConical, RefreshCw } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { formatLocalMoment } from '@/lib/format'
import { describeErrorText } from '@/lib/errors'
import i18n from '@/lib/i18n'
import {
  ModelProbeState,
  type ModelProbeAccount,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import {
  useModelProbeStatus,
  useRunModelProbes,
} from '@/features/upstreams/model-probes-api'

function countsOf(account: ModelProbeAccount) {
  let available = 0
  let unavailable = 0
  let unknown = 0
  for (const model of account.models) {
    if (model.state === ModelProbeState.MODEL_PROBE_AVAILABLE) available += 1
    else if (model.state === ModelProbeState.MODEL_PROBE_UNAVAILABLE)
      unavailable += 1
    else unknown += 1
  }
  return { available, unavailable, unknown }
}

/**
 * One compact status block for real-inference model detection across every
 * enabled account. Only explicit model-level refusals hide a model; this panel
 * reports unknown separately so "not confirmed" never reads as "unavailable".
 */
export function ModelProbePanel() {
  const { t } = useTranslation()
  const run = useRunModelProbes()
  const status = useModelProbeStatus(run.isPending)
  const data = status.data
  const running = run.isPending || data?.running === true
  const accounts = useMemo(
    () => (data?.accounts ?? []).filter((account) => account.models.length > 0),
    [data]
  )
  const totals = useMemo(
    () =>
      accounts.reduce(
        (sum, account) => {
          const counts = countsOf(account)
          return {
            available: sum.available + counts.available,
            unavailable: sum.unavailable + counts.unavailable,
            unknown: sum.unknown + counts.unknown,
          }
        },
        { available: 0, unavailable: 0, unknown: 0 }
      ),
    [accounts]
  )
  const empty = data !== undefined && data.lastRunAtMs === 0n && accounts.length === 0

  return (
    <Card className='mb-4'>
      <CardContent className='flex flex-col gap-3 py-4'>
        <div className='flex flex-wrap items-start justify-between gap-3'>
          <div className='min-w-0 space-y-1'>
            <div className='flex items-center gap-2'>
              <FlaskConical className='size-4 text-muted-foreground' />
              <h2 className='text-sm font-medium'>
                {t('upstreams.modelProbeTitle')}
              </h2>
            </div>
            <p className='max-w-3xl text-xs leading-relaxed text-muted-foreground'>
              {t('upstreams.modelProbeDescription')}
            </p>
          </div>
          <Button
            variant='outline'
            size='sm'
            disabled={running}
            aria-busy={running}
            onClick={() => run.mutate({})}
          >
            <RefreshCw
              className={running ? 'motion-safe:animate-spin' : undefined}
            />
            {running
              ? t('upstreams.modelProbeRunning')
              : t('upstreams.modelProbeRun')}
          </Button>
        </div>

        {status.isLoading ? (
          <p className='text-xs text-muted-foreground' role='status'>
            {t('upstreams.modelProbeLoading')}
          </p>
        ) : status.isError && !data ? (
          <p className='text-xs text-red-700 dark:text-red-400' role='alert'>
            {t('upstreams.modelProbeLoadFailed')}{' '}
            {describeErrorText(status.error, i18n.t)}
          </p>
        ) : empty && running ? (
          <p className='text-xs text-muted-foreground' role='status'>
            {t('upstreams.modelProbeStarting')}
          </p>
        ) : empty ? (
          <p className='text-xs text-muted-foreground'>
            {t('upstreams.modelProbeNever')}
          </p>
        ) : accounts.length === 0 && running ? (
          <p className='text-xs text-muted-foreground' role='status'>
            {t('upstreams.modelProbeStarting')}
          </p>
        ) : accounts.length === 0 ? (
          <p className='text-xs text-muted-foreground'>
            {t('upstreams.modelProbeEmpty')}
          </p>
        ) : (
          <>
            <div className='flex flex-wrap items-center gap-x-3 gap-y-1 text-xs'>
              <span className='text-muted-foreground'>
                {t('upstreams.modelProbeLastRun', {
                  time: formatLocalMoment(data?.lastRunAtMs),
                })}
              </span>
              <Badge
                variant='outline'
                className='border-emerald-300 text-emerald-700 dark:border-emerald-800 dark:text-emerald-400'
              >
                {t('upstreams.modelProbeAvailable', {
                  count: totals.available,
                })}
              </Badge>
              <Badge
                variant='outline'
                className='border-red-300 text-red-700 dark:border-red-800 dark:text-red-400'
              >
                {t('upstreams.modelProbeUnavailable', {
                  count: totals.unavailable,
                })}
              </Badge>
              <Badge variant='outline' className='text-muted-foreground'>
                {t('upstreams.modelProbeUnknown', { count: totals.unknown })}
              </Badge>
              {running && (
                <span className='text-muted-foreground' role='status'>
                  {t('upstreams.modelProbeBackground')}
                </span>
              )}
            </div>

            {accounts.length > 0 && (
              <div className='grid gap-2 sm:grid-cols-2 xl:grid-cols-3'>
                {accounts.map((account) => {
                  const counts = countsOf(account)
                  const hidden = account.models
                    .filter(
                      (model) =>
                        model.state ===
                        ModelProbeState.MODEL_PROBE_UNAVAILABLE
                    )
                    .map((model) => model.modelId)
                  return (
                    <div
                      key={account.upstreamId}
                      className='min-w-0 rounded-md border px-3 py-2 text-xs'
                    >
                      <div className='flex items-baseline justify-between gap-2'>
                        <span className='truncate font-medium'>
                          {account.label || account.kind}
                        </span>
                        <span className='shrink-0 text-[11px] text-muted-foreground'>
                          {account.kind}
                        </span>
                      </div>
                      <div className='mt-1 text-muted-foreground'>
                        {t('upstreams.modelProbeAccountSummary', counts)}
                      </div>
                      {hidden.length > 0 && (
                        <div className='mt-1 break-words text-[11px] text-red-700 dark:text-red-400'>
                          {t('upstreams.modelProbeRejected', {
                            models: hidden.join(', '),
                          })}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  )
}
