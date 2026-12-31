// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * ModelIcon Component
 *
 * Custom SVG icon for AI model selection aligned with the Wegent icon language:
 * softly rounded hexagon with an open upper-right orbit node and center star core.
 */

import React from 'react'

interface ModelIconProps {
  className?: string
}

export function ModelIcon({ className }: ModelIconProps) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.95"
      strokeLinecap="round"
      strokeLinejoin="round"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
    >
      <path d="M14.2 3.3l-1.1-.64a2.2 2.2 0 0 0-2.2 0L4.8 6.2a2.2 2.2 0 0 0-1.1 1.9v7.8a2.2 2.2 0 0 0 1.1 1.9l6.1 3.54a2.2 2.2 0 0 0 2.2 0l6.1-3.54a2.2 2.2 0 0 0 1.1-1.9v-5.2" />
      <circle cx="19.1" cy="6.2" r="2.1" fill="currentColor" stroke="none" />
      <path
        fill="currentColor"
        stroke="none"
        d="M11.6 7.3C12.82 10.98 12.82 10.98 16.5 12.2C12.82 13.42 12.82 13.42 11.6 17.1C10.38 13.42 10.38 13.42 6.7 12.2C10.38 10.98 10.38 10.98 11.6 7.3Z"
      />
    </svg>
  )
}

export default ModelIcon
