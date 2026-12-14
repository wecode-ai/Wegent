// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'

import { resolveAgentPromptCapabilityReferences } from './agentPromptReferences'
import { resolveAgentSkillBindings } from './agentSkillBindings'

it('retains inaccessible skills and only resolves legacy names in the saved namespace', () => {
  const privateSkill = { name: 'private', namespace: 'default', skillId: 41, isPublic: false }
  const legacy = { name: 'review', namespace: 'editorial', skillId: 0, isPublic: false }
  const hidden = { ...legacy, name: 'hidden' }
  const publicRef = { ...legacy, name: 'public', isPublic: true }
  const nameOnly = { ...legacy, namespace: 'default', legacyNameOnly: true as const }
  const namesake = { ...nameOnly, name: 'owner-private' }
  const bindings = resolveAgentSkillBindings(
    [privateSkill, legacy, hidden, publicRef, nameOnly, namesake],
    [
      { id: 12, name: 'private', namespace: 'default', is_public: false },
      { id: 13, name: 'review', namespace: 'default', is_public: false },
      { id: 14, name: 'review', namespace: 'editorial', is_public: false },
      { id: 15, name: 'hidden', namespace: 'editorial', is_public: true },
      { id: 16, name: 'public', namespace: 'editorial', is_public: true },
      { id: 17, name: 'owner-private', namespace: 'default', is_public: true },
    ]
  )
  expect(bindings).toEqual({
    selected: [14, 16],
    retained: [privateSkill, hidden, nameOnly, namesake],
  })
})

describe('resolveAgentPromptCapabilityReferences', () => {
  const plugins = [
    {
      id: 'social-media@official',
      pluginName: 'social-media',
      marketplaceId: 'official',
      displayName: 'Social Media Ops',
    },
  ]
  const skills = [
    {
      id: 7,
      name: 'review',
      namespace: 'default',
      displayName: 'Code Review',
    },
  ]

  it('turns Composer plugin and Skill mentions into capability dependencies', () => {
    const references = resolveAgentPromptCapabilityReferences(
      [
        'Use [$Social Media Ops](plugin://social-media@official)',
        'and [$review](skill:///default/review/SKILL.md).',
      ].join(' '),
      plugins,
      skills
    )

    expect([...references.pluginIds]).toEqual(['social-media@official'])
    expect([...references.skillIds]).toEqual([7])
    expect([...references.skillKeys]).toEqual(['default:review'])
  })

  it('keeps prompt dependencies on inaccessible and name-only bindings without selecting a namesake', () => {
    const saved = { name: 'review', namespace: 'default', skillId: 41, isPublic: false }
    const legacy = { ...saved, name: 'notes', skillId: 0, legacyNameOnly: true as const }
    const retained = new Map([
      [saved.name, saved],
      [legacy.name, legacy],
    ])
    const references = resolveAgentPromptCapabilityReferences(
      '[$review](skill:///default/review/SKILL.md) [$notes](skill:///team/notes/SKILL.md)',
      plugins,
      skills,
      retained
    )
    expect([...references.retainedSkillNames]).toEqual(['review', 'notes'])
    expect(references.skillIds.size).toBe(0)
    expect(
      resolveAgentPromptCapabilityReferences('', plugins, skills, retained).retainedSkillNames.size
    ).toBe(0)
  })

  it('ignores plain text and unknown references', () => {
    const references = resolveAgentPromptCapabilityReferences(
      'Use Social Media Ops and [$Unknown](plugin://unknown@official).',
      plugins,
      skills
    )

    expect(references.pluginIds.size).toBe(0)
    expect(references.skillIds.size).toBe(0)
    expect(references.skillKeys.size).toBe(0)
  })
})
