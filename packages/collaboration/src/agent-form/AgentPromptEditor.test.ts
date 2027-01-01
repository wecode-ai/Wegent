// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import {
  indexTemplateCatalog,
  prepareAgentTemplate,
  rewriteTemplateReferences,
  templateCapabilityNeeds,
  templatePlugins,
} from './agentTemplate'

import { createAgentPromptResolver } from './agentPromptReferences'
import { createAgentPluginCatalog, validateTemplateBindings } from './agentTemplateBindings'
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

describe('createAgentPromptResolver', () => {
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

  const resolve = createAgentPromptResolver(plugins, skills)

  it('turns Composer plugin and Skill mentions into capability dependencies', () => {
    const references = resolve(
      [
        'Use [$Social Media Ops](plugin://social-media@official)',
        'and [$review](skill:///default/review/SKILL.md).',
      ].join(' ')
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
    const references = resolve(
      '[$review](skill:///default/review/SKILL.md) [$notes](skill:///team/notes/SKILL.md)',
      retained
    )
    expect([...references.retainedSkillNames]).toEqual(['review', 'notes'])
    expect(references.skillIds.size).toBe(0)
    expect(resolve('', retained).retainedSkillNames.size).toBe(0)
  })

  it('ignores plain text and unknown references', () => {
    const references = resolve('Use Social Media Ops and [$Unknown](plugin://unknown@official).')

    expect(references.pluginIds.size).toBe(0)
    expect(references.skillIds.size).toBe(0)
    expect(references.skillKeys.size).toBe(0)
  })
})

describe('agent template capability transfer', () => {
  const skill = {
    name: 'review',
    description: '',
    source: 'codex',
    path: '/target/review/SKILL.md',
  }
  const plugin = {
    id: 'notes',
    displayName: 'Notes',
    pluginName: 'notes',
    marketplaceId: 'official',
  }
  const app = {
    id: 'notes',
    name: 'Notes',
    skillPath: 'plugin://notes@official',
  }
  it('rebinds explicit capabilities to target references once and excludes inaccessible apps', () => {
    const draft = prepareAgentTemplate(
      {
        name: 'Review',
        prompt: 'Check [$Notes](plugin://notes@official) [$Private](app://private)',
        plugins: [plugin],
        skills: [{ skillId: 3, name: 'review', namespace: 'default', isPublic: true }],
      },
      indexTemplateCatalog({
        skills: [skill],
        apps: [app, { id: 'private', name: 'Private', isAccessible: false }],
      })
    )
    expect(draft.prompt).toBe(
      'Check [$Notes](plugin://notes@official) Private\n\n[$review](/target/review/SKILL.md)'
    )
    expect(draft.missing).toEqual(['Private'])
  })
  it('does not offer a plugin installed only outside the target environment', () => {
    const local = { ...plugin, catalogSource: 'local' as const }
    const cloud = { ...plugin, catalogSource: 'cloud' as const }
    expect(templatePlugins([local, cloud])).toEqual([cloud])
    expect(templatePlugins([local, cloud], true)).toEqual([local])
  })
  it('rejects a replaced marketplace binding at save and refreshes the editor inventory', async () => {
    let installed = plugin
    const catalog = createAgentPluginCatalog({ listPlugins: async () => [installed] }, 'cloud')!
    const unsubscribe = catalog.subscribe(() => {})
    try {
      const spec = { skills: [], plugins: [plugin] }
      expect(await validateTemplateBindings(spec, null, catalog)).toBe(true)
      installed = { ...plugin, marketplaceId: 'other' }
      expect(await validateTemplateBindings(spec, null, catalog)).toBe(false)
      expect(catalog.getSnapshot().data).toEqual([installed])
    } finally {
      unsubscribe()
    }
  })
  it('round trips skill paths containing parentheses', () => {
    for (const path of ['/work(2)/review/SKILL.md', 'C:\\work(2)\\review\\SKILL.md']) {
      const catalog = indexTemplateCatalog({
        skills: [{ ...skill, path }],
        apps: [],
      })
      const draft = prepareAgentTemplate(
        {
          name: 'Review',
          prompt: '[$review](skill:///default/review/SKILL.md)',
        },
        catalog
      )
      expect(draft.prompt).toContain('work\\(2\\)')
      expect(prepareAgentTemplate(draft, catalog)).toEqual(draft)
    }
  })
  it('skips ambiguous paths and disabled plugins and respects explicit exclusions', () => {
    const path = 'skill:///default/review/SKILL.md'
    const target = { ...skill, path }
    const catalog = indexTemplateCatalog({
      skills: [target, target],
      apps: [app, { id: 'off', name: 'Off', isEnabled: false }],
    })
    const source = {
      name: 'Review',
      prompt: '[$review](' + path + ') [$Off](app://off) [$Notes](plugin://notes@official)',
    }
    const prompt = rewriteTemplateReferences(source.prompt, (label, path) =>
      path === 'plugin://notes@official' ? label : undefined
    )
    const draft = prepareAgentTemplate({ ...source, prompt }, catalog)
    expect(draft.prompt).toBe('review Off Notes')
    expect(draft.missing).toEqual(['review', 'Off'])
  })
  it('uses the composer grammar for device paths and keeps ordinary web links intact', () => {
    const source = {
      name: 'Review',
      prompt:
        '[$review?label=Review](C:\\Users\\me\\SKILL.md) [notes](file:///user/me/a\\).md) [$link](https://example.org)',
    }
    const target = { ...skill, path: 'skill:///default/review/SKILL.md' }
    expect(templateCapabilityNeeds(source)).toEqual({ skills: true, plugins: false })
    expect(
      prepareAgentTemplate(source, indexTemplateCatalog({ skills: [target], apps: [] }))
    ).toMatchObject({
      prompt: '[$review](skill:///default/review/SKILL.md) notes [$link](https://example.org)',
      missing: ['notes'],
    })
  })
  it('activates only a unique installed plugin identity using its destination invocation', () => {
    const target = { id: 'notes-app', name: 'Notes', pluginUri: app.skillPath }
    const source = { name: 'Review', prompt: '[Notes](plugin://notes@official)' }
    const transfer = (apps: (typeof target)[]) =>
      prepareAgentTemplate(source, indexTemplateCatalog({ skills: [], apps }))
    expect(transfer([target]).prompt).toBe('[$Notes](app://notes-app)')
    expect(transfer([target, { ...target, id: 'second' }])).toMatchObject({
      prompt: 'Notes',
      missing: ['Notes'],
    })
  })
  it('does not publish a device path or bind an ambiguous or wrong-namespace skill', () => {
    const target = { ...skill, path: 'skill:///default/review/SKILL.md' }
    const source = {
      name: 'Review',
      prompt: '[$review](/private/review/SKILL.md)',
    }
    expect(
      prepareAgentTemplate(source, indexTemplateCatalog({ skills: [target], apps: [] })).prompt
    ).toBe('[$review](skill:///default/review/SKILL.md)')
    const other = { ...skill, path: 'skill:///team/review/SKILL.md' }
    for (const skills of [[other], [target, other]]) {
      expect(
        prepareAgentTemplate(source, indexTemplateCatalog({ skills, apps: [] }))
      ).toMatchObject({ prompt: 'review', missing: ['review'] })
    }
  })
})
