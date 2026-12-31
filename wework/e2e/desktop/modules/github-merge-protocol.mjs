// Only the external API is simulated. The installed gh and the production Git
// collector must discover the PR and derive its failure identity themselves.
import { createGithubAuthProtocol } from './github-auth-protocol.mjs'

const repository = 'org/repo'
const number = 17
const id = 42
const instance = 'https://github.com'
const url = `${instance}/${repository}/pull/${number}`
const base = `/repos/${repository}`
const pull = `${base}/pulls/${number}`
const pageInfo = { hasNextPage: false, endCursor: null }

export async function createMergeProtocol(options) {
  const comments = []
  const routes = new Map([
    [base, { id, full_name: repository }],
    [`${base}/issues/${number}/comments`, comments],
    [`${pull}/comments`, []],
    [`${pull}/reviews`, []],
  ])
  let status
  function pullRequest({ variables, query }) {
    if (
      `${variables?.owner}/${variables?.repository}` !== repository ||
      variables.number !== number ||
      variables.cursor != null ||
      typeof query !== 'string'
    )
      return
    if (query.includes('reviewThreads(first:'))
      return { number, url, reviewThreads: { nodes: [], pageInfo } }
    if (!query.includes('statusCheckRollup') || !status) return
    const rollup = status.statusCheckRollup
    return {
      ...status,
      statusCheckRollup: query.includes('contexts(first:') ? rollup : { state: rollup.state },
      ...(query.includes('reviewDecision')
        ? {
            reviewDecision: null,
            comments: { totalCount: comments.length },
            reviews: { totalCount: 0 },
            reviewThreads: { totalCount: 0 },
          }
        : {}),
    }
  }
  const protocol = await createGithubAuthProtocol(options, { id, routes, pullRequest })
  return {
    query: JSON.stringify({
      instance,
      repository,
      monitoredObjects: [{ entityKind: 'change_request', number }],
    }),
    prepareApp: context => protocol.prepareApp(context),
    cleanup: () => protocol.cleanup(),
    setStatus({ head, checkId, state, conflict = false }) {
      const updatedAt = new Date().toISOString()
      const conclusion = state === 'PENDING' ? null : state
      routes.set(pull, { number, state: 'open', head: { sha: head }, html_url: url })
      routes.set(`${base}/commits/${head}/check-runs`, {
        total_count: 1,
        check_runs: [
          {
            id: 1,
            node_id: checkId,
            head_sha: head,
            status: conclusion ? 'completed' : 'in_progress',
            conclusion: conclusion?.toLowerCase() ?? null,
          },
        ],
      })
      const committedDate =
        status?.headRefOid === head ? status.commits.nodes[0].commit.committedDate : updatedAt
      status = {
        number,
        url,
        title: 'Review changes',
        state: 'OPEN',
        isDraft: false,
        mergedAt: null,
        updatedAt,
        headRefName: 'fix/example',
        headRefOid: head,
        headRepository: { nameWithOwner: repository },
        mergeable: conflict ? 'CONFLICTING' : 'MERGEABLE',
        mergeStateStatus: conflict ? 'DIRTY' : state === 'SUCCESS' ? 'CLEAN' : 'BLOCKED',
        statusCheckRollup: {
          state,
          id: `rollup-${head}`,
          contexts: { totalCount: 1, pageInfo, nodes: [{ id: checkId, conclusion }] },
        },
        commits: { nodes: [{ commit: { committedDate } }] },
        mergeQueueEntry: null,
        timelineItems: { nodes: [] },
      }
    },
    addReview() {
      const commentId = comments.length + 1
      const now = new Date().toISOString()
      comments.push({
        id: commentId,
        user: { id: 703, login: 'reviewer' },
        html_url: `${url}#issuecomment-${commentId}`,
        body: 'Please check this change.',
        created_at: now,
        updated_at: now,
      })
    },
  }
}
