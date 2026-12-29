// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import IdeAuthorization from './IdeAuthorization'

export const dynamic = 'force-dynamic'

export default function IdeAuthorizePage() {
  const proxyOrigin = process.env.RUNTIME_DEVICE_IDE_PROXY_ORIGIN ?? ''
  return <IdeAuthorization proxyOrigin={proxyOrigin} />
}
