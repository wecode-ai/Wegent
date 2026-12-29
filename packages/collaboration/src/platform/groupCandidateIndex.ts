// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { GroupCandidate } from './GroupParticipantsEditor'
import { agentTeamMessages } from './agentTeamMessages'
import { participantNameIndex } from './issueParticipants'

type Entry = { candidate: GroupCandidate; label: string; order: number }
type Index = ReadonlyMap<string, Entry>

// The editor and its configuration share one index per directory snapshot.
// Keep labels separate from the candidates passed to save and mention handlers.
const indexes = {
  'zh-CN': new WeakMap<GroupCandidate[], Index>(),
  en: new WeakMap<GroupCandidate[], Index>(),
}

export function groupCandidateIndex(
  candidates: GroupCandidate[],
  locale: keyof typeof indexes
): Index {
  const cached = indexes[locale].get(candidates)
  if (cached) return cached
  const names = participantNameIndex(candidates)
  const index = new Map<string, Entry>()
  for (const [order, candidate] of candidates.entries()) {
    const label = names.label(candidate, agentTeamMessages[locale])
    index.set(candidate.value, { candidate, label, order })
  }
  indexes[locale].set(candidates, index)
  return index
}
