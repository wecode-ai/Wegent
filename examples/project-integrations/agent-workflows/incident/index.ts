import { defineIntegration, type IntegrationContext } from '@wegent/smart-app-sdk/integration'

type Alert = {
  id: string
  revision: string
  symptom: string
  checkoutMs: number
  affected: number
  reviewed: boolean
}
type Probe = '灰度' | '库存'
const checkoutBudget = 300
const inventoryBudget = 180

function count(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw Error('Invalid measurement')
  return value
}

async function inspect(sources: IntegrationContext['sources'], probe: Probe, alert: Alert) {
  const { id, revision } = alert
  if (probe === '灰度') {
    const data = await sources.read<{
      revision: string
      canaryMs: number
      stableMs: number
    }>('release', { id, revision })
    if (data.revision !== revision) throw Error('Release snapshot changed')
    const canary = count(data.canaryMs)
    const stable = count(data.stableMs)
    return {
      fact: '发布 · 灰度版 P95 ' + canary + ' ms，稳定版 ' + stable + ' ms',
      recommendation:
        canary > checkoutBudget && stable <= checkoutBudget
          ? '仅灰度版超时，请发布负责人复核变更并评估回退。'
          : undefined,
    }
  }
  const data = await sources.read<{ revision: string; inventoryMs: number }>('upstream', {
    id,
    revision,
  })
  if (data.revision !== revision) throw Error('Upstream snapshot changed')
  const latency = count(data.inventoryMs)
  return {
    fact: '上游 · 库存接口 P95 ' + latency + ' ms，目标 ≤ ' + inventoryBudget + ' ms',
    recommendation:
      latency > inventoryBudget ? '库存接口超时，请上游值班员核对慢请求和容量。' : undefined,
  }
}

function choice(answer: string) {
  return answer.trim().replace(/[。.!！]$/, '')
}

async function investigate({ model, sources }: IntegrationContext, alert: Alert, facts: string[]) {
  const first = choice(
    await model.generate(
      '判断下文告警更可能与哪个相关？仅输出一种分类，灰度或库存。',
      alert.symptom
    )
  )
  if (first !== '灰度' && first !== '库存') throw Error('Invalid probe')
  const initial = await inspect(sources, first, alert)
  facts.push(initial.fact)
  if (initial.recommendation) return initial.recommendation
  const other = first === '灰度' ? '库存' : '灰度'
  const next = choice(
    await model.generate(
      '初步检查未定位原因。判断应继续查' +
        other +
        '还是转人工。仅输出一个词，' +
        other +
        '或人工。',
      { 现象: alert.symptom, 已查但未定位: facts }
    )
  )
  const handoff = '证据不足，转人工排查。请核对请求链路和错误日志。'
  if (next === '人工') return handoff
  if (next !== other) throw Error('Invalid next step')
  const additional = await inspect(sources, other, alert)
  facts.push(additional.fact)
  return additional.recommendation ?? handoff
}

async function diagnose(ctx: IntegrationContext, alert: Alert) {
  const cached = ctx.state.get<{ id: string; revision: string; program: number; report: string }>(
    'diagnosis'
  )
  const program = ctx.run.revision
  if (cached?.id === alert.id && cached.revision === alert.revision && cached.program === program)
    return cached.report
  const facts: string[] = []
  try {
    const advice = await investigate(ctx, alert, facts)
    const report = [...facts, advice].join('\n')
    ctx.state.set('diagnosis', { id: alert.id, revision: alert.revision, program, report })
    return report
  } catch (error) {
    const code = (error as { code?: string })?.code
    if (code !== 'tool' && code !== 'read' && code !== 'model') throw error
    ctx.state.delete('diagnosis')
    return [...facts, '调查服务暂不可用，转人工排查。恢复后将重新调查。'].join('\n')
  }
}

export default defineIntegration(async ctx => {
  const { sources, state, project, issues } = ctx
  const alert = await sources.read<Alert>('alert')
  if (
    typeof alert.id !== 'string' ||
    !/^INC-\d+$/.test(alert.id) ||
    typeof alert.revision !== 'string' ||
    !alert.revision ||
    typeof alert.symptom !== 'string' ||
    !alert.symptom.trim() ||
    alert.symptom.length > 160 ||
    typeof alert.reviewed !== 'boolean'
  )
    throw Error('Invalid incident')
  const affected = count(alert.affected)
  const healthy = count(alert.checkoutMs) <= checkoutBudget && affected === 0
  const report = healthy ? '监控已恢复。' : await diagnose(ctx, alert)
  if (healthy) state.delete('diagnosis')
  const status = !alert.reviewed ? 'in_review' : healthy ? 'completed' : 'in_progress'
  issues.upsert(alert.id, {
    title: alert.id + ' · 结算请求延迟',
    description: [
      '结算 P95 ' +
        alert.checkoutMs +
        ' ms，目标 ≤ ' +
        checkoutBudget +
        ' ms，影响 ' +
        affected +
        ' 人。',
      report,
      alert.reviewed ? '值班员已复核。' : '等待值班员复核。',
    ].join('\n'),
    status: project.statuses.includes(status) ? status : project.statuses[0],
  })
})
