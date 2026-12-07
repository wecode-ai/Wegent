export function isAITableMemberField(type: string) {
  return type === 'user' || type === 'member' || type === 'person'
}

export type AITableMemberIdentity = { userId: string; corpId: string } | { userRef: string }

interface MemberDraft {
  key: string
  label: string
  identity: AITableMemberIdentity | null
}

function nonemptyString(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

export function readAITableMembers(value: unknown): MemberDraft[] {
  const values = Array.isArray(value) ? value : value == null || value === '' ? [] : [value]
  return values.map((member, index) => {
    const info =
      typeof member === 'object' && member !== null ? (member as Record<string, unknown>) : {}
    const userId = nonemptyString(info.userId ?? info.user_id)
    const corpId = nonemptyString(info.corpId ?? info.corp_id)
    const userRef = nonemptyString(info.userRef ?? info.user_ref)
    return {
      key: 'existing-' + index,
      identity: userId && corpId ? { userId, corpId } : userRef ? { userRef } : null,
      label:
        nonemptyString(info.name ?? info.title ?? info.text) ||
        userId ||
        userRef ||
        nonemptyString(member),
    }
  })
}

export function aitableMemberLabels(value: unknown): string[] {
  return readAITableMembers(value).flatMap(({ label }) => (label ? [label] : []))
}
