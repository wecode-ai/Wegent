import { Fragment, Node, type ResolvedPos } from 'prosemirror-model'
import { EditorState, TextSelection, type Transaction } from 'prosemirror-state'
import type { ComposerAppliedInsertion, ComposerPosition } from './composerInputTypes'
import {
  positionFromSerializedOffset,
  serializedOffsetFromPosition,
} from './composerMarkdownSerializer'
import { parseComposerMentions } from './composerMentions'
import { createComposerDocument, serializeComposerDocument } from './composerProseMirrorModel'

export function trackedPosition(document: Node, position: number): ComposerPosition {
  return { document, position, offset: serializedOffsetFromPosition(document, position) }
}

export function positionInDocument(document: Node, anchor: ComposerPosition) {
  const { position, offset } = anchor
  if (
    position !== undefined &&
    (anchor.document === document ||
      (position <= document.content.size &&
        serializedOffsetFromPosition(document, position) === offset &&
        document.resolve(position).parent.isTextblock))
  ) {
    return position
  }
  return positionFromSerializedOffset(document, offset, -1)
}

function needsSpace(node: Node | null, side: 'before' | 'after') {
  if (!node || node.type.name === 'hard_break') return false
  if (node.text) return !/\s/.test(side === 'before' ? node.text.at(-1)! : node.text[0])
  return node.isInline
}

function referencePosition(doc: Node, anchor: ComposerPosition) {
  const target = doc.resolve(positionInDocument(doc, anchor))
  return target.parent.isTextblock ? target : TextSelection.between(target, target).$head
}

function referenceContent(target: ResolvedPos, references: readonly string[]) {
  const { doc, nodeBefore, nodeAfter, parent } = target
  const { schema } = doc.type
  const separator = schema.marks.composer_mention_separator
  const marks = (nodeBefore?.marks ?? []).filter(
    mark =>
      mark.type !== separator &&
      mark.type !== schema.marks.link &&
      nodeAfter &&
      mark.isInSet(nodeAfter.marks)
  )
  const before = needsSpace(nodeBefore, 'before') ? ' ' : ''
  const after = needsSpace(nodeAfter, 'after') ? ' ' : ''
  if (parent.type.spec.code || marks.some(mark => mark.type.spec.code)) {
    return Fragment.from(schema.text(before + references.join(' ') + after, marks))
  }
  const nodes: Node[] = []
  if (before) nodes.push(schema.text(before, marks))
  const separatorMarks = separator.create().addToSet(marks)
  references.forEach((reference, index) => {
    const [payload] = parseComposerMentions(reference)
    nodes.push(
      payload?.reference === reference
        ? schema.nodes.composer_mention.create(payload, null, marks)
        : schema.text(reference, marks)
    )
    if (index + 1 < references.length || after) nodes.push(schema.text(' ', separatorMarks))
  })
  return Fragment.fromArray(nodes)
}

export function insertComposerReferences(
  transaction: Transaction,
  anchor: ComposerPosition,
  references: readonly string[]
) {
  if (!references.length) return
  const target = referencePosition(transaction.doc, anchor)
  transaction.insert(target.pos, referenceContent(target, references))
}

function referenceDocument(value: string, source: object | undefined) {
  return source instanceof Node && serializeComposerDocument(source) === value
    ? source
    : createComposerDocument(value)
}

export function applyComposerReferenceInsertion(
  value: string,
  anchor: ComposerPosition,
  references: readonly string[]
): ComposerAppliedInsertion {
  const doc = referenceDocument(value, anchor.document)
  const { tr } = EditorState.create({ doc })
  insertComposerReferences(tr, anchor, references)
  return {
    value: serializeComposerDocument(tr.doc),
    mapPosition: (position, bias = -1) =>
      trackedPosition(tr.doc, tr.mapping.map(positionInDocument(doc, position), bias)),
  }
}

interface ReferenceInsertion {
  anchor: ComposerPosition
  references: readonly string[]
}

interface ReferenceEdit {
  offset: number
  content: Fragment
}

function insertReferencesInBlock(block: Node, edits: readonly ReferenceEdit[]) {
  const children: Node[] = []
  let next = 0
  block.forEach((node, offset) => {
    const end = offset + node.nodeSize
    let start = offset
    while (next < edits.length && edits[next].offset < end) {
      const edit = edits[next++]
      if (start < edit.offset) children.push(node.cut(start - offset, edit.offset - offset))
      edit.content.forEach(child => children.push(child))
      start = edit.offset
    }
    if (start < end) children.push(start === offset ? node : node.cut(start - offset))
  })
  for (; next < edits.length; next++) edits[next].content.forEach(child => children.push(child))
  return block.copy(Fragment.fromArray(children))
}

function applyReferenceEdits(node: Node, position: number, byBlock: Map<number, ReferenceEdit[]>) {
  const edits = byBlock.get(position)
  if (edits) return insertReferencesInBlock(node, edits)
  if (node.isLeaf) return node
  const children: Node[] = []
  let changed = false
  node.forEach((child, offset) => {
    const next = applyReferenceEdits(child, position + offset + 1, byBlock)
    changed ||= next !== child
    children.push(next)
  })
  return changed ? node.copy(Fragment.fromArray(children)) : node
}

export function materializeComposerReferences(
  value: string,
  insertions: readonly ReferenceInsertion[]
) {
  if (!insertions.length) return value
  const doc = referenceDocument(value, insertions[0].anchor.document)
  const byPosition = new Map<number, { target: ResolvedPos; references: string[] }>()
  for (const { anchor, references } of insertions) {
    const target = referencePosition(doc, anchor)
    const existing = byPosition.get(target.pos)
    if (existing) {
      for (const reference of references) existing.references.push(reference)
    } else byPosition.set(target.pos, { target, references: [...references] })
  }
  const byBlock = new Map<number, ReferenceEdit[]>()
  const ordered = [...byPosition.values()].sort((left, right) => left.target.pos - right.target.pos)
  for (const { target, references } of ordered) {
    const edit = { offset: target.parentOffset, content: referenceContent(target, references) }
    const start = target.start() - 1
    const edits = byBlock.get(start)
    if (edits) edits.push(edit)
    else byBlock.set(start, [edit])
  }
  return serializeComposerDocument(applyReferenceEdits(doc, -1, byBlock))
}
