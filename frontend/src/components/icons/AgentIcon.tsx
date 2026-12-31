// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * AgentIcon Component
 *
 * Custom SVG icon for agent/team representation aligned with the Wegent icon language.
 */

import React from 'react'

interface AgentIconProps {
  className?: string
}

export function AgentIcon({ className }: AgentIconProps) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
    >
      <circle cx="12" cy="7.5" r="3.1" />
      <path d="M6.5 19.6c.5-3.2 2.5-5 5.5-5s5 1.8 5.5 5" />
      <path d="M17.8 6.8a2.3 2.3 0 0 1 0 4.4" />
      <path d="M19 14.8c1.5.5 2.6 1.7 3 3.8" />
      <path d="M6.2 6.8a2.3 2.3 0 0 0 0 4.4" />
      <path d="M5 14.8c-1.5.5-2.6 1.7-3 3.8" />
    </svg>
  )
}

export default AgentIcon
