import type { ScopedDraftStore } from '@/features/workbench/scopedDraftStore'
import type { CodeCommentContext } from '@/types/workspace-files'

interface Composer {
  receive: (comments: CodeCommentContext[]) => void
  read: () => CodeCommentContext[]
}

interface Scope {
  pending: CodeCommentContext[]
  composers: Set<Composer>
}

const scopesByOwner = new WeakMap<ScopedDraftStore, Map<string, Scope>>()

function getScope(owner: ScopedDraftStore, key: string): Scope {
  let scopes = scopesByOwner.get(owner)
  if (!scopes) scopesByOwner.set(owner, (scopes = new Map()))
  let scope = scopes.get(key)
  if (!scope) scopes.set(key, (scope = { pending: [], composers: new Set() }))
  return scope
}

/** Adds comments that are not listed yet. A message and its queued follow-up can carry the same one. */
export function mergeCodeComments(current: CodeCommentContext[], comments: CodeCommentContext[]) {
  const merged = new Map(current.map(comment => [comment.id, comment]))
  for (const comment of comments) if (!merged.has(comment.id)) merged.set(comment.id, comment)
  return [...merged.values()]
}

/** Hands comments to the composer of a scope, or keeps them until its pane mounts again. */
export function returnCodeComments(
  owner: ScopedDraftStore,
  key: string,
  comments: CodeCommentContext[]
) {
  if (!comments.length) return
  const scope = getScope(owner, key)
  if (scope.composers.size) scope.composers.forEach(composer => composer.receive(comments))
  else scope.pending = mergeCodeComments(scope.pending, comments)
}

/** Reads the unsent comments of a scope whose pane is about to be removed. */
export function readUnsentCodeComments(owner: ScopedDraftStore, key: string) {
  const composers = scopesByOwner.get(owner)?.get(key)?.composers ?? []
  return [...composers].flatMap(composer => composer.read())
}

export function connectCodeComments(owner: ScopedDraftStore, key: string, composer: Composer) {
  const scope = getScope(owner, key)
  scope.composers.add(composer)
  if (scope.pending.length) composer.receive(scope.pending.splice(0))
  return () => {
    scope.composers.delete(composer)
    if (!scope.composers.size && !scope.pending.length) scopesByOwner.get(owner)?.delete(key)
  }
}
