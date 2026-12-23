// Use only handoff states. Never include questions, replies or personal identifiers.
export function advice(items: readonly { status: string; delivery_error?: string }[], zh: boolean) {
  const rules = []
  if (items.some(item => item.status === 'resolved'))
    rules.push(
      zh
        ? '需要人工判断时，说明待确认的问题和影响。收到答复后核对事项最新状态，按已有权限继续。'
        : 'Explain the decision and its impact when asking for input. After a reply, check the current issue and continue within existing permissions.'
    )
  if (
    items.some(
      item =>
        item.delivery_error === 'uncertain' ||
        item.delivery_error === 'rejected' ||
        item.status === 'cancelled'
    )
  )
    rules.push(
      zh
        ? '请求取消或送达未确认时，先核实处理结果。没有答复不能视为授权。'
        : 'Verify the outcome of cancelled or unconfirmed requests. Silence grants no permission.'
    )
  return rules.join('\n')
}
