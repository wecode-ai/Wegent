// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Base Role type definitions
 * Unified role system for groups, knowledge bases, and other resources
 */

// ============================================================================
// Base Role Type Definition
// ============================================================================

/**
 * Base role type representing all possible roles in the system
 * Used across groups, knowledge bases, and other resources
 */
export type BaseRole = 'Owner' | 'Maintainer' | 'Developer' | 'Reporter' | 'RestrictedAnalyst'

// ============================================================================
// Backward Compatible Aliases
// ============================================================================

/**
 * @deprecated Use BaseRole instead. Kept for backward compatibility.
 */
export type GroupRole = BaseRole

/**
 * @deprecated Use BaseRole instead. Kept for backward compatibility.
 */
export type MemberRole = BaseRole

// ============================================================================
// Role Constants
// ============================================================================

/**
 * All available base roles
 */
export const BASE_ROLES: BaseRole[] = [
  'Owner',
  'Maintainer',
  'Developer',
  'Reporter',
  'RestrictedAnalyst',
]

/**
 * Roles that can be assigned to members (excludes Owner)
 * Owner can only be transferred, not assigned directly
 */
export const ASSIGNABLE_ROLES: BaseRole[] = [
  'Maintainer',
  'Developer',
  'Reporter',
  'RestrictedAnalyst',
]

// ============================================================================
// Role Hierarchy
// ============================================================================

/**
 * Role hierarchy for permission comparison
 * Higher number = more permissions
 */
export const ROLE_HIERARCHY: Record<BaseRole, number> = {
  Owner: 5,
  Maintainer: 4,
  Developer: 3,
  Reporter: 2,
  RestrictedAnalyst: 1,
}

// ============================================================================
// Permission Utility Functions
// ============================================================================

/**
 * Check if a role can manage members (add, remove, update roles)
 * Requires Owner or Maintainer role
 */
export function canManageMembers(role: BaseRole | null | undefined): boolean {
  return role === 'Owner' || role === 'Maintainer'
}

/**
 * Check if a role can edit content
 * Requires Owner, Maintainer, or Developer role
 */
export function canEditContent(role: BaseRole | null | undefined): boolean {
  return role === 'Owner' || role === 'Maintainer' || role === 'Developer'
}

/**
 * Check if a role can delete resources
 * Requires Owner or Maintainer role
 */
export function canDelete(role: BaseRole | null | undefined): boolean {
  return role === 'Owner' || role === 'Maintainer'
}

/**
 * Check if a user can leave a group/resource
 * Owner cannot leave (must transfer ownership first)
 * Missing role fails closed (returns false)
 */
export function canLeave(role: BaseRole | null | undefined): boolean {
  return !!role && role !== 'Owner'
}

/**
 * Check if a role is Owner
 */
export function isOwner(role: BaseRole | null | undefined): boolean {
  return role === 'Owner'
}

/**
 * Check if a role is Maintainer or higher
 */
export function isManager(role: BaseRole | null | undefined): boolean {
  return role === 'Owner' || role === 'Maintainer'
}

/**
 * Check if a role is Developer or higher
 */
export function isEditor(role: BaseRole | null | undefined): boolean {
  return role === 'Owner' || role === 'Maintainer' || role === 'Developer'
}

/**
 * Compare two roles by hierarchy
 * @returns negative if roleA < roleB, 0 if equal, positive if roleA > roleB
 */
export function compareRoles(roleA: BaseRole, roleB: BaseRole): number {
  return ROLE_HIERARCHY[roleA] - ROLE_HIERARCHY[roleB]
}
