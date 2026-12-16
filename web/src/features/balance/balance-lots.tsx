import { useTranslation } from 'react-i18next'
import type { BalanceLot } from '@/gen/agentfacade/admin/v1/admin_pb'
import { EmptyState } from '@/components/async-state'
import { StatusBadge } from '@/components/status-badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatDate, isFarFuture, remainingDays } from '@/lib/format'
import { formatQuotaAmount } from '@/features/balance/platform-quotas'

/**
 * 数值面里的每一笔：赠金、充值本金、签到批、活动池、资源包、额度桶……
 *
 * 钱与积分同一张表：单位由 balance.unit 说清，列名与数值都按它显示，
 * 不加 ¥、不加 $（积分类）。
 *
 * 到期时间原样显示平台的日期：平台用 2099-12-31 标记「永不过期」，这里
 * 不翻译它。倒计时那一列对这种批次给「—」。
 *
 * 表里只留还有数的批次，快用完的排前面，永不过期的排最后。
 */
export function BalanceLotsTable({
  lots,
  unit,
}: {
  lots: BalanceLot[]
  /** 计量单位（CNY / USD / credits……），列名与数值按它显示。 */
  unit?: string
}) {
  const { t } = useTranslation()
  const visible = lots
    .filter((lot) => lot.remaining > 0)
    .sort((a, b) => {
      const farA = isFarFuture(a.expiresAt)
      const farB = isFarFuture(b.expiresAt)
      if (farA !== farB) return farA ? 1 : -1
      if (a.expiresAt === b.expiresAt) return 0
      return a.expiresAt < b.expiresAt ? -1 : 1
    })

  if (visible.length === 0) {
    return (
      <EmptyState title={t('balance.emptyBalanceLots')} />
    )
  }

  const unitLabel = unit && unit.trim() !== '' ? ` (${unit.trim()})` : ''

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t('balance.lot')}</TableHead>
          <TableHead>{t('balance.source')}</TableHead>
          <TableHead className='text-right'>
            {t('balance.remaining')}
            {unitLabel}
          </TableHead>
          <TableHead>{t('balance.expiresAt')}</TableHead>
          <TableHead>{t('balance.countdown')}</TableHead>
          <TableHead>{t('balance.state')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {visible.map((lot) => (
          <BalanceLotRow key={lot.id} lot={lot} unit={unit} />
        ))}
      </TableBody>
    </Table>
  )
}

function BalanceLotRow({ lot, unit }: { lot: BalanceLot; unit?: string }) {
  const { t } = useTranslation()
  const far = isFarFuture(lot.expiresAt)
  const days = remainingDays(lot.expiresAt)

  return (
    <TableRow>
      <TableCell>
        <span className='font-mono text-xs'>{lot.id}</span>
      </TableCell>
      <TableCell>{lot.sourceLabel || '—'}</TableCell>
      <TableCell className='text-right font-mono'>
        {formatQuotaAmount(lot.remaining, unit)}
      </TableCell>
      <TableCell className='font-mono text-xs'>
        {formatDate(lot.expiresAt)}
      </TableCell>
      <TableCell className='text-xs'>
        {far || days === null ? (
          '—'
        ) : days === 0 ? (
          <span className='text-destructive'>{t('balance.expired')}</span>
        ) : (
          t('balance.days', { days })
        )}
      </TableCell>
      <TableCell>
        <StatusBadge status={lot.status} />
      </TableCell>
    </TableRow>
  )
}
