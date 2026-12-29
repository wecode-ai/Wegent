// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createAction, createPiece, PieceAuth, Property } from '@activepieces/pieces-framework'
import { decodePage, outputKeys, parseQuery, statuses } from './schema.mjs'

const auth = PieceAuth.SecretText({
  displayName: '云端浏览器个人只读连接密钥',
  description: '请填写专属云端浏览器签发的只读连接密钥。请勿填写站点密码或 Cookie。',
  required: true,
})

const description =
  '只读查看当前账号的 审批列表。默认查询待审批，按页返回记录编号、类型、状态、申请人和更新时间。'
const statusOptions = Object.entries(statuses)
  .map(pair => pair.join('='))
  .join('，')
const list = createAction({
  name: 'list_approvals',
  displayName: '查看审批列表',
  description,
  auth,
  requireAuth: true,
  audience: 'both',
  aiMetadata: { description, idempotent: true },
  props: {
    status: Property.ShortText({
      displayName: '状态，默认 pending。' + statusOptions,
      required: false,
    }),
    page: Property.Number({ displayName: '页码，默认第 1 页', required: false }),
  },
  outputSchema: { fields: outputKeys.map(key => ({ key })) },
  async run({ auth, propsValue }) {
    const query = parseQuery(propsValue)
    const token = auth?.secret_text
    if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token))
      throw new Error('Missing personal read grant')
    const url = new URL('/v1/me/approvals', __APPROVALS_ORIGIN__)
    url.search = new URLSearchParams(query).toString()
    const response = await fetch(url, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(17_000),
    })
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    if (response.status !== 200 || type !== 'application/json')
      throw new Error('Approval list unavailable')
    return decodePage(await response.json(), query)
  },
})

// Framework 0.32.0 does not copy classification from createAction parameters.
list.classification = 'READ'

export const approvals = createPiece({
  displayName: '浏览器审批示例',
  description,
  logoUrl: '',
  auth,
  actions: [list],
  triggers: [],
})
