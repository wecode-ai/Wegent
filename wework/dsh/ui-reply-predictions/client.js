window.__ModuleLoader__.load({
  id: '@wegent/dsh-ui-reply-predictions',
  factory: () => ({
    inject: ['slots', 'wework'],
    apply(ctx) {
      const slot = 'wework.composer.prediction'
      ctx.slots.inject(slot, () =>
        ctx.wework.contributions.register(ctx, slot, {
          id: 'reply-predictions',
          module: 'plugins/wework-ui-reply-predictions.js',
        })
      )
    },
  }),
})
