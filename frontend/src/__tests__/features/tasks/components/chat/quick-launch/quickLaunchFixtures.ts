// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { QuickLauncher } from '@/features/tasks/components/chat/quick-launch/types'
import type {
  QuickLaunchInputPreset,
  QuickLaunchResponse,
  QuickAccessResponse,
  QuickLaunchFunction,
  QuickAccessTeam,
  Team,
} from '@/types/api'

export const makeTeam = (overrides: Partial<Team> = {}): Team => ({
  id: 1,
  name: 'team',
  namespace: 'default',
  description: 'Team description',
  bots: [],
  workflow: { mode: 'pipeline' },
  is_active: true,
  user_id: 1,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  bind_mode: ['chat'],
  ...overrides,
})

export const makeLauncher = (overrides: Partial<QuickLauncher> = {}): QuickLauncher => ({
  type: 'system_function',
  key: 'system:create_ppt',
  title: 'Create PPT',
  inputPresets: [],
  team: makeTeam(),
  targetPage: 'chat',
  ...overrides,
})

export const makeQuickLaunchFavoriteAgent = (
  id: number,
  name: string,
  title: string
): QuickLaunchResponse['favorite_agents'][number] => ({
  type: 'favorite_agent',
  id,
  team_id: id,
  name,
  title,
  quick_phrases: [],
  input_presets: [],
})

export function quickAccess(
  version = 2,
  overrides: Partial<QuickAccessResponse> = {}
): QuickAccessResponse {
  return {
    system_version: version,
    system_team_ids: [],
    user_version: version,
    show_system_recommended: false,
    teams: [],
    ...overrides,
  }
}

export function quickTeam(
  id: number,
  name: string,
  display_name: string,
  is_system = false
): QuickAccessTeam {
  return { id, name, display_name, is_system, recommended_mode: 'chat' }
}

export function systemFunction(overrides: Partial<QuickLaunchFunction> = {}): QuickLaunchFunction {
  return {
    type: 'system_function',
    id: 'create_ppt',
    title: 'Create PPT',
    team_id: 2,
    name: 'system-team',
    enabled: true,
    order: 10,
    input_presets: [],
    ...overrides,
  }
}

export function codeReview(input_presets: QuickLaunchFunction['input_presets'] = []) {
  return systemFunction({
    id: 'code_review',
    title: 'Code Review',
    name: 'coding-agent',
    team_id: 7,
    bind_mode: ['code'],
    input_presets,
  })
}

const favoriteNames = ['One', 'Two', 'Three', 'Four', 'Five']

export function favoriteTeams() {
  return favoriteNames.map((word, index) =>
    makeTeam({
      id: index + 1,
      name: `team-${word.toLowerCase()}`,
      description: `Description ${word.toLowerCase()}`,
    })
  )
}

export function orderedQuickAccess() {
  return quickAccess(2, {
    teams: favoriteNames.map((word, index) => ({
      id: index + 1,
      name: `team-${word.toLowerCase()}`,
      display_name: `Team ${word}`,
      is_system: false,
    })),
  })
}

export function favoriteAgents(order: number[]) {
  return order.map(id =>
    makeQuickLaunchFavoriteAgent(
      id,
      `team-${favoriteNames[id - 1].toLowerCase()}`,
      `Team ${favoriteNames[id - 1]}`
    )
  )
}

export const makeInputPreset = (
  prompt: string,
  overrides: Partial<QuickLaunchInputPreset> = {}
): QuickLaunchInputPreset => ({
  id: overrides.id ?? `preset_${prompt}`,
  title: overrides.title ?? prompt,
  prompt,
  options: overrides.options,
  source_attachment_ids: overrides.source_attachment_ids,
})
