// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { createContext, type ReactNode } from 'react'
import type { CollaborationExecutionEnvironment } from '../types'

// Both hosts supply the agent editor as part of the roster. Reuse its scoped
// permissions and editor on the run page with the devices already loaded there.
export const ProjectAgentRunDevicesContext = createContext<
  readonly CollaborationExecutionEnvironment[] | null
>(null)

export const ProjectRosterContext = createContext<{
  agentSettings: ReactNode
  rosterTitle: string
  rolesTitle: string
  rosterTestId: string
  rolesTestId: string
  teamId?: string
  openRoster(): void
  openTeam(teamId?: string): void
} | null>(null)
