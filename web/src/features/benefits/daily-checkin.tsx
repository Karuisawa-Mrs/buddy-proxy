import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { useBenefitStatus, useRunBenefitNow } from '@/features/upstreams/benefits'
import {
  BenefitRunResult,
  CheckinItem,
} from '@/features/benefits/checkin-item'

/**
 * 每日签到统一区。
 *
 * 签到状态是后端给的一份：哪个账号签过、加了多少点、什么时候签的，面板原样
 * 显示，不自己算「今天签没签」。多个平台的账号混在一张表里，因为签到这件事
 * 对面板来说是同一件事。
 */
export function DailyCheckinPanel() {
  const { t } = useTranslation()
  const status = useBenefitStatus()
  const run = useRunBenefitNow()
  const benefits = status.data?.benefits ?? []

  // 没有登记签到的账号：整块不出现，别占位置。
  if (benefits.length === 0) return null


  return (
    <Card>
      <CardHeader>
        <div className='flex items-start justify-between gap-3'>
          <div className='grid gap-1'>
            <CardTitle>{t('benefits.dailyTitle')}</CardTitle>
            <CardDescription>{t('benefits.dailyDescription')}</CardDescription>
          </div>
          <Button
            size='sm'
            onClick={() => run.mutate()}
            disabled={run.isPending}
          >
            {t(run.isPending ? 'benefits.checking' : 'benefits.checkinShort')}
          </Button>
        </div>
      </CardHeader>
      <CardContent className='grid gap-3'>
        {/* 签到项平铺：容器自动换行，每项按内容自适应，窄屏折到下一行 */}
        <div className='flex flex-wrap gap-2'>
          {benefits.map((benefit) => (
            <CheckinItem
              key={benefit.accountId}
              benefit={benefit}
              label={benefit.accountId}
              credits
              failure='text'
              className='w-fit min-w-0 max-w-full rounded-lg border p-3'
            />
          ))}
        </div>

        {run.data ? <BenefitRunResult result={run.data} /> : null}
      </CardContent>
    </Card>
  )
}
