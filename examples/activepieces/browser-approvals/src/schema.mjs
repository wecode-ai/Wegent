// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

export const statuses = {
  all: '全部',
  pending: '待审批',
  rejected: '已驳回',
  queued: '排队中',
  succeeded: '处理成功',
  failed: '处理失败',
  withdrawn: '已撤回',
}
const rowStatuses = new Set(Object.values(statuses))
rowStatuses.delete(statuses.all)
export const outputKeys = ['state', 'message', 'filter', 'page', 'total', 'hasMore', 'items']

export function parseQuery({ status = 'pending', page = 1 }) {
  if (typeof status !== 'string' || !Object.hasOwn(statuses, status))
    throw new Error('Invalid approval status')
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('Invalid page number')
  return { status, page }
}

function check(valid) {
  if (!valid) throw new Error('Inconsistent approval page')
}

function text(value) {
  check(typeof value === 'string' && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value))
  check(value.trim().length > 0)
  return value.trim()
}

export function decodePage(data, query) {
  if (data?.state === 'login_required' && Object.keys(data).length === 1) {
    return {
      state: 'login_required',
      message: '请本人在专属浏览器重新登录站点，确认后再次查询。',
    }
  }
  check(data?.state === 'ready' && data.filter === statuses[query.status])
  const { filter, total, page, pageSize, rows } = data
  check(Number.isSafeInteger(total) && total >= 0 && Number.isSafeInteger(pageSize) && pageSize > 0)
  // Chat and change detection must accept the same complete pages.
  check(pageSize <= 128)
  check(page === query.page && page <= Math.max(1, Math.ceil(total / pageSize)))
  const offset = (page - 1) * pageSize
  check(Array.isArray(rows) && rows.length === Math.min(pageSize, total - offset))
  const seen = new Set()
  const items = rows.map(row => {
    check(Array.isArray(row) && row.length === 5)
    const [id, type, status, applicant, updatedAt] = row.map(text)
    check(/^\d+$/.test(id) && !seen.has(id) && rowStatuses.has(status))
    check(query.status === 'all' || status === filter)
    check(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(updatedAt))
    seen.add(id)
    return { id, type, status, applicant, updatedAt }
  })
  return { state: 'ready', filter, page, total, hasMore: offset + items.length < total, items }
}
