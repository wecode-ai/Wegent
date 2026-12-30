import { ApiError } from '@/api/http'
import type { SharedWorkspaceApi } from '@wegent/collaboration'
import { describe, expect, it, vi } from 'vitest'
import { resolveIssueReference } from './resolveIssueReference'

function source(location: 'local' | 'cloud') {
  const item = { id: 'WEG-999', cloud_project_id: 'unopened-project' }
  const project = { id: 'unopened-project', project_key: 'WEG' }
  const getIssue = vi.fn().mockResolvedValue(item)
  const getProject = vi.fn().mockResolvedValue(project)
  const api = {
    issues: { get: getIssue },
    projects: { get: getProject },
  } as unknown as SharedWorkspaceApi
  return { location, api, getIssue, getProject }
}

describe('resolveIssueReference', () => {
  it.each(['local', 'cloud'] as const)(
    'reads an unloaded Issue and project from %s',
    async location => {
      const provider = source(location)
      const { matches } = await resolveIssueReference('WEG-999', [provider])
      expect(provider.getIssue).toHaveBeenCalledWith('WEG-999')
      expect(provider.getProject).toHaveBeenCalledWith('unopened-project')
      expect(matches).toMatchObject([
        {
          item: { id: 'WEG-999' },
          project: { location, project_store: location === 'local' ? 'local' : 'backend' },
        },
      ])
    }
  )

  it('resolves an invited issue without loading project data', async () => {
    const cloud = source('cloud')
    const item = {
      id: 'ABC-1',
      cloud_project_id: 'private',
      invited_only: true,
      can_view_detail: true,
    }
    cloud.getIssue.mockResolvedValue(item)
    const result = await resolveIssueReference(item.id, [cloud])
    expect(result.matches).toEqual([{ item, project: null }])
    expect(cloud.getProject).not.toHaveBeenCalled()
  })

  it('retains both source identities when references collide', async () => {
    const { matches } = await resolveIssueReference('WEG-999', [source('local'), source('cloud')])
    expect(matches.map(match => match.project?.location)).toEqual(['local', 'cloud'])
  })

  it('does not query the project or fabricate details after denied access', async () => {
    const provider = source('cloud')
    const cause = new ApiError('Access denied', 403)
    provider.getIssue.mockRejectedValue(cause)
    expect((await resolveIssueReference('WEG-999', [provider])).failures).toEqual([
      { location: 'cloud', cause },
    ])
    expect(provider.getProject).not.toHaveBeenCalled()
  })

  it('can return a local Issue when it is absent from the cloud', async () => {
    const cloud = source('cloud')
    cloud.getIssue.mockRejectedValue(new ApiError('Not found', 404))
    const { matches } = await resolveIssueReference('WEG-999', [source('local'), cloud])
    expect(matches).toHaveLength(1)
    expect(matches[0].project?.location).toBe('local')
  })
})

it('preserves a failed source alongside successful matches', async () => {
  const cloud = source('cloud')
  const cause = new TypeError('Network failed')
  cloud.getIssue.mockRejectedValue(cause)
  const result = await resolveIssueReference('WEG-999', [source('local'), cloud])
  expect(result.matches).toHaveLength(1)
  expect(result.failures).toEqual([{ location: 'cloud', cause }])
})

it('retains a project lookup failure even when the Issue exists', async () => {
  const cloud = source('cloud')
  const cause = new ApiError('Project not found', 404)
  cloud.getProject.mockRejectedValue(cause)
  expect((await resolveIssueReference('WEG-999', [cloud])).failures).toEqual([
    { location: 'cloud', cause },
  ])
})
