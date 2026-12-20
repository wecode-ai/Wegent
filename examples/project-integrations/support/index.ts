import { defineIntegration } from '@wegent/smart-app-sdk/integration'

export default defineIntegration(async ({ sources, issues }) => {
  const rows = await sources.read<Record<string, string>[]>('incidents')
  for (const row of rows) {
    const key = row['工单号']
    const resolved = row['处理进度'] === '已解决'
    const impact = Number(row['影响人数'])
    if (!Number.isSafeInteger(impact)) throw new Error('Missing impact')
    issues.upsert(key, {
      title: key + ' · ' + row['故障描述'],
      description: [
        row['处理进度'],
        '影响 ' + impact + ' 人',
        resolved
          ? '复核修复结果'
          : impact >= 10
            ? '优先恢复服务，安排值班同事跟进'
            : '请核实用户环境',
      ].join('\n\n'),
      status: resolved ? 'completed' : impact >= 10 ? 'in_progress' : 'pending',
    })
  }
})
