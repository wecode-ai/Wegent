// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { WEWORK_EMBEDDED_PARAM } from '@wegent/collaboration/workbench-layout'

const initPresentationScript = `(() => {
  const requested = new URLSearchParams(window.location.search).get(${JSON.stringify(WEWORK_EMBEDDED_PARAM)}) === '1';
  let embedded = requested;
  try {
    if (requested) window.sessionStorage.setItem('wegent.wework-embedded', 'true');
    embedded = requested || window.sessionStorage.getItem('wegent.wework-embedded') === 'true';
  } catch {}
  if (embedded) document.documentElement.dataset.weworkEmbedded = 'true';
})();`

export function WeworkPresentationScript() {
  return (
    <script dangerouslySetInnerHTML={{ __html: initPresentationScript }} suppressHydrationWarning />
  )
}
