import { useEffect, useState } from 'react'
import { ConnectError } from '@connectrpc/connect'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { Stethoscope } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useTestAccountInference } from '@/features/accounts/api'
import { useCatalogModels } from '@/features/models/catalog-api'
import { describeErrorText } from '@/lib/errors'
import { formatCount, formatMillis } from '@/lib/format'
import type { Credential, UpstreamState } from '@/gen/agentfacade/admin/v1/admin_pb'

/** 默认提示词：与后端空串时的默认值保持一致。 */
const DEFAULT_PROMPT = 'short reply ok'
const AUTO_EFFORT = '__default__'

/**
 * 推理测试弹窗：用选定的模型、填定的提示词，拿这条凭据真的发一次很短的请求。
 *
 * 模型只能从平台目录里选（目录加载中、为空、失败都不允许提交）。结果留在弹窗
 * 里，改提示词或模型再测也不会把上一次的结果冲掉，直到下一次结果回来。
 */
/**
 * RPC 传输错误直接露出原始报错：ConnectError 优先取 rawMessage（服务端原文），
 * 不套错误码兜底前缀，避免把完整 detail 埋在泛化文案后面。
 */
function transportErrorText(error: unknown, t: TFunction): string {
  if (error instanceof ConnectError) {
    const detail = error.rawMessage || error.message
    if (detail) return detail
  }
  return describeErrorText(error, t)
}

