import type { IssueResourceInvitation } from './personalIssuesApi'

export interface IssueParticipant {
  key: string
  name: string
  needsIdentifier?: boolean
  kind: 'human' | 'agent' | 'group'
  id: number
}
export const participantKey = (person: { kind: string; id: number }) =>
  `${person.kind}:${person.id}`

type NamedParticipant = Pick<IssueParticipant, 'kind'> & {
  id: string | number
  key?: string
  name?: string
}

export function participantNameIndex(people: Iterable<NamedParticipant>) {
  const names = new Map<string, string | number>()
  const duplicates = new Set<string>()
  for (const person of people) {
    const name = `${person.kind}:${person.name ?? ''}`
    const id = person.key ?? person.id
    const previous = names.get(name)
    if (previous !== undefined && previous !== id) duplicates.add(name)
    names.set(name, id)
  }
  const duplicate = (person: NamedParticipant) => duplicates.has(`${person.kind}:${person.name ?? ''}`)
  return {
    duplicate,
    label(person: NamedParticipant, kinds: Record<'agent' | 'human', string>) {
      const { name, kind } = person
      if (!name || kind === 'group') return name ?? ''
      const other = kind === 'agent' ? 'human' : 'agent'
      const label = names.has(`${other}:${name}`) ? `${name} · ${kinds[kind]}` : name
      return duplicate(person) ? `${label} · #${person.id}` : label
    },
  }
}

export const participantNeedsIdentifier = (
  person: IssueParticipant,
  people: IssueParticipant[],
  selfId?: number
) =>
  !(person.kind === 'human' && person.id === selfId) &&
  (person.needsIdentifier ||
    people.some(
      other => other.key !== person.key && other.kind === person.kind && other.name === person.name
    ))

export const participantLabel = (
  person: IssueParticipant,
  people: IssueParticipant[],
  self?: { id: number; name: string }
) =>
  self && person.kind === 'human' && person.id === self.id
    ? self.name
    : participantNeedsIdentifier(person, people, self?.id)
      ? `${person.name} · #${person.id}`
      : person.name

export const resourceInvitations = (people: IssueParticipant[]): IssueResourceInvitation[] =>
  people
    .filter(
      (person): person is IssueParticipant & { kind: 'agent' | 'group' } => person.kind !== 'human'
    )
    .map(({ kind, id }) => ({ kind, id }))
