import { defineIntegration, type BrowserPage } from '@wegent/smart-app-sdk/integration'

type Quote = { vendor: string; price: number; warranty: number; delivery: number }
type Brief = {
  id: string
  revision: number
  maxCny: number
  minMonths: number
  maxDays: number
  quotes: Quote[]
}
const documents = new Map([
  ['质保', '/warranty'],
  ['交期', '/delivery'],
])
const origin = 'http://127.0.0.1:47731'
const valid = (n: number) => Number.isSafeInteger(n) && n >= 0

function check(brief: Brief) {
  const { id, revision, maxCny, minMonths, maxDays, quotes } = brief
  if (
    typeof id !== 'string' ||
    !/^[A-Z0-9-]{1,40}$/.test(id) ||
    !revision ||
    ![revision, maxCny, minMonths, maxDays].every(valid) ||
    !Array.isArray(quotes) ||
    !quotes.length
  )
    throw Error('Invalid procurement request')
  const seen = new Set<string>()
  for (const { vendor, price, warranty, delivery } of quotes) {
    if (
      typeof vendor !== 'string' ||
      !/^[一-龥a-zA-Z0-9]{1,24}$/.test(vendor) ||
      seen.has(vendor) ||
      ![price, warranty, delivery].every(valid)
    )
      throw Error('Invalid quotation')
    seen.add(vendor)
  }
}

// Read the visible cards once per document. Never navigate to URLs returned by a model.
async function read(page: BrowserPage, revision: number, path?: string) {
  if (path) await page.goto(path + '?v=' + revision)
  const cards = new Map<string, string[]>()
  for (const row of await page.queryAll('article')) {
    const [vendor, ...facts] = row.text.split(' · ')
    if (row.attributes['data-revision'] !== String(revision) || cards.has(vendor))
      throw Error('Inconsistent disclosure')
    cards.set(vendor, facts)
  }
  return cards
}

function compare(quote: Quote, cards: Map<string, string[]>) {
  const { vendor, price, warranty, delivery } = quote
  const [cost, months, days] = cards.get(vendor) ?? []
  const gaps = new Map<string, string>()
  const concerns: string[] = []
  if (cost !== price + '元') concerns.push('报价缺失或不一致')
  for (const [topic, fact, expected] of [
    ['质保', months, '质保' + warranty + '个月'],
    ['交期', days, '交期' + delivery + '天'],
  ]) {
    if (!fact || fact === topic + '待查') gaps.set(topic, expected)
    else if (fact !== expected) concerns.push(topic + '与公示不符')
  }
  return { quote, gaps, concerns }
}

const instruction =
  '你是采购研究员。选择最能补全待核实信息的官方资料。只输出一个可选名称，不要解释。无法核实时选人工。'

function verify(row: ReturnType<typeof compare>, topic: string, actual?: string) {
  const expected = row.gaps.get(topic)
  if (!expected) return
  row.gaps.delete(topic)
  if (!actual || actual === topic + '未披露') row.concerns.push(topic + '未披露')
  else if (actual !== expected) {
    if (!/^(质保\d+个月|交期\d+天)$/.test(actual)) throw Error('Invalid term')
    row.concerns.push('官方' + actual + '，与采购表不符')
  }
}

export default defineIntegration(async ({ sources, browser, model, issues, project }) => {
  const brief = await sources.read<Brief>('brief')
  check(brief)
  const page = browser('vendor')
  const cards = await read(page, brief.revision)
  const rows = brief.quotes.map(quote => compare(quote, cards))
  const remaining = new Map(documents)
  while (remaining.size) {
    const gaps = new Set(rows.flatMap(row => [...row.gaps.keys()]))
    if (!gaps.size) break
    const choice = (
      await model.generate(instruction, {
        待核实: [...gaps].map(topic => (topic === '质保' ? '免费保修时长' : '交货天数')),
        可选名称: [...remaining.keys(), '人工'],
      })
    ).trim()
    const path = remaining.get(choice)
    if (!path) break
    remaining.delete(choice)
    const details = await read(page, brief.revision, path)
    for (const row of rows) verify(row, choice, details.get(row.quote.vendor)?.[0])
  }
  const links = [
    ['采购表', '/brief'],
    ['公示', '/offers'],
  ]
  for (const [name, path] of documents) if (!remaining.has(name)) links.push([name, path])
  const citations = links.map(([name, path]) => `[${name}](${origin}${path}?v=${brief.revision})`)
  const { description, status } = summarize(brief, rows, citations)
  issues.upsert(brief.id, {
    title: '供应商尽调 · ' + brief.id,
    description,
    status: project.statuses.includes(status) ? status : project.statuses[0],
  })
})

function summarize(brief: Brief, rows: ReturnType<typeof compare>[], citations: string[]) {
  const { maxCny, minMonths, maxDays } = brief
  let best: Quote | undefined
  let unresolved = false
  const lines = rows.map(({ quote, gaps, concerns }) => {
    const { vendor, price, warranty, delivery } = quote
    for (const topic of gaps.keys()) concerns.push(topic + '待补证')
    if (concerns.length) unresolved = true
    const fits = price <= maxCny && warranty >= minMonths && delivery <= maxDays
    if (!concerns.length && fits && (!best || price < best.price)) best = quote
    const result = concerns.join('，') || (fits ? '已核实，符合条件' : '已核实，不符合条件')
    return `${vendor} 报价 ${price} 元，质保 ${warranty} 个月，交期 ${delivery} 天。${result}`
  })
  const decision = unresolved
    ? '请人工核实，暂不推荐'
    : best
      ? '符合条件的最低报价来自' + best.vendor
      : '暂无符合条件的报价'
  return {
    status: unresolved ? 'in_review' : 'completed',
    description: [
      `预算 ${maxCny} 元，质保至少 ${minMonths} 个月，交期不超过 ${maxDays} 天`,
      ...lines,
      decision,
      citations.join(' · '),
    ].join('\n\n'),
  }
}
