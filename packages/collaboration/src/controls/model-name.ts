// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { UnifiedModel } from '@wegent/chat-core/models'

const REGION_LABELS: Record<string, string> = {
  intranet: '内网',
  public: '公网',
  overseas: '海外',
}

export function getConfigUi(model: UnifiedModel): Record<string, unknown> {
  const ui = model.config?.ui
  return ui && typeof ui === 'object' && !Array.isArray(ui) ? (ui as Record<string, unknown>) : {}
}

function inferRegion(model: UnifiedModel, explicit: unknown): string | undefined {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim()

  const text = [model.displayName, model.name, model.modelId].filter(Boolean).join(' ')
  if (text.includes('海外') || /overseas/i.test(text)) return 'overseas'
  if (text.includes('公网') || /public/i.test(text)) return 'public'
  if (text.includes('内网') || /intranet|internal/i.test(text)) return 'intranet'
  return undefined
}

function stripRegionPrefix(label: string): string {
  return label.replace(/^(内网|公网|海外)\s*[:：]\s*/, '').trim()
}

export function getModelNameParts(
  model: UnifiedModel,
  fallbackLabel: string,
  ui = getConfigUi(model)
) {
  const region = inferRegion(model, ui.region)
  const label =
    typeof ui.modelLabel === 'string' && ui.modelLabel.trim()
      ? ui.modelLabel.trim()
      : model.displayName || fallbackLabel
  return { region, modelLabel: region ? stripRegionPrefix(label) : label.trim() }
}

export function formatModelName({ region, modelLabel }: { region?: string; modelLabel: string }) {
  return region ? `${REGION_LABELS[region] ?? region}:${modelLabel}` : modelLabel
}

/** Distinct cloud resources can share an upstream model ID. */
export function getModelBaseLabel(model: UnifiedModel): string {
  return formatModelName(getModelNameParts(model, model.name))
}
