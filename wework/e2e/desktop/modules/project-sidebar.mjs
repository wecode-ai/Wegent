const ACTIVE_WORKSPACE_TAB_SELECTOR = '[data-workspace-tab-content][aria-hidden="false"]'

export async function ensureProjectExpandedInActiveSidebar(
  control,
  { projectId = null, runtimeProjectKey = null, timeoutMs }
) {
  let sidebarSelector = `${ACTIVE_WORKSPACE_TAB_SELECTOR} [data-testid="desktop-sidebar"]`
  const startedAt = Date.now()
  while (
    Number(await control.command('getElementCount', sidebarSelector, { visible: true })) === 0
  ) {
    const hoverEdgeSelector = `${ACTIVE_WORKSPACE_TAB_SELECTOR} [data-testid="desktop-sidebar-hover-edge"]`
    const hoverEdgeCount = Number(await control.command('getElementCount', hoverEdgeSelector))
    if (hoverEdgeCount > 0) {
      await control.command('hover', hoverEdgeSelector)
      sidebarSelector = `${ACTIVE_WORKSPACE_TAB_SELECTOR} [data-testid="desktop-sidebar-preview-panel"]`
      await control.command('waitFor', sidebarSelector, {
        timeoutMs,
        visible: true,
      })
      break
    }
    const expandSidebarSelector = '[data-testid="expand-sidebar-button"]'
    if (Number(await control.command('getElementCount', expandSidebarSelector)) > 0) {
      await control.command('click', expandSidebarSelector, { visible: true })
      break
    }
    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error('The active Wework sidebar did not become visible')
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  await control.command('waitFor', sidebarSelector, { timeoutMs, visible: true })

  const projectsToggleSelector = `${sidebarSelector} [data-testid="projects-section-toggle"]`
  const projectRowSelector = projectId
    ? `${sidebarSelector} [data-testid="project-row-${projectId}"]`
    : runtimeProjectKey
      ? `${sidebarSelector} [data-runtime-project-key=${JSON.stringify(runtimeProjectKey)}]`
      : sidebarSelector
  const projectButtonSelector = `${projectRowSelector} [data-testid="project-item-button"]`

  await control.command('waitFor', projectsToggleSelector, {
    timeoutMs,
    visible: true,
  })
  await control.command('scrollIntoView', projectsToggleSelector)
  const projectsSectionExpanded = await control.command('getAttribute', projectsToggleSelector, {
    value: 'aria-expanded',
    visible: true,
  })
  if (projectsSectionExpanded !== 'true') {
    await control.command('click', projectsToggleSelector, { visible: true })
  }

  await control.command('waitFor', projectButtonSelector, {
    timeoutMs,
    visible: true,
  })
  await control.command('scrollIntoView', projectButtonSelector)
  const projectExpanded = await control.command('getAttribute', projectButtonSelector, {
    value: 'aria-expanded',
    visible: true,
  })
  if (projectExpanded !== 'true') {
    await control.command('click', projectButtonSelector, { visible: true })
  }
  await control.command('waitFor', `${projectButtonSelector}[aria-expanded="true"]`, {
    timeoutMs,
    visible: true,
  })
  await new Promise(resolve => setTimeout(resolve, 350))

  const resolvedProjectId = projectId
    ? projectId
    : Number(
        await control.command('getAttribute', projectRowSelector, {
          value: 'data-runtime-project-id',
          visible: true,
        })
      )

  return { projectId: resolvedProjectId, requireVisible: true, sidebarSelector }
}
