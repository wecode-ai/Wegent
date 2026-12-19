window.__ModuleLoader__.load({
  id: '@wegent/dsh-ui-feedback',
  factory: () => ({
    inject: ['slots', 'wework'],
    apply(ctx) {
      ctx.wework.menus.register(ctx, 'titlebar.actions', {
        id: 'feedback.titlebar',
        command: 'feedback.open',
        icon: 'message-square-warning',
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
