// @vitest-environment jsdom

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { CollaborationParticipantsTabs } from './ProjectCollaborationParticipants'
import { createProjectParticipantSections, projectAiSettingsGroup } from './projectSettingsSections'
import { ProjectSettingsShell } from './ProjectSettingsShell'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { ProjectAgentConfiguration } from '../project-agent-config/ProjectAgentConfiguration'
import { ProjectCollaborationGroups } from './ProjectCollaborationGroups'

describe('CollaborationParticipantsTabs', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  async function renderTabs() {
    await act(async () => {
      root.render(
        <CollaborationParticipantsTabs
          agentsContent={<div>Agents content</div>}
          agentsLabel="智能体"
          ariaLabel="协作成员"
          membersContent={<div>Members content</div>}
          membersLabel="项目成员"
          groupsContent={<div>Groups content</div>}
          groupsLabel="团队分工"
        />
      )
    })
  }

  function tab(id: 'agents' | 'members' | 'groups') {
    return container.querySelector<HTMLButtonElement>(
      `[data-testid="collaboration-participants-tab-${id}"]`
    )!
  }

  async function press(element: HTMLElement, key: string) {
    await act(async () => {
      element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key }))
    })
  }

  it('uses a single tab stop and moves selection with arrow keys', async () => {
    await renderTabs()

    expect(tab('agents').tabIndex).toBe(0)
    expect(tab('members').tabIndex).toBe(-1)
    expect(tab('groups').tabIndex).toBe(-1)

    tab('agents').focus()
    await press(tab('agents'), 'ArrowRight')

    expect(document.activeElement).toBe(tab('members'))
    expect(tab('members').getAttribute('aria-selected')).toBe('true')
    expect(tab('members').tabIndex).toBe(0)
    expect(tab('agents').tabIndex).toBe(-1)

    await press(tab('members'), 'ArrowLeft')
    expect(document.activeElement).toBe(tab('agents'))

    await press(tab('agents'), 'ArrowLeft')
    expect(document.activeElement).toBe(tab('groups'))
  })

  it('moves to the first and last tabs with Home and End', async () => {
    await renderTabs()

    tab('agents').focus()
    await press(tab('agents'), 'End')
    expect(document.activeElement).toBe(tab('groups'))
    expect(tab('groups').getAttribute('aria-selected')).toBe('true')

    await press(tab('groups'), 'Home')
    expect(document.activeElement).toBe(tab('agents'))
    expect(tab('agents').getAttribute('aria-selected')).toBe('true')
  })

  it('keeps the roster and team editor under members and resolves existing project links', async () => {
    const lead = { kind: 'agent', id: 'a', name: 'Agents content', responsibility: '开发' }
    const api = {
      agents: { list: async () => [lead] },
      members: { list: async () => [] },
      projects: {
        listCollaborationGroups: async () => [
          {
            id: 'project-team',
            name: 'Groups content',
            leader: lead,
            stages: [{ id: 'agent-role-1', name: '校对', description: '检查引用', assignee: null }],
            members: [lead, { kind: 'human', id: '4', name: 'Lin', responsibility: '交付前确认' }],
          },
        ],
      },
    } as unknown as SharedWorkspaceApi
    const sections = [
      {
        id: 'project',
        label: '基本信息',
        testId: 'project-overview',
        content: <div>Overview content</div>,
      },
      ...createProjectParticipantSections({
        agentsContent: (
          <ProjectAgentConfiguration
            api={api}
            project={{ id: 'project', project_store: 'local', access_role: 'Owner' }}
            translate={(_key, fallback) => fallback}
            onError={() => {}}
          />
        ),
        groupsContent: (
          <ProjectCollaborationGroups
            projectId="project"
            canManage
            api={api}
            members={[]}
            agents={[]}
            locale="zh-CN"
          />
        ),
        membersContent: <div>Members content</div>,
        testIdPrefix: 'project-settings',
        translate: (_key, fallback) => fallback ?? '',
      }),
      {
        id: 'environments',
        label: '执行环境',
        testId: 'project-environments',
        group: projectAiSettingsGroup((_key, fallback) => fallback ?? ''),
        content: <div>Environment content</div>,
      },
    ]
    const render = (id?: string) =>
      act(async () => {
        root.render(
          <ProjectSettingsShell ariaLabel="项目设置" sections={sections} selectedSectionId={id} />
        )
      })
    await render()
    expect(Array.from(container.querySelectorAll('aside h2'), node => node.textContent)).toEqual([
      '项目设置',
    ])
    expect(
      Array.from(container.querySelectorAll('aside nav button'), node => node.textContent)
    ).toEqual(['基本信息', '项目成员', '运行安排'])
    const button = (id: string) =>
      container.querySelector<HTMLButtonElement>('[data-testid="project-settings-' + id + '"]')!
    await act(async () => button('members').click())
    expect(button('members').getAttribute('aria-current')).toBe('page')
    const main = container.querySelector('main')!
    expect(main.querySelector('h1')?.textContent).toBe('项目成员')
    expect(main.querySelector('header [data-testid="project-agent-add"]')?.textContent).toBe(
      '邀请智能体'
    )
    expect(main.textContent).toContain('Members content')
    expect(main.textContent).toContain('Agents content')
    const roster = main.querySelector('[data-testid="collaboration-project-members-page"]')!
    expect(roster.firstElementChild?.classList.contains('max-w-4xl')).toBe(true)
    expect(main.querySelector('nav')).toBeNull()
    const role = main.querySelector('[data-testid="project-agent-team-project-team"]')!
    expect(role.textContent).toContain('Lin')
    expect(role.textContent).toContain('交付前确认')
    expect(role.textContent).toContain('校对 · 待指定')
    expect(role.textContent).not.toContain('Agents content')
    expect(button('groups').textContent).toBe('团队分工')
    await act(async () => button('groups').click())
    expect(button('members').getAttribute('aria-current')).toBe('page')
    expect(main.textContent).toContain('Groups content')
    expect(main.querySelector('[data-testid="project-agent-list"]')).toBeNull()
    await act(async () => button('agents').click())
    await act(async () =>
      main
        .querySelector<HTMLButtonElement>(
          '[data-testid="project-agent-team-settings-project-team"]'
        )!
        .click()
    )
    expect(
      main.querySelector('[data-testid="collaboration-group-detail-project-team"]')
    ).not.toBeNull()
    await act(async () =>
      main
        .querySelector<HTMLButtonElement>('[data-testid="collaboration-group-detail-back"]')!
        .click()
    )
    expect(main.querySelector('[data-testid="project-agent-list"]')).not.toBeNull()
    await render('environments')
    expect(main.textContent).toContain('Environment content')
    for (const id of ['agents', 'members']) {
      await render(id)
      expect(button('members').getAttribute('aria-current')).toBe('page')
      expect(main.textContent).toContain('Members content')
      expect(main.textContent).toContain('Agents content')
    }
  })
})
