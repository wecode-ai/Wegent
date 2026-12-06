window.__ModuleLoader__.load({
  id: '@wegent/dsh-ui-collaboration-exp',
  factory: () => ({
    inject: ['slots', 'wework'],
    apply(ctx) {
      ctx.slots.inject('wework.route', () =>
        ctx.wework.contributions.register(ctx, 'wework.route', {
          id: 'collaboration-experience.root',
          title: '协作 exp',
          titleKey: 'workbench.workspace_tab_collaboration_exp',
          path: '/collaboration-exp',
          module: 'plugins/wework-ui-collaboration-exp.js',
          preference: 'collaborationExperienceEnabled',
          restorePolicy: 'session',
          telemetryFeature: 'collaboration_exp',
        })
      )
    },
  }),
})
