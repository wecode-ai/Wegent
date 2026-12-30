export function codeWorkspaceLabels(t: (key: string) => string) {
  return {
    projectSelectorLabel: t('personalHome.codeWorkspace'),
    projectMenuLabels: {
      search: t('personalHome.codeWorkspaceSearch'),
      empty: t('personalHome.codeWorkspaceEmpty'),
      emptyHint: t('personalHome.codeWorkspaceHint'),
      noResults: t('personalHome.codeWorkspaceNoResults'),
      clear: t('personalHome.codeWorkspaceNone'),
      addLocal: t('personalHome.codeWorkspaceAdd'),
    },
  }
}
