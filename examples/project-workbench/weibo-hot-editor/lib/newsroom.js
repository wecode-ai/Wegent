import { fingerprint } from './weiboSignals.js'
import { editionStore, readBoard, readEdition, signalStore } from './weiboEdition.js'
import {
  assignmentKey,
  combinePitch,
  membersById,
  pitch,
  readTicket,
  teamPageSize,
  teamStore,
  visibleIn,
} from './weiboTeam.js'

function page(data, store, limit, cursor) {
  return data.list({ ...store, cursor, limit })
}

const recentNumber = 8
function toIssue(row) {
  const value = readEdition(row.value, true)
  return { ...row, value, keys: value.stories.map(story => assignmentKey(value, story)) }
}

function toBoard(row) {
  const { end, start, stories } = readBoard(row.value)
  const edition = { version: 1, end, start, origin: 'live', signature: fingerprint([start, end]) }
  return {
    revision: row.revision,
    end,
    rows: stories.map(story => ({
      key: assignmentKey(edition, story),
      story,
      issue: { key: 'rank-' + end, value: { ...edition, stories: [story] } },
    })),
  }
}

function readOnce(row, previous, decode) {
  const saved = previous.get(row.key)
  return saved && row.revision === saved.revision ? saved : decode(row)
}

export function newsroom(app) {
  let issues = []
  let board
  let progress
  let decisions = new Map()
  let suggestions = new Map()
  let tickets = new Map()
  let members = new Map()
  let writable = []
  let loadingMembers
  let extra
  const feeds = { cursors: [''], next: null }
  const team = { cursors: [''], next: null }
  const state = {
    view: 'feed',
    period: '',
    section: 'rank',
    memberError: false,
    get ranking() {
      return state.view === 'feed' && state.section === 'rank' && !!board
    },
    get board() {
      return board
    },
    get progress() {
      return progress?.value
    },
    get recommended() {
      return suggestions.size
    },
    get me() {
      return app.context.user.id
    },
    get issues() {
      return issues
    },
    get members() {
      return members
    },
    get writable() {
      return writable
    },
    loadMembers,
    get pagination() {
      return state.view === 'feed' ? feeds : team
    },
    get hasMoreTeam() {
      return !!team.next || team.cursors.length > 1
    },
    name: id => members.get(id)?.name || (id === app.context.user.id ? '我' : '成员 ' + id),
    list,
    refresh,
    hydrate,
    lookup,
    remember,
    count: view => teamRows().filter(t => visibleIn(t.value, view, app.context)).length,
    selectPage: direction => {
      const p = state.pagination
      if (direction > 0) p.cursors.push(p.next)
      else if (direction < 0) p.cursors.pop()
      else p.cursors = ['']
      state.period = ''
    },
    reset: () => {
      state.view = 'feed'
      state.period = ''
      team.cursors = ['']
      feeds.cursors = ['']
    },
    clear: () => {
      issues = []
      board = progress = undefined
      tickets.clear()
      decisions.clear()
      suggestions.clear()
      members.clear()
      writable = []
      extra = undefined
    },
  }
  return state

  async function roster() {
    if (!app.context.capabilities.includes('members.read')) return new Map()
    try {
      const result = await app.project.members()
      state.memberError = false
      return membersById(result)
    } catch {
      state.memberError = true
      return new Map()
    }
  }

  function loadMembers() {
    if (loadingMembers) return loadingMembers
    loadingMembers = roster()
      .then(people => {
        members = people
        writable = Array.from(people.values()).filter(p => p.writable)
      })
      .finally(() => {
        loadingMembers = undefined
      })
    return loadingMembers
  }

  // Hold the new page until the active editor confirms it is still safe to apply.
  async function refresh(canApply, collection) {
    const matches = scope => !collection || collection === scope.collection
    const watched = matches(teamStore) && extra ? extra.key : undefined
    const [editions, tasks, signals, detail] = await Promise.all([
      matches(editionStore)
        ? page(app.data, editionStore, recentNumber, feeds.cursors.at(-1))
        : null,
      matches(teamStore) ? page(app.data, teamStore, teamPageSize, team.cursors.at(-1)) : null,
      matches(signalStore) ? page(app.data, signalStore, 3, '') : null,
      watched ? lookup(watched) : null,
    ])
    if (!canApply()) return false
    const previous = new Map(issues.map(row => [row.key, row]))
    const nextIssues = editions
      ? editions.items.map(row => readOnce(row, previous, toIssue))
      : issues
    const nextTickets = tasks
      ? new Map(tasks.items.map(row => [row.key, readOnce(row, tickets, readTicket)]))
      : tickets
    const reading = signals?.items.find(row => row.key === 'board')
    const latest = signals ? signals.items.find(row => row.key === 'live') : progress
    const nextBoard =
      !signals || reading?.revision === board?.revision ? board : reading && toBoard(reading)
    const issueChange =
      nextIssues.length !== issues.length || nextIssues.some((row, i) => row !== issues[i])
    const changed =
      issueChange ||
      nextBoard !== board ||
      tickets.size !== nextTickets.size ||
      Array.from(nextTickets.values()).some(row => row !== tickets.get(row.key)) ||
      (!!watched && (detail?.revision ?? 0) !== extra.revision) ||
      (!!tasks && team.next !== tasks.nextCursor) ||
      (!!editions && feeds.next !== editions.nextCursor)
    issues = nextIssues
    board = nextBoard
    if (latest?.revision !== progress?.revision) progress = latest
    if (issueChange) indexIssues()
    tickets = nextTickets
    if (editions) feeds.next = editions.nextCursor
    if (tasks) {
      team.next = tasks.nextCursor
      extra = watched && !known(watched) ? (detail ?? { key: watched, revision: 0 }) : undefined
    }
    return changed
  }

  function indexIssues() {
    suggestions = new Map()
    decisions = new Map()
    const live = issues.some(issue => issue.value.origin === 'live')
    for (const issue of issues) {
      issue.value.stories.forEach((story, index) => {
        const key = issue.keys[index]
        if ((!live || issue.value.origin === 'live') && !suggestions.has(key))
          suggestions.set(key, { key, issue, story, index })
        if (story.state !== 'pending' && !decisions.has(key))
          decisions.set(key, { key, revision: 0, value: pitch(issue.value, story) })
      })
    }
  }

  function teamRows() {
    const rows = Array.from(tickets.values())
    // A decision made in a previous version is still discoverable on the loaded page.
    for (const [key, row] of decisions) if (known(key) && !tickets.has(key)) rows.push(row)
    return rows
  }

  function record(key) {
    return (
      tickets.get(key) ??
      (extra?.key === key ? extra : undefined) ??
      (known(key) ? decisions.get(key) : undefined)
    )
  }

  function remember(row) {
    if (tickets.has(row.key)) tickets.set(row.key, row)
    else if (known(row.key) && tickets.size < teamPageSize) tickets.set(row.key, row)
    else extra = row
  }

  function known(key) {
    return key > team.cursors.at(-1) && (!team.next || key <= team.next)
  }

  function candidate(key, issue, story, index) {
    const saved = record(key)
    const suggested = story.sourceOnly ? suggestions.get(key) : undefined
    const source = suggested
      ? pitch(suggested.issue.value, suggested.story)
      : pitch(issue.value, story)
    const item = combinePitch(saved?.value, source)
    return {
      key,
      issue,
      story,
      index,
      item,
      revision: saved?.revision ?? 0,
      unresolved: !saved && !known(key),
    }
  }

  function list() {
    if (state.view !== 'feed') {
      const modified = item => item.history.at(-1)?.time ?? item.edition.stories[0].decidedAt
      return teamRows()
        .filter(row => visibleIn(row.value, state.view, app.context))
        .sort((a, b) => modified(b.value).localeCompare(modified(a.value)))
        .map(row => ({
          key: row.key,
          item: row.value,
          story: row.value.edition.stories[0],
          revision: row.revision,
        }))
    }
    if (state.ranking)
      return board.rows.map(({ key, issue, story }) => candidate(key, issue, story, 0))
    if (!state.period)
      return Array.from(suggestions.values(), row =>
        candidate(row.key, row.issue, row.story, row.index)
      )
    const issue = issues.find(row => row.key === state.period)
    return issue
      ? issue.value.stories.map((story, i) => candidate(issue.keys[i], issue, story, i))
      : []
  }

  async function lookup(key) {
    const raw = await app.data.get({ ...teamStore, key })
    return raw ? readTicket(raw) : null
  }

  // A feed item outside the loaded team page needs one lookup only when opened.
  async function hydrate(entry, canApply = () => true) {
    if (!entry?.unresolved) {
      if (canApply() && extra?.key !== entry?.key) extra = undefined
      return entry
    }
    const row = await lookup(entry.key)
    if (!canApply()) return
    // Watch an absent out-of-page record too. Someone else may create it without
    // changing any item or cursor in the current page.
    extra = row ?? { key: entry.key, revision: 0 }
    if (!row) return { ...entry, unresolved: false }
    return candidate(entry.key, entry.issue, entry.story, entry.index)
  }
}
