window.__ModuleLoader__.load({
  id: '@wegent/dsh-ui-feedback',
  factory: () => ({
    inject: ['slots', 'wework'],
    apply(ctx) {
      ctx.wework.menus.register(ctx, 'statusbar.actions', {
        id: 'feedback.statusbar',
        command: 'feedback.open',
        icon: 'bug',
        testId: 'topnav-feedback-button',
      })
      ctx.slots.inject('wework.shell.overlay', () =>
        ctx.wework.contributions.register(ctx, 'wework.shell.overlay', {
          id: 'feedback.dialog',
          module: 'plugins/wework-ui-feedback.js',
        })
      )
    },
  }),
})
