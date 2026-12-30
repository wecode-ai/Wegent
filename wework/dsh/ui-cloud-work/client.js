window.__ModuleLoader__.load({
  id: '@wegent/dsh-ui-cloud-work',
  factory: () => {
    return {
      inject: ['slots', 'wework'],
      apply(ctx) {
        ctx.slots.inject('wework.settings.page', () =>
          ctx.wework.contributions.register(ctx, 'wework.settings.page', {
            id: 'connections',
            path: '/settings/connections',
            icon: 'globe-2',
            labelKey: 'settings_nav_connections',
            label: '云端连接',
            category: 'personal',
            categoryLabelKey: 'settings_category_personal',
            categoryLabel: '个人',
            order: 101,
            module: 'plugins/wework-ui-connections-settings.js',
          })
        )
        ctx.slots.inject('wework.settings.page', () =>
          ctx.wework.contributions.register(ctx, 'wework.settings.page', {
            id: 'external-systems',
            path: '/settings/external-systems',
            icon: 'globe-2',
            labelKey: 'settings_nav_external_systems',
            label: '外部系统',
            category: 'integrations',
            categoryLabelKey: 'settings_category_integrations',
            categoryLabel: '集成',
            order: 114,
            module: 'plugins/wework-ui-external-systems.js',
          })
        )
        ctx.slots.inject('wework.route', () =>
          ctx.wework.contributions.register(ctx, 'wework.route', {
            id: 'cloud-work.root',
            icon: 'cloud',
            module: 'plugins/wework-ui-cloud-work.js',
            path: '/cloud-work',
            restorePolicy: 'session',
            telemetryFeature: 'cloud_work',
            titleKey: 'workbench.workspace_tab_cloud',
            title: '云端工作',
          })
        )
        ctx.slots.inject('wework.sidebar.navigation', () =>
          ctx.wework.contributions.register(ctx, 'wework.sidebar.navigation', {
            id: 'cloud-work.navigation',
            activeItem: 'cloud-work',
            placement: 'account',
            accountOrder: 10,
            labelKey: 'workbench.cloud_work_entry',
            label: '云端工作',
            module: 'plugins/wework-ui-cloud-work-sidebar.js',
            order: 40,
            path: '/cloud-work',
            surface: 'module',
          })
        )
      },
    }
  },
})
