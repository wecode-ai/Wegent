import type { AgentExecutionPolicy, AgentModelPolicy } from "./runnerRouting";
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { OrderedItemList } from '../platform/orderedItemList'

export type UnifiedAgentRuntime = "Codex" | "ClaudeCode" | "ACP";

export interface UnifiedAgentModelRef {
  name: string;
  namespace?: string;
  type?: "public" | "user" | "group" | "runtime";
}

export interface UnifiedAgentSkillRef {
  isPublic: boolean;
  legacyNameOnly?: true;
  name: string;
  namespace: string;
  skillId: number;
}

export interface UnifiedAgentPluginRef {
  catalogSource?: "cloud" | "local" | "local_cloud";
  description?: string;
  displayName: string;
  id: string;
  marketplaceId: string;
  pluginName: string;
}

export type UnifiedAgentCapabilityMode = "follow_device" | "manual";

export interface UnifiedAgentDefinition {
  executionPolicy?: AgentExecutionPolicy;
  modelPolicy?: AgentModelPolicy;
  displayName: string;
  description?: string;
  category?: string;
  capabilityMode: UnifiedAgentCapabilityMode;
  mcpServers: Record<string, unknown>;
  model: UnifiedAgentModelRef;
  name: string;
  namespace: string;
  plugins: UnifiedAgentPluginRef[];
  runtime: UnifiedAgentRuntime;
  skills: UnifiedAgentSkillRef[];
  systemPrompt: string;
}

export function parseAgentCapabilityMode(
  value: unknown,
): UnifiedAgentCapabilityMode {
  return value === "manual" ? "manual" : "follow_device";
}

// Keep service edits indexed until the form is submitted. The plain editor
// can also hold incomplete JSON while the user is typing.
export type AgentMcpDraft = string | OrderedItemList<[string, unknown]>

export function agentMcpDraft(servers: Record<string, unknown>) {
  const entries = new OrderedItemList<[string, unknown]>(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  )
  for (const entry of Object.entries(servers)) entries.insert(entry)
  return entries
}

export function parseAgentMcpServers(value: AgentMcpDraft): Record<string, unknown> {
  if (typeof value !== 'string') return Object.fromEntries(value)
  const parsed: unknown = JSON.parse(value || "{}");
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
    throw new Error("MCP configuration must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export function agentPluginBinding(
  plugin: UnifiedAgentPluginRef,
): UnifiedAgentPluginRef {
  return {
    id: plugin.id,
    pluginName: plugin.pluginName,
    marketplaceId: plugin.marketplaceId,
    displayName: plugin.displayName,
    ...(plugin.description ? { description: plugin.description } : {}),
  };
}
