import { defineIntegration } from '@wegent/smart-app-sdk/integration'

type Order = { number: string; sku: string; item: string; quantity: number; approved: boolean }
type Stock = { units: Record<string, number>; shipped: string[] }

export default defineIntegration(async ({ sources, issues, actions }) => {
  const [orders, stock] = await Promise.all([
    sources.read<Order[]>('orders'),
    sources.read<Stock>('inventory'),
  ])
  const shipped = new Set(stock.shipped)
  for (const order of orders) {
    const { number, sku, item, quantity, approved } = order
    const available = stock.units[sku] ?? 0
    const reason = shipped.has(number)
      ? '已发货'
      : !approved
        ? '待采购审批'
        : available < quantity
          ? '库存不足'
          : '等待发货'
    const status = shipped.has(number)
      ? 'completed'
      : !approved
        ? 'pending'
        : available < quantity
          ? 'in_progress'
          : 'in_review'
    issues.upsert(number, {
      title: number + ' · ' + item + ' × ' + quantity,
      description: [
        reason,
        '采购审批 · ' + (approved ? '通过' : '待审'),
        '仓库可用 · ' + available + ' 件',
      ].join('\n\n'),
      status,
    })
    if (status === 'in_review') actions.propose('ship', number, { order: number, sku, quantity })
  }
})
