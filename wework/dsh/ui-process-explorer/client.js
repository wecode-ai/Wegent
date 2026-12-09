window.__ModuleLoader__.load({
  id: '@wegent/dsh-ui-process-explorer',
  factory: () => {
    return {
      inject: ['slots', 'wework'],
      apply(ctx) {
        ctx.slots.inject('wework.route', () =>
          ctx.wework.contributions.register(ctx, 'wework.route', {
            id: 'process-explorer.window',
            module: 'plugins/wework-ui-process-explorer.js',
            path: '/process-explorer',
            restorePolicy: 'none',
            telemetryFeature: 'unknown',
            titleKey: 'process_explorer.title',
            title: '进程查看器',
          })
        )
      },
    }
  },
})
