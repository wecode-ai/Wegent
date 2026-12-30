import {
  createTransfer,
  createFocusRecovery,
  definePrimitive,
  type TransferDraft,
  type TransferLists,
  type TransferOptions,
} from '@ui-sdk/core'

type Commit = Parameters<TransferOptions<BoardTransferState>['set']>[1]
interface BoardTransferState {
  lists: TransferLists
  moving: TransferDraft | null
}
interface Options {
  active: boolean
  readLists(): TransferLists
  onCommit(lists: TransferLists, details: Commit): boolean
  recover(itemId: string): HTMLElement | undefined
  onStart(draft: TransferDraft): void
  onEnd(committed: boolean): void
}

export const boardTransferPrimitive = definePrimitive({
  name: 'issue-board-transfer',
  options: {
    active: 'boolean',
    readLists: 'callback',
    onCommit: 'callback',
    onStart: 'callback',
    recover: 'action',
    onEnd: 'callback',
  },
  state: (_options: Options): BoardTransferState => ({
    lists: {},
    moving: null,
  }),
  // prepareMove captures the initial DOM order. Only live drafts need rebasing.
  sync: options => (options.active ? { lists: options.readLists() } : {}),
  api: context => {
    let committed = false
    let last: TransferDraft | null = null
    const transfer = createTransfer(context, {
      key: 'lists',
      draft: 'moving',
      set: (lists, details) => {
        committed = context.options().onCommit(lists, details)
        return committed
      },
    })
    context.onDestroy(
      context.store.subscribe(() => {
        const moving = context.store.get().moving
        if (moving && !last) context.options().onStart(moving)
        if (!moving && last) {
          context.options().onEnd(committed)
          committed = false
        }
        last = moving
      })
    )
    const recovery = createFocusRecovery<{ itemId: string }>({
      fallback: lost => context.options().recover(lost.props.itemId),
    })
    const prepareMove = () => {
      // Keyed cards keep their refs when React changes their displayed order.
      if (!context.store.get().moving) context.store.set({ lists: context.options().readLists() })
    }
    return { transfer, recovery, prepareMove }
  },
  slots: slot => ({
    root: slot<Record<never, never>, BoardTransferState>({
      state: state => ({ ...state }),
    }),
  }),
})
