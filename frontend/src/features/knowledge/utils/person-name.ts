/** Format names for display without changing the account or authorization identity. */
export function formatKnowledgePersonName({
  displayName,
  accountName,
}: {
  displayName?: string | null
  accountName?: string | null
}): string {
  const name = displayName?.trim() || accountName?.trim() || ''
  return name
}
