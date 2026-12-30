import { defineIntegration } from '@wegent/smart-app-sdk/integration'

interface Summary {
  pendingApproval: number
  queued: number
  shipped: number
  incidents: number
  affected: number
}

function incident(data: Summary) {
  if (data.incidents)
    return {
      topic: '报障工单',
      evidence: '有 ' + data.incidents + ' 件故障未解决，影响 ' + data.affected + ' 人',
      goal: '优先恢复服务并告知受影响用户',
    }
  if (data.queued)
    return {
      topic: '待发货',
      evidence: '有 ' + data.queued + ' 单待发货',
      goal: '核对库存与出库安排',
    }
  if (data.pendingApproval)
    return {
      topic: '采购审批',
      evidence: '有 ' + data.pendingApproval + ' 单待审批',
      goal: '提醒采购负责人核对单据',
    }
}

export default defineIntegration(async ({ sources, issues, state, model, project }) => {
  const data = await sources.read<Summary>('summary')
  if (!Object.values(data).every(n => Number.isSafeInteger(n) && n >= 0))
    throw new Error('Invalid metrics')
  const current = incident(data)
  const signature = JSON.stringify(current ?? null)
  const facts = [
    '待审批 ' + data.pendingApproval,
    '待发货 ' + data.queued,
    '已发货 ' + data.shipped,
    '未解决工单 ' + data.incidents,
    '影响 ' + data.affected + ' 人',
  ].join(' · ')
  let advice = state.get<string>('suggestion')
  if (signature !== state.get<string>('signature')) {
    advice =
      project.model && current
        ? await model.generate(
            '你是值班负责人。只针对“' +
              current.topic +
              '”给同事一句简短可执行的中文建议。目标是' +
              current.goal +
              '。不要编造具体原因、时间、负责人或其他业务，只回答建议。',
            current.evidence
          )
        : undefined
    state.set('signature', signature)
    if (advice) state.set('suggestion', advice)
    else state.delete('suggestion')
  }
  issues.upsert('operations', {
    title: '运营值班 · ' + (current ? current.topic : '运行正常'),
    description: facts + (current && advice ? '\n\n值班建议 · ' + advice : ''),
    status: current ? 'in_progress' : 'completed',
  })
})
