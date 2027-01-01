import { objectArgs } from './computer-use-delivery.js'

export type ComputerUseRisk = 'send' | 'delete' | 'payment' | 'unverified'
type Args = Record<string, unknown>
type Control = ComputerUseRisk | 'ordinary' | 'text' | 'search'

// No page text, input values or URLs survive the native snapshot. Out-of-range
// rows remain usable, but cannot establish that a click is ordinary.
const controls: Control[] = [
  'unverified',
  'ordinary',
  'text',
  'search',
  'send',
  'delete',
  'payment',
]
const maxRows = 2048

function sensitive(text: string): ComputerUseRisk | undefined {
  if (
    /\b(pay|payment|purchase|checkout|transfer|place order|buy|subscribe)\b|付款|支付|结账|結帳|下单|下單|转账|轉帳|购买|購買|汇款|匯款|決済|支払|購入|결제/iu.test(
      text
    )
  )
    return 'payment'
  if (
    /\b(delete|remove|trash|destroy|erase|discard|wipe|uninstall|move to (?:the )?bin|empty (?:the )?bin|clear (?:all |browsing )?(?:history|data)|supprimer|löschen|eliminar)\b|删除|刪除|移除|清空|清除|丢弃|丟棄|废纸篓|廢紙簍|垃圾桶|卸载|削除|삭제/iu.test(
      text
    )
  )
    return 'delete'
  if (
    /\b(send|post|publish|reply|forward message|share|submit|envoyer|senden|enviar)\b|发送|發送|传送|傳送|发布|發佈|提交|分享|转发|轉發|回复|送信|전송/iu.test(
      text
    )
  )
    return 'send'
}

function normalizeLabel(text: string) {
  return text
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/[_\s-]+/g, ' ')
    .trim()
}

function classify(row: Args): Control {
  if (typeof row.role !== 'string' || row.is_password) return 'unverified'
  const edit = /^(?:AX)?(SearchField|TextField|TextArea|ComboBox|Edit|SearchBox)$/i.test(row.role)
  // The user's own input (for example, a search for "delete") is not a button label.
  const fields = [row.label, row.automation_id]
  if (!edit) fields.push(row.value, row.value_description)
  if (fields.some(v => v != null && (typeof v !== 'string' || v.length > 512))) return 'unverified'
  const normalized = normalizeLabel(fields.join(' '))
  // Split automation IDs for action matching, but keep mixed-case confirmations intact.
  const text = normalized.replace(/([a-z])([A-Z])/g, '$1 $2')
  const risk = sensitive(
    text.replace(/\b(?:submit search|search submit)\b|提交[搜檢检][索尋]|搜[索尋]提交/giu, 'search')
  )
  if (risk) return risk
  if (edit) {
    if (/password|passcode|verification code|密码|验证码|密碼|驗證碼/i.test(text))
      return 'unverified'
    // The Open panel mirrors the path into the label, including directory names like "search".
    if (row.automation_id === 'PathTextField') return 'text'
    return /search|搜索|搜尋|查找|検索|검색/i.test(text) || /Search(Field|Box)$/i.test(row.role)
      ? 'search'
      : 'text'
  }
  if (
    !text ||
    /^(?:ok|confirm|yes|确定|確定|确认|確認|是)$/iu.test(
      typeof row.label === 'string' ? normalizeLabel(row.label) : normalized
    )
  )
    return 'unverified'
  return /^(?:AX)?(Button|Link|Hyperlink|RadioButton|CheckBox|Switch|MenuItem|PopUpButton|Tab|TabItem|DisclosureTriangle)$/i.test(
    row.role
  )
    ? 'ordinary'
    : 'unverified'
}

/** Validate both halves of a native row identity before assigning a category. */
export function indexControls(snapshot: string, rows: unknown) {
  if (!Array.isArray(rows) || !rows.length || rows.length > maxRows) return
  const tags = new Uint8Array(maxRows)
  let pathIndices: Set<number> | undefined
  for (const row of rows) {
    if (!objectArgs(row) || row.element_token == null) continue
    const i = row.element_index
    if (typeof i !== 'number' || !Number.isSafeInteger(i) || i < 0) return
    if (i >= maxRows) continue
    if (tags[i] || row.element_token !== snapshot + ':' + i) return
    tags[i] = controls.indexOf(classify(row)) + 1
    if (row.automation_id === 'PathTextField' && !row.in_web_content) {
      pathIndices ??= new Set()
      pathIndices.add(i)
    }
  }
  return { tags, pathIndices }
}

function keyRisk(args: Args, control: Control): ComputerUseRisk | undefined {
  if (typeof args.key !== 'string') return 'unverified'
  const parts = args.key.toLowerCase().split('+')
  const key = parts.pop()!
  const modified =
    parts.length ||
    (args.modifiers != null && (!Array.isArray(args.modifiers) || args.modifiers.length))
  if (/^(delete|del|forwarddelete|backspace)$/.test(key))
    return !modified && (control === 'text' || control === 'search') ? undefined : 'delete'
  if (/^(return|enter|numpadenter|keypadenter|\n|\r)$/.test(key)) {
    if (modified) return 'send'
    return control === 'search' ? undefined : 'unverified'
  }
  if (modified) {
    if (key === 'd') return 'send'
    return /^(a|c|v|f|l|tab|left|right|up|down)$/.test(key) ? undefined : 'unverified'
  }
  if (/^(space|spacebar| )$/.test(key) && control !== 'text' && control !== 'search')
    return 'unverified'
}

/** Labels supplied by the caller cannot establish a safe target. A menu path
 * is the action itself, and can raise but never suppress confirmation. */
export function actionRisk(
  name: string,
  args: Args,
  tags?: Uint8Array
): ComputerUseRisk | undefined {
  if (name === 'invoke_menu') {
    const path = args.path
    return Array.isArray(path) && path.every(t => typeof t === 'string')
      ? (sensitive(path.join(' ')) ?? 'unverified')
      : 'unverified'
  }
  if (name === 'drag') return 'unverified'
  if (!['click', 'set_value', 'type_text', 'press_key'].includes(name)) return
  if ('x' in args || 'y' in args) return 'unverified'
  const token = args.element_token
  const row =
    typeof token === 'string' && /^s[0-9a-f]{8}:(0|[1-9]\d*)$/.test(token)
      ? Number(token.slice(10))
      : -1
  const control: Control = controls[(tags?.[row] ?? 0) - 1] ?? 'unverified'
  if (control === 'send' || control === 'delete' || control === 'payment') return control
  if (name === 'press_key') return keyRisk(args, control)
  if (name === 'click') {
    if (
      control === 'unverified' ||
      (args.action != null && args.action !== 'press') ||
      (args.count != null && args.count !== 1) ||
      args.modifier != null
    )
      return 'unverified'
    return
  }
  const text = name === 'set_value' ? args.value : args.text
  if (typeof text !== 'string' || /[\r\n\u2028\u2029]/u.test(text)) return 'unverified'
  if (name === 'type_text' && !('element_token' in args)) return
  return control === 'text' || control === 'search' ? undefined : 'unverified'
}
