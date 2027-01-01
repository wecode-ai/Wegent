window.__ModuleLoader__.load({
  id: '@wegent/dsh-ui-plugin-center',
  factory: () => {
    const routes = [
      {
        id: 'plugin-center.catalog',
        icon: 'puzzle',
        module: 'plugins/wework-ui-plugin-center-catalog.js',
        path: '/plugins',
        restorePolicy: 'session',
        workspaceTabKind: 'task',
        telemetryFeature: 'plugins',
        titleKey: 'workbench.workspace_tab_plugins',
        title: '插件',
      },
      {
        id: 'plugin-center.create',
        icon: 'puzzle',
        module: 'plugins/wework-ui-plugin-center-create.js',
        path: '/plugins/create',
        restorePolicy: 'session',
        workspaceTabKind: 'task',
        telemetryFeature: 'plugin_create',
        titleKey: 'workbench.workspace_tab_plugins',
        title: '插件',
      },
      {
        id: 'plugin-center.management',
        icon: 'puzzle',
        module: 'plugins/wework-ui-plugin-center-management.js',
        path: '/plugins/manage',
        restorePolicy: 'session',
        workspaceTabKind: 'task',
        telemetryFeature: 'plugin_management',
        titleKey: 'workbench.workspace_tab_plugins',
        title: '插件',
      },
    ]
    const navigation = {
      id: 'plugin-center.navigation',
      activeItem: 'plugins',
      placement: 'account',
      accountOrder: 5,
      icon: 'puzzle',
      labelKey: 'workbench.plugins',
      label: '插件',
      module: 'plugins/wework-ui-plugin-center-catalog.js',
      order: 20,
      path: '/plugins',
      prefetch: true,
      testId: 'plugins-button',
    }
    return {
      inject: ['slots', 'wework'],
      apply(ctx) {
        ctx.slots.inject('wework.settings.page', () =>
          ctx.wework.contributions.register(ctx, 'wework.settings.page', {
            id: 'plugins',
            path: '/settings/plugins',
            icon: 'puzzle',
            labelKey: 'settings_nav_plugins',
            label: '插件',
            category: 'integrations',
            categoryLabelKey: 'settings_category_integrations',
            categoryLabel: '集成',
            order: 112,
            module: 'plugins/wework-ui-plugins-settings.js',
          })
        )
        ctx.slots.inject('wework.action', () =>
          ctx.wework.contributions.register(ctx, 'wework.action', {
            id: 'plugin-center.open',
            path: '/plugins',
          })
        )
        ctx.slots.inject('wework.route', function* () {
          for (const route of routes) {
            yield ctx.wework.contributions.register(ctx, 'wework.route', route)
          }
        })
        ctx.slots.inject('wework.sidebar.navigation', () =>
          ctx.wework.contributions.register(ctx, 'wework.sidebar.navigation', navigation)
        )
      },
    }
  },
})
