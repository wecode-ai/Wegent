// @vitest-environment jsdom
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentCapabilitiesSelector,
  type AgentCapabilitiesLabels,
  type AgentCapabilitySkill,
} from "./AgentCapabilitiesSelector";
import { AgentMcpConnections, SharedMcpConnections } from './AgentMcpConnection'
import { agentEditorMessages } from './agentEditorMessages'
import { AgentMcpServices } from './AgentMcpServices'
import { type AgentMcpDraft, parseAgentMcpServers, type UnifiedAgentPluginRef } from "./types";

const labels: AgentCapabilitiesLabels = {
  add: "Add",
  loadingPlugins: "Loading plugins",
  loadingSkills: "Loading skills",
  noneSelected: "None selected",
  noPlugins: "No plugins",
  noSkills: "No skills",
  plugins: "Plugins",
  pluginsUnavailable: "Plugins unavailable",
  remove: "Remove",
  fromPrompt: "From prompt",
  sourceCloud: "Cloud",
  sourceLocal: "Local",
  sourceLocalCloud: "Local and cloud",
  searchPlugins: "Search plugins",
  searchSkills: "Search skills",
  skills: "Skills",
};
const plugin: UnifiedAgentPluginRef = {
  displayName: "Messaging",
  id: "messaging@wework-personal",
  marketplaceId: "wework-personal",
  pluginName: "messaging",
};
const skill: AgentCapabilitySkill = {
  displayName: "Knowledge base",
  id: 1,
  name: "knowledge-base",
  namespace: "default",
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function element<T extends HTMLElement>(testId: string): T {
  const result = document.querySelector<T>(`[data-testid="${testId}"]`)
  if (!result) throw new Error(`Missing element ${testId}`);
  return result;
}

function Harness() {
  const [selectedPluginIds, setSelectedPluginIds] = useState(new Set<string>());
  const [selectedSkillKeys, setSelectedSkillKeys] = useState(new Set<string>());

  return (
    <AgentCapabilitiesSelector
      busy={false}
      labels={labels}
      loadingPlugins={false}
      loadingSkills={false}
      onPluginChange={(pluginId, selected) =>
        setSelectedPluginIds(selected ? new Set([pluginId]) : new Set())
      }
      onSkillChange={(selectedSkill, selected) =>
        setSelectedSkillKeys(
          selected ? new Set([selectedSkill.name]) : new Set(),
        )
      }
      plugins={[plugin]}
      selectedPluginIds={selectedPluginIds}
      selectedSkillKeys={selectedSkillKeys}
      skillKey={(selectedSkill) => selectedSkill.name}
      skills={[skill]}
      testIdPrefix="agent"
    />
  );
}

describe("AgentCapabilitiesSelector", () => {
  it('cancels superseded service discovery and keeps OAuth support separate from login', async () => {
    vi.useFakeTimers()
    const fetchMetadata = vi.fn(async () => Response.json({
      resource: 'https://example.org/mcp',
      authorization_servers: ['https://login.example.org'],
    }))
    vi.stubGlobal('fetch', fetchMetadata)
    try {
      const field = { label: 'MCP', testId: 'agent-mcp', value: '{}', onChange: vi.fn() }
      act(() => root.render(<AgentMcpServices busy={false} field={field} locale="en" />))
      act(() => element('agent-mcp-add').click())
      const address = element<HTMLInputElement>('agent-mcp-address')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      for (const url of ['https://first.example.org', 'https://example.org/mcp']) {
        act(() => {
          setter.call(address, url)
          address.dispatchEvent(new Event('input', { bubbles: true }))
        })
      }
      expect(fetchMetadata).not.toHaveBeenCalled()
      await act(async () => { await vi.advanceTimersByTimeAsync(700) })
      expect(fetchMetadata).toHaveBeenCalledTimes(1)
      expect(element('agent-mcp-check-auth').textContent).toContain('OAuth sign-in supported')
      expect(element('agent-mcp-account-status').textContent).toContain('unknown')
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('shows independent sign-in actions for shared connectors absent from the personal catalog', async () => {
    const slugs = ['umcp-' + 'a'.repeat(32), 'umcp-' + 'b'.repeat(32)]
    const list = vi.fn(async (_signal: AbortSignal, scope?: string) =>
      scope === slugs.join(',') ? slugs.map(slug => ({
        slug, name: slug, auth_type: 'oauth2',
        connection: { status: 'disconnected', external_account_name: null },
      })) : []
    )
    const adapter = {
      list,
      manage: vi.fn(),
      authorize: (slug: string) => <span data-testid={'authorize-' + slug} />,
      disconnect: async () => {},
    }
    await act(async () => root.render(
      <AgentMcpConnections.Provider value={adapter}>
        <SharedMcpConnections adapter={adapter} slugs={slugs} labels={agentEditorMessages.en.mcp} />
      </AgentMcpConnections.Provider>
    ))
    expect(list).toHaveBeenCalledTimes(1)
    for (const slug of slugs) expect(element('authorize-' + slug)).toBeTruthy()
  })

  it('preserves HTTP headers through form edits and rejects duplicate names before serialization', () => {
    const config = { type: 'streamable-http', url: 'https://example.org/mcp', headers: { 'X-Team': 'a' } }
    let value: AgentMcpDraft = JSON.stringify({ docs: config })
    const field = {
      label: 'MCP',
      testId: 'agent-mcp',
      value,
      onChange(next: AgentMcpDraft) {
        value = next
      },
    }
    function click(id: string) {
      act(() => element('agent-mcp-' + id).click())
    }
    function fill(id: string, text: string) {
      const input = element<HTMLInputElement>('agent-mcp-header-' + id)
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    act(() => root.render(<AgentMcpServices busy={false} field={field} locale="en" />))
    click('docs-edit')
    click('advanced')
    expect(element('agent-mcp-advanced').getAttribute('aria-expanded')).toBe('true')
    click('add-header')
    expect(element<HTMLInputElement>('agent-mcp-header-0-value').type).toBe('text')
    fill('1-key', 'Authorization')
    expect(element<HTMLInputElement>('agent-mcp-header-1-value').type).toBe('password')
    fill('1-value', 'example')
    expect(element('agent-mcp-account-status').textContent).toContain('not verified')
    fill('1-key', 'X-Team')
    expect(element<HTMLInputElement>('agent-mcp-header-1-value').type).toBe('text')
    fill('1-value', 'b')
    click('apply')
    expect(element('agent-mcp-editor').querySelector('[role="alert"]')).toBeTruthy()
    fill('1-key', 'X-Group')
    click('mode-json')
    click('mode-address')
    click('apply')
    expect(parseAgentMcpServers(value)).toEqual({
      docs: { ...config, headers: { 'X-Team': 'a', 'X-Group': 'b' } },
    })
  })

  it('rejects conflicting MCP imports atomically and keeps opaque service options intact', () => {
    const existing = { Review_Server: { command: 'review', env: { CUSTOM_NAME: 'fixture' } } }
    const added = { docs: { url: 'https://example.org/mcp' } }
    let value: AgentMcpDraft = JSON.stringify(existing)
    const field = {
      label: 'MCP',
      testId: 'agent-mcp',
      value,
      onChange(next: AgentMcpDraft) {
        value = next
      },
    }
    act(() => root.render(<AgentMcpServices busy={false} field={field} locale="en" />))
    act(() => element('agent-mcp-add').click())
    act(() => element('agent-mcp-mode-json').click())

    function apply(config: object) {
      const input = element<HTMLTextAreaElement>('agent-mcp')
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
        setter.call(input, JSON.stringify(config))
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      act(() => element('agent-mcp-apply').click())
    }

    apply({ ...added, Review_Server: { command: 'other' } })
    expect(element('agent-mcp-editor').querySelector('[role="alert"]')).toBeTruthy()
    expect(parseAgentMcpServers(value)).toEqual(existing)
    apply(added)
    expect(parseAgentMcpServers(value)).toEqual({ ...existing, ...added })
  })

  it("closes each picker after selecting a capability", () => {
    act(() => root.render(<Harness />));

    act(() => element<HTMLButtonElement>("agent-skills-add").click());
    expect(element("agent-skills-picker")).toBeTruthy();

    act(() => element<HTMLInputElement>("agent-skill-1").click());
    expect(
      container.querySelector('[data-testid="agent-skills-picker"]'),
    ).toBeNull();

    act(() => element<HTMLButtonElement>("agent-plugins-add").click());
    expect(element("agent-plugins-picker")).toBeTruthy();

    act(() =>
      element<HTMLInputElement>(
        "agent-plugin-messaging@wework-personal",
      ).click(),
    );
    expect(
      container.querySelector('[data-testid="agent-plugins-picker"]'),
    ).toBeNull();
  });
});
