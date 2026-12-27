// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  decodePage,
  parseQuery,
  statuses,
} from '../../examples/activepieces/browser-approvals/src/schema.mjs'
import { OwnerMismatch } from '../service.mjs'

const columns = ['编号', '分类', '状态', '申请人', '更新时间']

function check(condition) {
  if (!condition) throw new Error('Unconfirmed approvals page')
}

function parse(params) {
  check(params.size === 2 && params.has('status') && /^[1-9]\d*$/.test(params.get('page')))
  return parseQuery({ status: params.get('status'), page: Number(params.get('page')) })
}

export function readPage(view, owner, query) {
  if (!view.selected || view.title !== '审批示例' || view.loading) return
  if (view.owner !== owner) throw new OwnerMismatch()
  const selected = view.filter
  const expected = statuses[query.status]
  if (selected !== expected) return
  check(
    columns.length === view.headers.length && columns.every((name, i) => view.headers[i] === name)
  )
  const { rows, current: page } = view
  const counter = /^共 *(\d{1,15}) *条$/u.exec(view.counter)
  const size = /^(\d{1,4}) *条\/页$/u.exec(view.size)
  if (!counter || !size || page !== query.page) return
  const total = Number(counter[1])
  const pageSize = Number(size[1])
  if (!total && !view.completedEmpty) return
  if (rows.length !== Math.min(pageSize, total - (page - 1) * pageSize)) return
  if (query.status !== 'all' && rows.some(row => row[2] !== expected)) return
  const result = { state: 'ready', filter: expected, total, page, pageSize, rows }
  decodePage(result, query)
  return result
}

// Isolated-world functions. An unrelated XHR finishing or a change in the
// filter label cannot certify that the list has been refreshed.
function beforeSubmit() {
  const body = document.querySelector('#sample-approvals tbody')
  const state = { body, changed: false }
  if (body) {
    const observer = new MutationObserver(() => {
      state.changed = true
      observer.disconnect()
    })
    observer.observe(body, { childList: true, subtree: true, characterData: true })
  }
  globalThis.approvalRefresh = state
  return { ok: true }
}

function updated() {
  const body = document.querySelector('#sample-approvals tbody')
  const previous = globalThis.approvalRefresh
  if (previous && !previous.changed && previous.body === body) return false
  if (document.querySelector('#sample-approvals[aria-busy=true]')) return false
  if (document.querySelector('#sample-loading')?.offsetHeight)
    return false
  return Boolean(body?.rows.length || document.querySelector('#sample-empty')?.offsetHeight)
}

function view(report) {
  const visible = selector =>
    Array.from(document.querySelectorAll(selector)).filter(
      element => element.offsetHeight && getComputedStyle(element).visibility === 'visible'
    )
  const one = selector => {
    const matches = visible(selector)
    return matches.length === 1 ? matches[0] : null
  }
  const table = one('#sample-approvals thead tr')
  const pager = one('#sample-pages')
  if (!table || !pager) return { loading: true }
  // Reject oversized tables before requesting layout or copying any cells.
  const raw = document.querySelectorAll('#sample-approvals tbody tr')
  if (raw.length > 128) return { denied: true }
  const rows = []
  for (const row of raw) {
    if (row.cells.length !== 5) return { denied: true }
    const values = []
    for (const cell of row.cells) {
      if (
        !cell.offsetHeight ||
        cell.colSpan !== 1 ||
        cell.rowSpan !== 1 ||
        cell.querySelector('input,textarea,select') ||
        getComputedStyle(cell).visibility !== 'visible'
      )
        return { denied: true }
      const value = cell.innerText.trim()
      if (value.length > 256) return { denied: true }
      values.push(value)
    }
    rows.push(values)
  }
  const current = one('#sample-pages [aria-current=page]')
  return {
    title: report.page.title,
    selected: report.nodes.some(
      n => n.role === 'tab' && n.name === '审批箱' && n.states?.includes('selected')
    ),
    owner: one('#sample-user')?.innerText.trim(),
    filter: one('#sample-status')?.innerText.trim(),
    headers: Array.from(table.cells, cell => cell.innerText.trim()),
    rows,
    current: Number(current?.innerText),
    counter: one('#sample-total')?.innerText.trim(),
    size: one('#sample-size')?.innerText.trim(),
    completedEmpty: one('#sample-empty')?.innerText.trim() === '暂无数据',
  }
}

const statusMenu = [{ selector: '#sample-status', visible: true }]

async function query(browser, operation, owner) {
  await browser.open()
  const first = { status: 'all', page: 1 }
  let firstPage = await browser.until(view => readPage(view, owner, first))
  if (operation.status !== 'all') {
    if (firstPage.total === 0) {
      check(operation.page === 1)
      return { ...firstPage, filter: statuses[operation.status] }
    }
    await browser.clickSequence([
      statusMenu,
      [{ role: 'option', name: statuses[operation.status], exact: true, visible: true }],
      [{ role: 'button', name: '筛选', exact: true, visible: true }],
    ])
    firstPage = await browser.until(view => readPage(view, owner, { ...operation, page: 1 }))
  }
  if (operation.page === 1) return firstPage
  check(operation.page <= Math.ceil(firstPage.total / firstPage.pageSize))
  await browser.clickSequence([
    [
      {
        selector: '#sample-pages button',
        name: String(operation.page),
        exact: true,
        visible: true,
      },
    ],
  ])
  const result = await browser.until(view => readPage(view, owner, operation))
  check(result.total === firstPage.total && result.rows[0][0] !== firstPage.rows[0][0])
  return result
}

export const approvals = {
  name: '审批箱',
  verification: { status: 'all', page: 1 },
  path: '/v1/me/approvals',
  route: '/demo/approvals',
  parse,
  query,
  view,
  updated,
  beforeSubmit,
}

export default approvals
