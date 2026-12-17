import { useEffect, useState } from 'react'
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

/**
 * 推理测试弹窗：用选定的模型、填定的提示词，拿这条凭据真的发一次很短的请求。
 *
 * 模型只能从平台目录里选（目录加载中、为空、失败都不允许提交）。结果留在弹窗
 * 里，改提示词或模型再测也不会把上一次的结果冲掉，直到下一次结果回来。
 */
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
  const [prompt, setPrompt] = useState(DEFAULT_PROMPT)

  const models = catalog.data?.models ?? []
  const catalogLoading = catalog.isPending
  const catalogFailed = catalog.isError
  const catalogEmpty = !catalogLoading && !catalogFailed && models.length === 0

  // 目录到手后默认选第一个可用模型。目录变了但已选的还在就保留用户的选择。
  useEffect(() => {
    if (models.length === 0) return
    setModel((current) =>
      current && models.some((item) => item.id === current)
        ? current
        : models[0].id
    )
  }, [catalog.data])

  const canSubmit =
    model !== '' &&
    models.length > 0 &&
    !catalogLoading &&
    !catalogFailed &&
    !test.isPending

  const result = test.data
  const submittedPrompt = test.variables?.prompt ?? ''
  const rate = result
    ? Number.isFinite(result.tokensPerSecond)
      ? result.tokensPerSecond.toFixed(1)
      : '0.0'
    : ''

  const modelId = `inference-model-${credential.id}`
  const promptId = `inference-prompt-${credential.id}`

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-lg'>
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
              onValueChange={setModel}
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

          {test.isError ? (
            <p role='alert' className='text-sm text-destructive'>
              {t('upstreams.inferenceRequestFailed', {
                message: describeErrorText(test.error, t),
              })}
            </p>
          ) : null}

          {result && !test.isPending ? (
            <div className='grid gap-2 rounded-md border p-3'>
              <p className='text-sm font-medium'>
                {t('upstreams.inferenceResultTitle')}
              </p>
              <p
                className={
                  result.ok
                    ? 'text-sm text-muted-foreground'
                    : 'text-sm text-destructive'
                }
              >
                {result.ok
                  ? t('upstreams.inferenceOk')
                  : t('upstreams.inferenceFailed')}
              </p>
              {result.message ? (
                <p
                  className={
                    result.ok
                      ? 'text-xs text-muted-foreground'
                      : 'text-xs text-destructive'
                  }
                >
                  {result.message}
                </p>
              ) : null}
              <dl className='grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs'>
                <dt className='text-muted-foreground'>
                  {t('upstreams.inferencePromptUsed')}
                </dt>
                <dd className='break-all whitespace-pre-wrap'>
                  {submittedPrompt || '—'}
                </dd>
                <dt className='text-muted-foreground'>
                  {t('upstreams.inferenceReply')}
                </dt>
                <dd className='break-all whitespace-pre-wrap'>
                  {result.reply || '—'}
                </dd>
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
