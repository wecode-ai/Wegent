window.__ModuleLoader__.load({
  id: '@wegent/dsh-browser-runtime',
  factory: () => ({
    inject: ['slots', 'wework'],
    apply(ctx) {
      ctx.slots.inject('wework.settings.page', () =>
        ctx.wework.contributions.register(ctx, 'wework.settings.page', {
          id: 'browser',
          path: '/settings/browser',
          aliases: ['/settings/browser/history', '/settings/browser/passwords'],
          icon: 'app-window',
          labelKey: 'settings_nav_browser',
          label: '浏览器',
          category: 'integrations',
          categoryLabelKey: 'settings_category_integrations',
          categoryLabel: '集成',
          order: 113,
          module: 'plugins/wework-ui-browser-settings.js',
        })
      )
    },
  }),
})
