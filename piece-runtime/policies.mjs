// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

// These are reviewed *capabilities*. An installed package or upstream annotation
// alone never grants an action. Every remote action makes one bounded request.
const positiveId = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }
const number = { type: 'number' }
const text = (pattern, maxLength) => ({ type: 'string', minLength: 1, maxLength, pattern })
const repository = {
  owner: text('^[a-zA-Z0-9][a-zA-Z0-9-]*$', 100),
  repo: text('^[.]*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$', 255),
}
const projectId = text('^[a-zA-Z0-9_.-]+(?:/[a-zA-Z0-9_.-]+)*$', 1024)
const arithmetic = { inputs: { first_number: number, second_number: number } }
const githubDetails = ['id', 'number', 'title', 'body', 'state', 'html_url', 'updated_at']
const gitlabDetails = ['id', 'iid', 'title', 'description', 'state', 'web_url', 'updated_at']

const accessToken = {
  fields: ['token'],
  oauth: true,
  connection: ({ token }) => ({ type: 'OAUTH2', access_token: token, data: {} }),
}

// Resolve an exact, reviewed piece without enumerating or constructing the
// actions of every other package in the single-call worker.
export const policies = {
  github: () => ({
    host: 'api.github.com',
    auth: {
      ...accessToken,
      connection: ({ token }) => ({ type: 'SECRET_TEXT', secret_text: token }),
    },
    actions: {
      get_issue_ai: {
        inputs: { ...repository, issue_number: positiveId },
        outputs: githubDetails,
      },
      get_pull_request: {
        inputs: { ...repository, pull_number: positiveId },
        outputs: [...githubDetails, 'draft', 'merged', 'mergeable'],
      },
      get_repository: {
        inputs: repository,
        outputs: ['id', 'full_name', 'description', 'html_url', 'private', 'default_branch'],
      },
    },
  }),
  gitlab: () => ({
    host: 'gitlab.com',
    auth: accessToken,
    actions: {
      get_current_user: {
        inputs: {},
        outputs: ['id', 'username', 'name', 'state', 'web_url'],
      },
      get_merge_request: {
        inputs: { projectId, mergeRequestIid: positiveId },
        outputs: [...gitlabDetails, 'source_branch', 'target_branch', 'draft'],
      },
      get_issue: {
        inputs: { projectId, issueIid: positiveId },
        outputs: gitlabDetails,
      },
    },
  }),
  slack: () => ({
    host: 'slack.com',
    method: 'POST',
    classifyError(error) {
      // Slack can report provider errors in a successful HTTP response.
      if (error?.code !== 'slack_webapi_platform_error') return
      const code = error.data?.error
      if (['invalid_auth', 'token_revoked', 'token_expired', 'not_authed'].includes(code))
        return 'unauthorized'
      if (['missing_scope', 'no_permission', 'not_in_channel'].includes(code)) return 'forbidden'
    },
    auth: {
      ...accessToken,
      connection: ({ token }) => ({ type: 'CUSTOM_AUTH', props: { botToken: token } }),
    },
    actions: {
      slack_get_channel_info: {
        inputs: { channel: text('^[A-Z0-9]+$', 64), includeNumMembers: { type: 'boolean' } },
        outputs: ['channel'],
      },
    },
  }),
  notion: () => ({
    host: 'api.notion.com',
    auth: {
      ...accessToken,
      connection: ({ token }) => ({ type: 'CUSTOM_AUTH', props: { accessToken: token } }),
    },
    actions: {
      notion_get_page: {
        inputs: { page_id: text('^[a-fA-F0-9-]+$', 36) },
        outputs: [
          'object',
          'id',
          'created_time',
          'last_edited_time',
          'archived',
          'properties',
          'url',
        ],
      },
    },
  }),
  'jira-cloud': () => ({
    host: ({ instanceUrl }) => new URL(instanceUrl).hostname,
    auth: {
      fields: ['instanceUrl', 'email', 'apiToken'],
      oauth: false,
      connection: ({ instanceUrl, email, apiToken }) => {
        if (
          !/^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net\/?$/i.test(instanceUrl) ||
          !/^[^\s:@]+@[^\s@]+$/.test(email)
        )
          return undefined
        return {
          type: 'CUSTOM_AUTH',
          props: { instanceUrl: new URL(instanceUrl).origin, email, apiToken },
        }
      },
    },
    actions: {
      fetch_issue: {
        inputs: { issueIdOrKey: text('^(?:[0-9]+|[A-Za-z][A-Za-z0-9_]*-[0-9]+)$', 255) },
        outputs: ['id', 'key', 'fields'],
      },
    },
  }),
  'google-sheets': () => ({
    host: 'sheets.googleapis.com',
    auth: accessToken,
    actions: {
      sheets_get_spreadsheet: {
        // Omit include_grid_data to prevent a whole-workbook read.
        inputs: { spreadsheet_id: text('^[a-zA-Z0-9_-]+$', 256) },
        outputs: [
          'spreadsheet_id',
          'title',
          'locale',
          'time_zone',
          'url',
          'worksheets',
          'worksheet_count',
        ],
      },
    },
  }),
  'math-helper': () => ({
    actions: {
      addition_math: arithmetic,
      subtraction_math: arithmetic,
      multiplication_math: arithmetic,
    },
  }),
}
