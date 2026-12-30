// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

export function createAgentResourceName(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 8).padEnd(6, "0");
  return `agent-${timestamp}-${random}`;
}

export function isGeneratedAgentResourceName(name: string): boolean {
  return /^agent-[a-z0-9]+-[a-z0-9]{6}$/.test(name);
}