export function InferenceTestDialog({
  open,
  onOpenChange,
  credential,
  platform,
  platformState,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 要测的那条推理凭据。 */
  credential: Credential
  /** 平台 id：模型目录按平台拉。 */
  platform: string
  /** 平台状态：目录查询键带上它，开关变了才跟着重取。 */
  platformState: UpstreamState
}) {
  const { t } = useTranslation()
  const catalog = useCatalogModels(open ? platform : '', platformState)
  const test = useTestAccountInference()
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [prompt, setPrompt] = useState(DEFAULT_PROMPT)

  const models = catalog.data?.models ?? []
  const catalogLoading = catalog.isPending
  const catalogFailed = catalog.isError
  const catalogEmpty = !catalogLoading && !catalogFailed && models.length === 0
  const selectedModel = models.find((item) => item.id === model)
  const effortChoices = (selectedModel?.effortOptions ?? []).filter(
    (level) => level !== 'default' && level !== 'auto'
  )
  const showEffort = effortChoices.length > 0

  // 目录到手后默认选第一个可用模型。目录变了但已选的还在就保留用户的选择。
  useEffect(() => {
    if (models.length === 0) return
    setModel((current) =>
      current && models.some((item) => item.id === current)
        ? current
        : models[0].id
    )
  }, [catalog.data])

  const changeModel = (next: string) => {
    setModel(next)
    setEffort('')
  }

  const canSubmit =
    model !== '' &&
    models.length > 0 &&
    !catalogLoading &&
    !catalogFailed &&
    !test.isPending

  const result = test.data
  const failed = test.isError || (result !== undefined && !result.ok)
  const showResult = test.isError || (result !== undefined && !test.isPending)
  const rate = result
    ? Number.isFinite(result.tokensPerSecond)
      ? result.tokensPerSecond.toFixed(1)
      : '0.0'
    : ''

  const modelId = `inference-model-${credential.id}`
  const effortId = `inference-effort-${credential.id}`
  const promptId = `inference-prompt-${credential.id}`

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-2xl'>
        <DialogHeader>
          <DialogTitle className='flex items-center gap-2'>
            <Stethoscope className='size-4' />
            {t('upstreams.inferenceTitle')}
          </DialogTitle>
          <DialogDescription>
            {t('upstreams.inferenceDescription', {
              name: credential.label || credential.id,
            })}
          </DialogDescription>
        </DialogHeader>

        <div className='grid gap-4'>
          <div className='grid gap-2'>
            <Label htmlFor={modelId}>{t('upstreams.inferenceModel')}</Label>
            <Select
              value={model}
              disabled={catalogLoading || catalogFailed || catalogEmpty}
              onValueChange={changeModel}
            >
              <SelectTrigger
                id={modelId}
                className='w-full'
                aria-label={t('upstreams.inferenceModel')}
              >
                <SelectValue
                  placeholder={t('upstreams.inferenceModelPlaceholder')}
                >
                  {model || undefined}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {models.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {catalogLoading ? (
              <p className='text-xs text-muted-foreground'>
                {t('upstreams.inferenceModelsLoading')}
              </p>
            ) : null}
            {catalogFailed ? (
              <div className='flex items-center gap-1'>
                <p className='text-xs text-destructive'>
                  {t('upstreams.inferenceModelsFailed', {
                    message: describeErrorText(catalog.error, t),
                  })}
                </p>
                <Button
                  type='button'
                  variant='link'
                  size='sm'
                  className='h-auto p-0 text-xs'
                  onClick={() => void catalog.refetch()}
                >
                  {t('upstreams.inferenceModelsRetry')}
                </Button>
              </div>
            ) : null}
            {catalogEmpty ? (
              <p className='text-xs text-muted-foreground'>
                {t('upstreams.inferenceModelsEmpty')}
              </p>
            ) : null}
          </div>

          {showEffort ? (
            <div className='grid gap-2'>
              <Label htmlFor={effortId}>
                {t('upstreams.inferenceEffort')}
              </Label>
              <Select
                value={effort || AUTO_EFFORT}
                onValueChange={(value) =>
                  setEffort(value === AUTO_EFFORT ? '' : value)
                }
              >
                <SelectTrigger
                  id={effortId}
                  className='w-full'
                  aria-label={t('upstreams.inferenceEffort')}
                >
                  <SelectValue
                    placeholder={t('upstreams.inferenceEffortAuto')}
                  />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={AUTO_EFFORT}>
                    {t('upstreams.inferenceEffortAuto')}
                  </SelectItem>
                  {effortChoices.map((level) => (
                    <SelectItem key={level} value={level}>
                      {level}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}

          <div className='grid gap-2'>
            <Label htmlFor={promptId}>{t('upstreams.inferencePrompt')}</Label>
            <Textarea
              id={promptId}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              rows={2}
            />
            <p className='text-xs text-muted-foreground'>
              {t('upstreams.inferencePromptHint')}
            </p>
          </div>

          {test.isPending ? (
            <p className='text-sm text-muted-foreground'>
              {t('upstreams.inferenceRunning')}
            </p>
          ) : null}

          {showResult ? (
            <div className='grid gap-2'>
              <p className='text-sm font-medium'>
                {t('upstreams.inferenceResultTitle')}
              </p>
              <div className='grid gap-3 sm:grid-cols-[minmax(0,1fr)_11rem]'>
                <div
                  data-result={failed ? 'failed' : 'ok'}
                  role={test.isError ? 'alert' : undefined}
                  className={
                    failed
                      ? 'min-h-16 rounded-md border-2 border-destructive bg-destructive/10 p-3 text-sm break-all whitespace-pre-wrap text-destructive'
                      : 'min-h-16 rounded-md border-2 border-emerald-500 bg-emerald-500/10 p-3 text-sm break-all whitespace-pre-wrap'
                  }
                >
                  {test.isError
                    ? transportErrorText(test.error, t)
                    : result?.ok
                      ? result.reply || '—'
                      : result?.message?.trim()
                        ? result.message
                        : t('upstreams.inferenceFailed')}
                </div>
                {result && !test.isError ? (
                  <dl className='grid grid-cols-[auto_1fr] content-start gap-x-3 gap-y-1 text-xs'>
                    <dt className='text-muted-foreground'>
                      {t('upstreams.inferenceDuration')}
                    </dt>
                    <dd>{formatMillis(result.durationMs)}</dd>
                    <dt className='text-muted-foreground'>
                      {t('upstreams.inferencePromptTokens')}
                    </dt>
                    <dd>{formatCount(result.promptTokens)}</dd>
                    <dt className='text-muted-foreground'>
                      {t('upstreams.inferenceCompletionTokens')}
                    </dt>
                    <dd>{formatCount(result.completionTokens)}</dd>
                    <dt className='text-muted-foreground'>
                      {t('upstreams.inferenceTotalTokens')}
                    </dt>
                    <dd>{formatCount(result.totalTokens)}</dd>
                    <dt className='text-muted-foreground'>
                      {t('upstreams.inferenceTokensPerSecond')}
                    </dt>
                    <dd>
                      {t('upstreams.inferenceTokensPerSecondValue', { rate })}
                    </dd>
                  </dl>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant='outline' onClick={() => onOpenChange(false)}>
            {t('upstreams.inferenceClose')}
          </Button>
          <Button
            disabled={!canSubmit}
            onClick={() =>
              test.mutate({
                credentialId: credential.id,
                model,
                prompt,
                effort: showEffort ? effort : '',
              })
            }
          >
            {test.isPending
              ? t('upstreams.inferenceRunning')
              : t('upstreams.inferenceSubmit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
