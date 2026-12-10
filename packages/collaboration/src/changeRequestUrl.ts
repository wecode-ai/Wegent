// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

const GITHUB_PR_PATH = /^(\/[^/]+\/[^/]+)\/pull\/([1-9]\d*)(?:\/.*)?$/
const GITLAB_MR_PATH = /^(\/.+?)\/-\/merge_requests\/([1-9]\d*)(?:\/.*)?$/

export interface ParsedChangeRequestUrl {
  provider: 'github' | 'gitlab'
  kind: 'PR' | 'MR'
  number: string
  origin: string
  host: string
  repoPath: string
  repoWithOwner: string
  shortRepo: string
  remoteUrl: string
  changeRequestUrl: string
  key: string
}

/** Shared URL validation for GitHub PR and GitLab MR links across list summaries and detail badges. */
export function parseChangeRequestUrl(rawUrl: string): ParsedChangeRequestUrl | null {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
    return null
  }
  const githubMatch = url.pathname.match(GITHUB_PR_PATH)
  const gitlabMatch = githubMatch ? null : url.pathname.match(GITLAB_MR_PATH)
  const match = githubMatch ?? gitlabMatch
  if (!match) return null
  const repoPath = match[1]
  const number = match[2]
  if (!Number.isSafeInteger(Number(number))) return null
  const repoSegments = repoPath.split('/').filter(Boolean)
  if (!repoSegments.length) return null
  const provider: 'github' | 'gitlab' = githubMatch ? 'github' : 'gitlab'
  const kind: 'PR' | 'MR' = githubMatch ? 'PR' : 'MR'
  const host = url.host.toLowerCase()
  const repoWithOwner = repoSegments.join('/')
  const shortRepo = repoSegments[repoSegments.length - 1]
  const remoteUrl = `${url.origin}${repoPath}`
  const changeRequestUrl = `${remoteUrl}${provider === 'gitlab' ? '/-/merge_requests/' : '/pull/'}${number}`
  return {
    provider,
    kind,
    number,
    origin: url.origin,
    host,
    repoPath,
    repoWithOwner,
    shortRepo,
    remoteUrl,
    changeRequestUrl,
    key: `${host}/${repoWithOwner.toLowerCase()}:${kind}:${number}`,
  }
}
