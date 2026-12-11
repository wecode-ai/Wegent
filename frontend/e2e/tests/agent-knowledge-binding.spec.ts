// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { devices, expect, test } from '@playwright/test'
import { REGULAR_USER } from '../config/test-users'
import { DataBuilders } from '../fixtures/data-builders'
import { createApiClient } from '../utils/api-client'
import {
  findCreatedTeam,
  openUserPage,
  readGroupBindings,
  readTeamDetail,
} from '../utils/group-agent-editor'
import { deleteDedicatedBotModel } from '../utils/cleanup-dedicated-bot-model'

test('revalidates default knowledge bindings when the Agent source team changes', async ({
  browser,
  request,
}) => {
  const api = createApiClient(request)
  const login = await api.login(REGULAR_USER.username, REGULAR_USER.password, 1)
  expect(login.status).toBe(200)
  const { viewport, hasTouch, isMobile } = devices['iPhone 13']
  const page = await openUserPage(browser, login.data!.access_token, {
    viewport,
    hasTouch,
    isMobile,
  })
  const prefix = `e2e-agent-knowledge-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const agentName = `${prefix} Agent`
  const groups: string[] = []
  const libraryIds: number[] = []
  let submitted = false
  let sourceGroup: string | undefined

  const addLibrary = async (group: string, name: string) => {
    const library = await api.post<{ id: number; name: string }>('/api/knowledge-bases', {
      namespace: group,
      name,
      kb_type: 'classic',
      rag_config_mode: 'disabled',
      summary_enabled: false,
    })
    expect([200, 201], JSON.stringify(library.data)).toContain(library.status)
    libraryIds.push(library.data!.id)
    return { ...library.data!, group }
  }

  const createLibrary = async (label: string) => {
    const group = DataBuilders.group({ display_name: `${prefix} ${label}` })
    const createdGroup = await api.createGroup(group)
    expect(createdGroup.status, JSON.stringify(createdGroup.data)).toBe(201)
    groups.push(group.name)
    return addLibrary(group.name, `${prefix} ${label} Library`)
  }

  try {
    const libraryA = await createLibrary('Team A')
    const libraryB = await createLibrary('Team B')
    const pageSize = 50
    for (let offset = 0; offset < pageSize; offset += 5) {
      await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          addLibrary(libraryB.group, `${prefix} Extra library ${offset + index}`)
        )
      )
    }
    await page.goto('/resource-library?tab=mine&type=agent&source=all', {
      waitUntil: 'domcontentloaded',
    })
    await page.getByTestId('new-capability-button').click()
    await page.getByTestId('new-capability-type-agent').click()
    const dialog = page.getByTestId('team-edit-dialog')
    await dialog.getByTestId('team-display-name-input').fill(agentName)
    await dialog.getByTestId('capability-scope-team').press('Enter')
    const target = (group: string) => dialog.getByTestId(`capability-scope-group-${group}`)
    const save = dialog.getByRole('button', { name: /^(Save|保存)$/ })
    const capabilities = dialog.getByTestId('simple-additional-capabilities-toggle')
    const picker = dialog.getByTestId('default-knowledge-base-trigger')
    const option = (id: number) => page.getByTestId(`default-knowledge-base-option-${id}`)
    // Binding conflicts open the section automatically, so toggle it only when
    // its state differs from what the step needs.
    const setCapabilitiesOpen = async (open: boolean) => {
      const expanded = (await capabilities.getAttribute('aria-expanded')) === 'true'
      if (expanded !== open) await capabilities.press('Enter')
    }

    const groupA = target(libraryA.group)
    await expect(groupA).toBeVisible()
    const initialTarget = dialog.getByTestId('capability-scope-groups').getByRole('checkbox', {
      checked: true,
    })
    if ((await initialTarget.count()) && !(await groupA.isChecked())) {
      await initialTarget.uncheck()
    }
    await groupA.check()
    await expect(target(libraryA.group)).toBeChecked()
    await setCapabilitiesOpen(true)
    await picker.press('Enter')
    await page.getByTestId('default-knowledge-base-search-input').fill(prefix)
    await option(libraryA.id).click()
    await expect(option(libraryA.id)).toBeChecked()
    await page.getByTestId('default-knowledge-base-done').click()
    await expect(page.getByTestId('default-knowledge-base-popover')).toBeHidden()
    const chipA = dialog.getByTestId(`default-knowledge-base-chip-${libraryA.id}`)
    await expect(chipA).toBeVisible()
    await expect(save).toBeEnabled()

    await setCapabilitiesOpen(false)
    await expect(picker).toBeHidden()
    await target(libraryB.group).check()
    await expect(target(libraryB.group)).toBeChecked()
    const switched = page.waitForResponse(
      response => {
        const url = new URL(response.url())
        return (
          url.pathname === '/api/knowledge-bases' &&
          url.searchParams.get('binding_group') === libraryB.group &&
          url.searchParams.getAll('candidate_ids').includes(String(libraryA.id))
        )
      },
      { timeout: 8000 }
    )
    await groupA.uncheck()
    expect((await switched).status()).toBe(200)
    await expect(save).toBeDisabled()

    await expect(
      capabilities,
      'A binding conflict should open the capabilities section'
    ).toHaveAttribute('aria-expanded', 'true')
    await expect(chipA).toContainText(/Unavailable in this scope|当前范围不可绑定/)
    await picker.click()
    const drawer = page.getByTestId('default-knowledge-base-popover')
    await expect(drawer.getByTestId('default-knowledge-base-close')).toBeVisible()
    const catalogResponse = (offset: number) =>
      page.waitForResponse(
        response => {
          const url = new URL(response.url())
          return (
            url.pathname === '/api/knowledge-bases' &&
            url.searchParams.get('query') === prefix &&
            url.searchParams.get('binding_group') === libraryB.group &&
            url.searchParams.get('offset') === String(offset)
          )
        },
        { timeout: 8000 }
      )
    const firstPage = catalogResponse(0)
    await drawer.getByTestId('default-knowledge-base-search-input').fill(prefix)
    expect((await (await firstPage).json()).has_more).toBe(true)
    await expect(option(libraryB.id)).toHaveCount(0)
    const secondPage = catalogResponse(pageSize)
    await drawer.getByTestId('default-knowledge-base-more').click()
    expect((await (await secondPage).json()).items).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: libraryB.id })])
    )
    await expect(
      option(libraryB.id),
      'The library from the second page should be selectable'
    ).toBeVisible()
    await expect(option(libraryA.id)).toHaveCount(0)
    await option(libraryB.id).click()
    await expect(option(libraryB.id)).toBeChecked()
    await page.getByTestId('default-knowledge-base-done').click()
    await expect(save).toBeDisabled()
    await dialog.getByTestId(`default-knowledge-base-remove-${libraryA.id}`).press('Enter')
    await expect(chipA).toHaveCount(0)
    await expect(save).toBeEnabled()
    sourceGroup = libraryB.group
    submitted = true
    await save.press('Enter')
    await expect(dialog).toBeHidden({ timeout: 30000 })

    const team = await findCreatedTeam(api, agentName, sourceGroup)
    expect(team).toBeDefined()
    const detail = await readTeamDetail(api, team!.id)
    expect(detail.bots[0].bot.namespace).toBe(sourceGroup)
    expect(detail.bots[0].bot.default_knowledge_base_refs).toEqual([
      { id: libraryB.id, name: libraryB.name },
    ])
    expect(await readGroupBindings(api, team!.id)).toEqual([libraryB.group])
  } finally {
    await page.context().close()
    if (submitted) {
      const team = await findCreatedTeam(api, agentName, sourceGroup)
      if (team) {
        const detail = await readTeamDetail(api, team.id)
        const query = new URLSearchParams({ force: 'true', confirm_name: team.name })
        expect((await api.delete(`/api/teams/${team.id}?${query}`)).status).toBe(200)
        for (const bot of detail.bots) {
          await deleteDedicatedBotModel(api, bot.bot.name, bot.bot.namespace)
          expect((await api.delete(`/api/bots/${bot.bot_id}?force=true`)).status).toBe(200)
        }
      }
    }
    for (let offset = 0; offset < libraryIds.length; offset += 5) {
      await Promise.all(
        libraryIds.slice(offset, offset + 5).map(async id => {
          expect([200, 204]).toContain((await api.delete(`/api/knowledge-bases/${id}`)).status)
        })
      )
    }
    for (const group of groups) {
      expect((await api.deleteGroup(group)).status).toBe(204)
    }
  }
})
