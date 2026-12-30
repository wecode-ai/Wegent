import { el, fields, text } from './render.js'

const page = 32

function choices(desk, field, exclude, start = 0, selected = '') {
  const select = el(field)
  const review = field === 'reviewer'
  const options = [new Option(review ? '其他编辑复审' : '选择撰稿人', '')]
  if (start) options.push(new Option('上一组成员', ':back'))
  const end = start + page
  for (const person of desk.writable.slice(start, end))
    if (person.id !== exclude) options.push(new Option(person.name, person.id))
  if (end < desk.writable.length) options.push(new Option('下一组成员', ':next'))
  const person = desk.members.get(selected)
  if (
    selected &&
    person?.writable &&
    selected !== exclude &&
    !options.some(option => option.value === selected)
  )
    options.splice(1, 0, new Option(person.name, selected))
  select.replaceChildren(...options)
  select.dataset.start = String(start)
  select.dataset.exclude = exclude
  select.value = selected
}

export function selectMember(desk, field) {
  const select = el(field)
  if (select.value.startsWith(':')) {
    const step = select.value === ':back' ? -page : page
    choices(desk, field, select.dataset.exclude, Number(select.dataset.start) + step)
  }
}

// One note is attached to the confirmed action. No hidden second copy is sent.
export function handoff(open) {
  const host = el('assignment')
  host.hidden = !open
  el('handover').setAttribute('aria-expanded', String(open))
  el('comment').hidden = open
  if (open) {
    host.insertBefore(el('discussion'), el('handover-actions'))
    if (!el('author').hidden) el('author').focus()
  } else {
    el('author').value = ''
    el('collaboration').insertBefore(el('discussion'), el('activity'))
  }
}

export function reviewerChanged() {
  return el('reviewer').value !== (el('reviewer').dataset.default ?? '')
}

export function people(desk, item, sameRoster) {
  const exclude = item.owner || desk.me
  const reviewer =
    item.phase === 'returned' && item.owner === desk.me && desk.members.get(item.reviewer)?.writable
      ? item.reviewer
      : ''
  if (!sameRoster || el('author').dataset.exclude !== exclude || el('author').dataset.start !== '0')
    choices(desk, 'author', exclude)
  if (
    !sameRoster ||
    el('reviewer').dataset.default !== reviewer ||
    el('reviewer').dataset.start !== '0'
  )
    choices(desk, 'reviewer', desk.me, 0, reviewer)
  el('reviewer').dataset.default = reviewer
  el('reviewer').value = reviewer
  handoff(false)
}

export function restoreRecipient(desk, field, id) {
  const select = el(field)
  if (id && (!desk.members.get(id)?.writable || id === select.dataset.exclude)) return false
  choices(desk, field, select.dataset.exclude, 0, id)
  return true
}

export function draftControls({
  item,
  permissions,
  localEdit,
  editable,
  changed,
  locked,
  dirty,
  manuallyEdited,
}) {
  const copy = el('copy').value
  const note = el('note').value.trim()
  const filled = !!copy.trim() && copy.length <= 500
  const canNote = permissions.has('comment')
  el('copy').readOnly = !editable || locked
  el('note').readOnly = !canNote || locked
  el('clear').hidden = !el('note').value
  el('clear').disabled = el('discard').disabled = locked
  el('discard').hidden = !dirty
  text('counter', copy.length + ' / 500' + (dirty ? ' · 未保存' : ''))
  for (const b of el('variants').children) b.disabled = locked || manuallyEdited
  el('reviewer').disabled = el('author').disabled = locked
  el('reviewer-field').hidden = !permissions.has('submit') || el('reviewer').options.length < 2
  const assigning = !el('assignment').hidden
  el('handover').disabled = el('handover-cancel').disabled = locked
  const slot = el(changed ? 'save-claim' : 'primary')
  if (el('claim').parentElement !== slot) slot.append(el('claim'))
  const canAssign = permissions.has('assign') && el('author').options.length > 1
  el('handover').hidden = !canAssign && !permissions.has('release')
  text('handover', assigning ? '收起分配' : item.owner ? '转交' : '分给同事')
  text('claim', changed ? '保存并认领' : '我来写')
  text('assign', changed ? '连同文案一起分配' : '确认分配')
  el('discuss').disabled = locked || (!assigning && !!el('note').value)
  el('collapse').disabled = locked || !!el('note').value
  el('author').hidden = !canAssign
  el('assignment').querySelector('label').hidden = !canAssign
  if (el('handover').hidden) el('assignment').hidden = true
  for (const id of fields) {
    const b = el(id)
    const personal = localEdit && (id === 'hold' || id === 'pick')
    b.hidden = id === 'assign' ? !canAssign : !permissions.has(id) && !personal
    b.disabled = locked || b.hidden
  }
  const blankPitch = !item.edition.stories[0].drafts.length && !copy && !item.round
  for (const id of ['pick', 'save', 'submit']) el(id).disabled ||= !filled
  for (const id of ['claim', 'hold']) el(id).disabled ||= !(filled || blankPitch)
  el('assign').disabled ||= !el('author').value || !(filled || blankPitch)
  el('release').disabled ||= changed || !!el('author').value
  if (assigning) {
    for (const id of ['pick', 'hold', 'submit', 'save', 'claim']) el(id).disabled = true
    el('reviewer').disabled = true
  }
  el('save').disabled ||= !changed || reviewerChanged()
  el('comment').disabled ||= !note || changed || reviewerChanged()
  el('approve').disabled ||= item.phase !== 'review'
  el('reject').disabled ||= !note
  el('discussion').hidden = !canNote
  el('comment').hidden = assigning
  el('note').placeholder = assigning
    ? '分工说明（选填），例如切入角度、核实事项和交稿时间…'
    : permissions.has('reject')
      ? '留言或写明退回原因…'
      : '补充线索，或给同事留个言…'
  el('comment').title = changed ? '先保存文案，或随稿提交留言' : '仅发送留言'
}
