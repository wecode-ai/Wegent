import JSZip from 'jszip'

/**
 * XLSX files store the last computed result of every formula (`<c><f/><v/></c>`)
 * and of every chart series (`<c:numCache>`). Scripts that edit input cells
 * without a spreadsheet engine leave those results stale, and the preview
 * renderer only displays what is stored. Before rendering, recompute the
 * formulas this module can evaluate exactly, rewrite their cached results in an
 * in-memory copy, and report every formula it could not verify so the preview
 * never presents a stale result as current. The source file is never written.
 */

export interface SpreadsheetRecalcReport {
  /** `skipped`: the workbook was not inspected (too large or unreadable). */
  status: 'checked' | 'skipped'
  recalculatedFormulas: number
  unverifiedFormulas: number
  recalculatedChartSeries: number
  unverifiedChartSeries: number
}

const XLSX_MIME_TYPES = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel.sheet.macroenabled.12',
])
const MAX_XML_CHARACTERS = 64 * 1024 * 1024
const MAX_FORMULAS = 100_000
const MAX_RANGE_CELLS = 1_000_000
const MAX_DEPTH = 1_000
/** Formula nodes and bracket or call nesting allowed in one formula. */
const MAX_FORMULA_NODES = 2_000
const MAX_FORMULA_NESTING = 100
/** Cell reads and node evaluations allowed for the whole workbook. */
const MAX_EVALUATION_STEPS = 5_000_000
/** Cells covered by array formulas and data tables in the whole workbook. */
const MAX_OPAQUE_CELLS = 1_000_000
const SUPPORTED_FUNCTIONS = new Set(['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'ABS', 'ROUND', 'IF'])
const RELATIONSHIP_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

export function isXlsxPreviewFile(file: Pick<File, 'name' | 'type'>): boolean {
  return (
    /\.xls[xm]$/i.test(file.name) ||
    XLSX_MIME_TYPES.has(file.type.split(';', 1)[0].trim().toLowerCase())
  )
}

/** Thrown for anything outside the exactly supported subset; the cached value is kept. */
class Unsupported extends Error {}

type Scalar = number | boolean | string | null
type Value = Scalar | RangeValue

interface RefPoint {
  row: number
  col: number
  rowAbs: boolean
  colAbs: boolean
}

interface RefNode {
  k: 'ref'
  sheet?: string
  a: RefPoint
  b?: RefPoint
}

type Node =
  | { k: 'num'; v: number }
  | { k: 'bool'; v: boolean }
  | RefNode
  | { k: 'neg'; x: Node }
  | { k: 'pct'; x: Node }
  | { k: 'bin'; op: string; l: Node; r: Node }
  | { k: 'fn'; name: string; args: Node[] }

interface RangeValue {
  range: true
  sheet: SheetModel
  top: number
  left: number
  bottom: number
  right: number
}

interface FormulaSource {
  ast: Node | null
  row: number
  col: number
}

interface CellModel {
  element: Element
  row: number
  col: number
  cached: Scalar | undefined
  formula?: { source: FormulaSource }
  /** A formula this module does not evaluate (array, data table, unparsable). */
  opaque?: boolean
}

interface SheetModel {
  name: string
  path: string
  document: Document
  cells: Map<string, CellModel>
  /** Keys of cells written by array formulas and data tables, which this module does not evaluate. */
  opaqueCells: Set<string>
  changed: boolean
}

interface CellRange {
  top: number
  left: number
  bottom: number
  right: number
}

function parseCellRange(text: string): CellRange | null {
  const [first, second = first] = text.split(':')
  const a = parseCellAddress(first)
  const b = parseCellAddress(second)
  if (!a || !b) return null
  return {
    top: Math.min(a.row, b.row),
    left: Math.min(a.col, b.col),
    bottom: Math.max(a.row, b.row),
    right: Math.max(a.col, b.col),
  }
}

type Evaluation = { state: 'pending' } | { state: 'done'; value: Scalar } | { state: 'failed' }

// ---------------------------------------------------------------------------
// Formula parser

const MAX_ROW = 1_048_576
const MAX_COL = 16_384

const DELIMITERS = new Set([...' \t\r\n+-*/^&=<>%,;(){}"\'!:'])

function parseCellAddress(text: string): RefPoint | null {
  const match = /^(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})$/.exec(text)
  if (!match) return null
  const col = columnNumber(match[2])
  const row = Number(match[4])
  if (col < 1 || col > MAX_COL || row < 1 || row > MAX_ROW) return null
  return { colAbs: match[1] === '$', col, rowAbs: match[3] === '$', row }
}

function columnNumber(letters: string): number {
  let value = 0
  for (const character of letters.toUpperCase()) value = value * 26 + character.charCodeAt(0) - 64
  return value
}

class FormulaParser {
  private position = 0
  private nodes = 0
  private nesting = 0

  private readonly text: string

  constructor(text: string) {
    this.text = text
  }

  parse(): Node {
    const node = this.comparison()
    this.skipSpace()
    if (this.position !== this.text.length) throw new Unsupported('trailing input')
    return node
  }

  private skipSpace() {
    while (/\s/.test(this.text[this.position] ?? '')) this.position += 1
  }

  private peek(token: string): boolean {
    this.skipSpace()
    return this.text.startsWith(token, this.position)
  }

  private take(token: string): boolean {
    if (!this.peek(token)) return false
    this.position += token.length
    return true
  }

  /** Long operator chains and deep nesting recurse during evaluation; keep both bounded. */
  private node<T extends Node>(node: T): T {
    this.nodes += 1
    if (this.nodes > MAX_FORMULA_NODES) throw new Unsupported('formula too long')
    return node
  }

  private nested<T>(parse: () => T): T {
    this.nesting += 1
    if (this.nesting > MAX_FORMULA_NESTING) throw new Unsupported('formula nested too deeply')
    try {
      return parse()
    } finally {
      this.nesting -= 1
    }
  }

  private comparison(): Node {
    let node = this.concatenation()
    for (;;) {
      const op = ['<=', '>=', '<>', '=', '<', '>'].find(candidate => this.take(candidate))
      if (!op) return node
      node = this.node({ k: 'bin', op, l: node, r: this.concatenation() })
    }
  }

  private concatenation(): Node {
    const node = this.additive()
    if (this.peek('&')) throw new Unsupported('text concatenation')
    return node
  }

  private additive(): Node {
    let node = this.multiplicative()
    for (;;) {
      const op = ['+', '-'].find(candidate => this.take(candidate))
      if (!op) return node
      node = this.node({ k: 'bin', op, l: node, r: this.multiplicative() })
    }
  }

  private multiplicative(): Node {
    let node = this.power()
    for (;;) {
      const op = ['*', '/'].find(candidate => this.take(candidate))
      if (!op) return node
      node = this.node({ k: 'bin', op, l: node, r: this.power() })
    }
  }

  // Excel evaluates ^ left to right and applies negation before it (-2^2 = 4).
  private power(): Node {
    let node = this.percent()
    while (this.take('^')) node = this.node({ k: 'bin', op: '^', l: node, r: this.percent() })
    return node
  }

  private percent(): Node {
    let node = this.unary()
    while (this.take('%')) node = this.node({ k: 'pct', x: node })
    return node
  }

  private unary(): Node {
    if (this.take('-')) return this.node({ k: 'neg', x: this.nested(() => this.unary()) })
    if (this.take('+')) return this.nested(() => this.unary())
    return this.primary()
  }

  private primary(): Node {
    this.skipSpace()
    if (this.take('(')) {
      const node = this.nested(() => this.comparison())
      if (!this.take(')')) throw new Unsupported('unclosed parenthesis')
      return node
    }
    const rest = this.text.slice(this.position)
    const number = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest)
    if (number && !/^[A-Za-z_$]/.test(rest.slice(number[0].length))) {
      this.position += number[0].length
      return { k: 'num', v: Number(number[0]) }
    }
    if (rest.startsWith("'")) return this.reference(this.quotedSheetName())
    const word = this.word()
    if (!word) throw new Unsupported(`unexpected input at ${this.position}`)
    if (this.text[this.position] === '!') {
      if (word.includes('[') || word.includes(':')) throw new Unsupported('external reference')
      return this.reference(word)
    }
    if (this.text[this.position] === '(') {
      const name = word.toUpperCase()
      if (!SUPPORTED_FUNCTIONS.has(name)) throw new Unsupported(`function ${word}`)
      this.position += 1
      const args: Node[] = []
      if (!this.take(')')) {
        do args.push(this.nested(() => this.comparison()))
        while (this.take(','))
        if (!this.take(')')) throw new Unsupported('unclosed function call')
      }
      return this.node({ k: 'fn', name, args })
    }
    const upper = word.toUpperCase()
    if (upper === 'TRUE' || upper === 'FALSE') return { k: 'bool', v: upper === 'TRUE' }
    return this.cellOrRange(word)
  }

  private word(): string {
    const start = this.position
    while (this.position < this.text.length && !DELIMITERS.has(this.text[this.position])) {
      this.position += 1
    }
    return this.text.slice(start, this.position)
  }

  private quotedSheetName(): string {
    this.position += 1
    let name = ''
    while (this.position < this.text.length) {
      const character = this.text[this.position]
      this.position += 1
      if (character !== "'") {
        name += character
        continue
      }
      if (this.text[this.position] === "'") {
        name += "'"
        this.position += 1
        continue
      }
      if (name.includes('[')) throw new Unsupported('external reference')
      return name
    }
    throw new Unsupported('unclosed sheet name')
  }

  private reference(sheet: string): RefNode {
    if (this.text[this.position] !== '!') throw new Unsupported('sheet without reference')
    this.position += 1
    const node = this.cellOrRange(this.word())
    return { ...node, sheet }
  }

  private cellOrRange(first: string): RefNode {
    const a = parseCellAddress(first)
    if (!a) throw new Unsupported(`name ${first}`)
    if (this.text[this.position] !== ':') return { k: 'ref', a }
    this.position += 1
    const b = parseCellAddress(this.word())
    if (!b) throw new Unsupported('range end')
    return { k: 'ref', a, b }
  }
}

function parseFormula(text: string): Node | null {
  try {
    return new FormulaParser(text).parse()
  } catch (error) {
    if (error instanceof Unsupported) return null
    throw error
  }
}

// ---------------------------------------------------------------------------
// Evaluation

class WorkbookEvaluator {
  private readonly evaluations = new Map<CellModel, Evaluation>()
  private depth = 0
  private steps = 0

  private readonly sheets: Map<string, SheetModel>

  constructor(sheets: Map<string, SheetModel>) {
    this.sheets = sheets
  }

  /** Charges one unit of work; once the workbook budget is spent, nothing else is evaluated. */
  private step() {
    this.steps += 1
    if (this.steps > MAX_EVALUATION_STEPS) throw new Unsupported('evaluation budget')
  }

  cellValue(sheet: SheetModel, row: number, col: number): Scalar {
    this.step()
    if (sheet.opaqueCells.has(cellKey(row, col))) throw new Unsupported('opaque formula output')
    const cell = sheet.cells.get(cellKey(row, col))
    if (!cell) return null
    if (cell.opaque) throw new Unsupported('opaque formula')
    if (!cell.formula) {
      if (cell.cached === undefined) return null
      const type = cell.element.getAttribute('t')
      if (type === 'e') throw new Unsupported('error value')
      // ISO dates would need the workbook's date system to become serial numbers.
      if (type === 'd') throw new Unsupported('date value')
      return cell.cached
    }
    return this.formulaValue(sheet, cell)
  }

  /** Evaluates and memoizes a formula cell; failures propagate to every dependent. */
  formulaValue(sheet: SheetModel, cell: CellModel): Scalar {
    const previous = this.evaluations.get(cell)
    if (previous?.state === 'done') return previous.value
    if (previous) throw new Unsupported(previous.state === 'pending' ? 'circular' : 'dependency')
    const source = cell.formula?.source
    // A date-typed result is kept as saved, so its dependents and chart reads are unverifiable too.
    if (!source?.ast || this.depth >= MAX_DEPTH || cell.element.getAttribute('t') === 'd') {
      this.evaluations.set(cell, { state: 'failed' })
      throw new Unsupported('formula')
    }
    this.evaluations.set(cell, { state: 'pending' })
    this.depth += 1
    try {
      const value = this.scalar(
        this.evaluate(source.ast, sheet, cell.row - source.row, cell.col - source.col)
      )
      const result = value === null ? 0 : value
      if (typeof result === 'number' && !Number.isFinite(result)) {
        throw new Unsupported('non-finite result')
      }
      this.evaluations.set(cell, { state: 'done', value: result })
      return result
    } catch (error) {
      this.evaluations.set(cell, { state: 'failed' })
      throw error
    } finally {
      this.depth -= 1
    }
  }

  resolveRange(
    node: RefNode,
    sheet: SheetModel | undefined,
    dRow: number,
    dCol: number
  ): RangeValue {
    // Sheet names are case-insensitive in formulas.
    const target = node.sheet === undefined ? sheet : this.sheets.get(node.sheet.toLowerCase())
    if (!target) throw new Unsupported('unknown sheet')
    const a = shift(node.a, dRow, dCol)
    const b = node.b ? shift(node.b, dRow, dCol) : a
    const range = {
      range: true as const,
      sheet: target,
      top: Math.min(a.row, b.row),
      left: Math.min(a.col, b.col),
      bottom: Math.max(a.row, b.row),
      right: Math.max(a.col, b.col),
    }
    if ((range.bottom - range.top + 1) * (range.right - range.left + 1) > MAX_RANGE_CELLS) {
      throw new Unsupported('range too large')
    }
    return range
  }

  *rangeValues(range: RangeValue): Generator<Scalar> {
    for (let row = range.top; row <= range.bottom; row += 1) {
      for (let col = range.left; col <= range.right; col += 1) {
        yield this.cellValue(range.sheet, row, col)
      }
    }
  }

  /**
   * Every node's value passes through here, so no infinite or NaN intermediate can reach a
   * comparison, condition or aggregate and still produce a finite-looking result.
   */
  private evaluate(node: Node, sheet: SheetModel, dRow: number, dCol: number): Value {
    const value = this.evaluateNode(node, sheet, dRow, dCol)
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Unsupported('non-finite result')
    }
    return value
  }

  private evaluateNode(node: Node, sheet: SheetModel, dRow: number, dCol: number): Value {
    this.step()
    switch (node.k) {
      case 'num':
      case 'bool':
        return node.v
      case 'ref':
        return this.resolveRange(node, sheet, dRow, dCol)
      case 'neg':
        return -this.number(this.evaluate(node.x, sheet, dRow, dCol))
      case 'pct':
        return this.number(this.evaluate(node.x, sheet, dRow, dCol)) / 100
      case 'bin':
        return this.binary(node.op, node.l, node.r, sheet, dRow, dCol)
      case 'fn':
        return this.call(node.name, node.args, sheet, dRow, dCol)
    }
  }

  private binary(
    op: string,
    left: Node,
    right: Node,
    sheet: SheetModel,
    dRow: number,
    dCol: number
  ): Scalar {
    const l = this.scalar(this.evaluate(left, sheet, dRow, dCol))
    const r = this.scalar(this.evaluate(right, sheet, dRow, dCol))
    if (['=', '<>', '<', '>', '<=', '>='].includes(op)) return compare(op, l, r)
    const x = this.number(l)
    const y = this.number(r)
    let result: number
    if (op === '+') result = x + y
    else if (op === '-') result = x - y
    else if (op === '*') result = x * y
    else if (op === '/') {
      if (y === 0) throw new Unsupported('division by zero')
      result = x / y
    } else result = x ** y
    if (!Number.isFinite(result)) throw new Unsupported('non-finite result')
    return result
  }

  private call(name: string, args: Node[], sheet: SheetModel, dRow: number, dCol: number): Scalar {
    if (name === 'IF') {
      if (args.length < 2 || args.length > 3) throw new Unsupported('IF arity')
      const condition = this.scalar(this.evaluate(args[0], sheet, dRow, dCol))
      if (typeof condition === 'string') throw new Unsupported('text condition')
      const branch = condition ? args[1] : args[2]
      if (!branch) return false
      return this.scalar(this.evaluate(branch, sheet, dRow, dCol))
    }
    if (name === 'ABS' || name === 'ROUND') {
      const expected = name === 'ABS' ? 1 : 2
      if (args.length !== expected) throw new Unsupported(`${name} arity`)
      const value = this.number(this.evaluate(args[0], sheet, dRow, dCol))
      if (name === 'ABS') return Math.abs(value)
      const digits = Math.trunc(this.number(this.evaluate(args[1], sheet, dRow, dCol)))
      return roundHalfAwayFromZero(value, digits)
    }
    if (!args.length) throw new Unsupported(`${name} arity`)
    const numbers: number[] = []
    for (const arg of args) {
      const value = this.evaluate(arg, sheet, dRow, dCol)
      if (isRange(value)) {
        // References contribute only their numeric cells, as in Excel.
        for (const item of this.rangeValues(value)) if (typeof item === 'number') numbers.push(item)
      } else if (typeof value === 'number' || typeof value === 'boolean') {
        numbers.push(Number(value))
      } else if (value !== null) {
        throw new Unsupported('text argument')
      }
    }
    if (name === 'COUNT') return numbers.length
    if (name === 'SUM') return numbers.reduce((total, value) => total + value, 0)
    if (name === 'AVERAGE') {
      if (!numbers.length) throw new Unsupported('average of nothing')
      return numbers.reduce((total, value) => total + value, 0) / numbers.length
    }
    if (!numbers.length) return 0
    // A spread would pass every cell as an argument and overflow the stack on large ranges.
    let result = numbers[0]
    for (const value of numbers)
      result = name === 'MIN' ? Math.min(result, value) : Math.max(result, value)
    return result
  }

  private scalar(value: Value): Scalar {
    if (!isRange(value)) {
      // Infinity can still produce a finite result, such as IF(1E309>0,1,2).
      if (typeof value === 'number' && !Number.isFinite(value)) {
        throw new Unsupported('non-finite result')
      }
      return value
    }
    if (value.top !== value.bottom || value.left !== value.right) {
      throw new Unsupported('implicit intersection')
    }
    return this.cellValue(value.sheet, value.top, value.left)
  }

  private number(value: Value): number {
    const scalar = this.scalar(value)
    if (scalar === null) return 0
    if (typeof scalar === 'boolean') return Number(scalar)
    if (typeof scalar === 'number') return scalar
    throw new Unsupported('text in arithmetic')
  }
}

/** Stack exhaustion is a resource limit like the explicit ones: keep the cached value. */
function isUnsupported(error: unknown) {
  return error instanceof Unsupported || error instanceof RangeError
}

function isRange(value: Value): value is RangeValue {
  return typeof value === 'object' && value !== null
}

function shift(point: RefPoint, dRow: number, dCol: number) {
  const row = point.rowAbs ? point.row : point.row + dRow
  const col = point.colAbs ? point.col : point.col + dCol
  if (row < 1 || col < 1 || row > MAX_ROW || col > MAX_COL) {
    throw new Unsupported('reference out of range')
  }
  return { row, col }
}

function compare(op: string, left: Scalar, right: Scalar): boolean {
  const l = left === null && typeof right === 'number' ? 0 : left
  const r = right === null && typeof left === 'number' ? 0 : right
  if (typeof l !== typeof r || typeof l === 'string' || l === null) {
    throw new Unsupported('mixed comparison')
  }
  const x = Number(l)
  const y = Number(r)
  if (op === '=') return x === y
  if (op === '<>') return x !== y
  if (op === '<') return x < y
  if (op === '>') return x > y
  if (op === '<=') return x <= y
  return x >= y
}

function roundHalfAwayFromZero(value: number, digits: number): number {
  const factor = 10 ** digits
  // Remove binary noise first so ROUND(2.675, 2) is 2.68, as in Excel.
  const scaled = Number((Math.abs(value) * factor).toPrecision(15))
  return (Math.sign(value) * Math.round(scaled)) / factor
}

function sameValue(cached: Scalar | undefined, value: Scalar): boolean {
  if (typeof cached === 'number' && typeof value === 'number') {
    // Excel keeps 15 significant digits; only differences beyond them are binary noise.
    return cached.toPrecision(15) === value.toPrecision(15)
  }
  return cached === value
}

// ---------------------------------------------------------------------------
// Workbook IO

function cellKey(row: number, col: number) {
  return `${row}:${col}`
}

function childElements(parent: Element, localName: string): Element[] {
  return Array.from(parent.children).filter(child => child.localName === localName)
}

function firstChild(parent: Element, localName: string): Element | undefined {
  return childElements(parent, localName)[0]
}

function parseXml(source: string): Document {
  const document = new DOMParser().parseFromString(source, 'application/xml')
  if (document.getElementsByTagName('parsererror').length) throw new Error('Invalid XML part')
  return document
}

function resolvePartPath(base: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1)
  const parts = base.split('/').slice(0, -1)
  for (const segment of target.split('/')) {
    if (segment === '..') parts.pop()
    else if (segment && segment !== '.') parts.push(segment)
  }
  return parts.join('/')
}

function sharedStringText(item: Element): string {
  const direct = firstChild(item, 't')
  if (direct) return direct.textContent ?? ''
  return childElements(item, 'r')
    .map(run => firstChild(run, 't')?.textContent ?? '')
    .join('')
}

function cachedValue(cell: Element, sharedStrings: string[]): Scalar | undefined {
  const type = cell.getAttribute('t') ?? 'n'
  if (type === 'inlineStr') {
    const inline = firstChild(cell, 'is')
    return inline ? sharedStringText(inline) : undefined
  }
  const raw = firstChild(cell, 'v')?.textContent
  if (raw === undefined || raw === null || raw === '') return undefined
  if (type === 's') return sharedStrings[Number(raw)] ?? ''
  if (type === 'b') return raw === '1' || raw.toLowerCase() === 'true'
  if (type === 'str' || type === 'e' || type === 'd') return raw
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

function writeCachedValue(cell: Element, value: Scalar) {
  let v = firstChild(cell, 'v')
  if (!v) {
    v = cell.ownerDocument.createElementNS(cell.namespaceURI, qualified(cell, 'v'))
    // CT_Cell order is f, v, is, extLst.
    insertBefore(cell, v, ['is', 'extLst'])
  }
  // The cached result now lives in v; a leftover inline string would contradict it.
  const inline = firstChild(cell, 'is')
  if (inline) cell.removeChild(inline)
  if (typeof value === 'number') {
    cell.removeAttribute('t')
    v.textContent = String(Object.is(value, -0) ? 0 : value)
  } else if (typeof value === 'boolean') {
    cell.setAttribute('t', 'b')
    v.textContent = value ? '1' : '0'
  } else {
    cell.setAttribute('t', 'str')
    v.textContent = value ?? ''
  }
}

/** Inserts child before the first existing child named in `before`, keeping schema order. */
function insertBefore(parent: Element, child: Element, before: string[]) {
  const next = Array.from(parent.children).find(item => before.includes(item.localName))
  parent.insertBefore(child, next ?? null)
}

function qualified(sibling: Element, localName: string) {
  return sibling.prefix ? `${sibling.prefix}:${localName}` : localName
}

async function loadSheets(archive: JSZip, budget: { characters: number }) {
  const read = async (path: string) => {
    const part = archive.file(path)
    if (!part) return null
    const source = await part.async('string')
    budget.characters += source.length
    if (budget.characters > MAX_XML_CHARACTERS) throw new Unsupported('workbook too large')
    return source
  }
  const workbookPath = 'xl/workbook.xml'
  const workbookSource = await read(workbookPath)
  const relationshipsSource = await read('xl/_rels/workbook.xml.rels')
  if (!workbookSource || !relationshipsSource) throw new Error('Missing workbook parts')
  const targets = new Map<string, string>()
  for (const relationship of Array.from(
    parseXml(relationshipsSource).getElementsByTagNameNS('*', 'Relationship')
  )) {
    targets.set(relationship.getAttribute('Id') ?? '', relationship.getAttribute('Target') ?? '')
  }
  const sharedStringsSource = await read('xl/sharedStrings.xml')
  const sharedStrings = sharedStringsSource
    ? Array.from(parseXml(sharedStringsSource).documentElement.children)
        .filter(item => item.localName === 'si')
        .map(sharedStringText)
    : []

  const sheets = new Map<string, SheetModel>()
  let formulas = 0
  let opaqueCells = 0
  for (const sheet of Array.from(parseXml(workbookSource).getElementsByTagNameNS('*', 'sheet'))) {
    const id = sheet.getAttributeNS(RELATIONSHIP_NS, 'id') ?? sheet.getAttribute('r:id') ?? ''
    const target = targets.get(id)
    if (!target) continue
    const path = resolvePartPath(workbookPath, target)
    const source = await read(path)
    if (!source) continue
    const document = parseXml(source)
    const model: SheetModel = {
      name: sheet.getAttribute('name') ?? '',
      path,
      document,
      cells: new Map(),
      opaqueCells: new Set(),
      changed: false,
    }
    const sharedFormulas = new Map<string, FormulaSource>()
    const sheetData = firstChild(document.documentElement, 'sheetData')
    for (const row of sheetData ? childElements(sheetData, 'row') : []) {
      for (const cell of childElements(row, 'c')) {
        const point = parseCellAddress(cell.getAttribute('r') ?? '')
        // Cells without explicit coordinates would need positional inference.
        if (!point) throw new Unsupported('cell without reference')
        const model_: CellModel = {
          element: cell,
          row: point.row,
          col: point.col,
          cached: cachedValue(cell, sharedStrings),
        }
        const formula = firstChild(cell, 'f')
        if (formula) {
          formulas += 1
          if (formulas > MAX_FORMULAS) throw new Unsupported('too many formulas')
          const kind = formula.getAttribute('t') ?? 'normal'
          const text = formula.textContent ?? ''
          if (kind === 'normal') {
            model_.formula = {
              source: { ast: parseFormula(text), row: point.row, col: point.col },
            }
          } else if (kind === 'shared') {
            const index = formula.getAttribute('si') ?? ''
            let source = sharedFormulas.get(index)
            if (!source && text) {
              source = { ast: parseFormula(text), row: point.row, col: point.col }
              sharedFormulas.set(index, source)
            }
            if (source) model_.formula = { source }
            else model_.opaque = true
          } else {
            // Array formulas and data tables also write the other cells of their ref.
            model_.opaque = true
            const range = parseCellRange(formula.getAttribute('ref') ?? '')
            if (range) {
              const area = (range.bottom - range.top + 1) * (range.right - range.left + 1)
              opaqueCells += area
              // Too many covered cells to index: skip recalculation rather than trust them.
              if (opaqueCells > MAX_OPAQUE_CELLS) throw new Unsupported('too many array outputs')
              for (let row = range.top; row <= range.bottom; row += 1) {
                for (let col = range.left; col <= range.right; col += 1) {
                  model.opaqueCells.add(cellKey(row, col))
                }
              }
            }
          }
        }
        model.cells.set(cellKey(point.row, point.col), model_)
      }
    }
    for (const cell of model.cells.values()) {
      if (model.opaqueCells.has(cellKey(cell.row, cell.col))) cell.opaque = true
    }
    sheets.set(model.name.toLowerCase(), model)
  }
  return sheets
}

function recalculateCharts(
  documents: Map<string, Document>,
  evaluator: WorkbookEvaluator,
  report: SpreadsheetRecalcReport
): Set<string> {
  const changed = new Set<string>()
  for (const [path, document] of documents) {
    for (const numRef of Array.from(document.getElementsByTagNameNS('*', 'numRef'))) {
      const formula = firstChild(numRef, 'f')?.textContent ?? ''
      let values: Array<number | null>
      try {
        const ast = new FormulaParser(formula).parse()
        if (ast.k !== 'ref' || ast.sheet === undefined) throw new Unsupported('series reference')
        const range = evaluator.resolveRange(ast, undefined, 0, 0)
        if (range.top !== range.bottom && range.left !== range.right) {
          throw new Unsupported('two-dimensional series')
        }
        values = Array.from(evaluator.rangeValues(range), value => {
          if (value === null) return null
          if (typeof value !== 'number') throw new Unsupported('non-numeric series value')
          return value
        })
      } catch (error) {
        if (!isUnsupported(error)) throw error
        report.unverifiedChartSeries += 1
        continue
      }
      let cache = firstChild(numRef, 'numCache')
      const cachedPoints = new Map<number, number>()
      for (const point of cache ? childElements(cache, 'pt') : []) {
        cachedPoints.set(
          Number(point.getAttribute('idx')),
          Number(firstChild(point, 'v')?.textContent)
        )
      }
      const current = cache ? Number(firstChild(cache, 'ptCount')?.getAttribute('val')) : NaN
      const unchanged =
        current === values.length &&
        cachedPoints.size === values.filter(value => value !== null).length &&
        values.every(
          (value, index) => value === null || sameValue(cachedPoints.get(index) ?? null, value)
        )
      if (unchanged) continue
      const namespace = numRef.namespaceURI
      const create = (localName: string) =>
        document.createElementNS(namespace, qualified(numRef, localName))
      if (!cache) {
        cache = create('numCache')
        // CT_NumRef order is f, numCache, extLst.
        insertBefore(numRef, cache, ['extLst'])
      }
      for (const child of Array.from(cache.children)) {
        if (child.localName === 'pt' || child.localName === 'ptCount') cache.removeChild(child)
      }
      const count = create('ptCount')
      count.setAttribute('val', String(values.length))
      // CT_NumData order is formatCode, ptCount, pt*, extLst.
      const tail = firstChild(cache, 'extLst') ?? null
      cache.insertBefore(count, tail)
      values.forEach((value, index) => {
        if (value === null) return
        const point = create('pt')
        point.setAttribute('idx', String(index))
        const v = create('v')
        v.textContent = String(value)
        point.appendChild(v)
        cache.insertBefore(point, tail)
      })
      report.recalculatedChartSeries += 1
      changed.add(path)
    }
  }
  return changed
}

/**
 * Returns an in-memory copy with recalculated formula and chart caches when the
 * workbook's stored results are stale. The returned report lists what could not
 * be verified; the caller must surface it.
 */
function emptyReport(): SpreadsheetRecalcReport {
  return {
    status: 'checked',
    recalculatedFormulas: 0,
    unverifiedFormulas: 0,
    recalculatedChartSeries: 0,
    unverifiedChartSeries: 0,
  }
}

export async function recalculateXlsxForPreview(
  file: File
): Promise<{ file: File; report: SpreadsheetRecalcReport }> {
  const report = emptyReport()
  let archive: JSZip
  let sheets: Map<string, SheetModel>
  const charts = new Map<string, Document>()
  const budget = { characters: 0 }
  // Read every part before changing anything, so a skipped workbook reports no recalculation.
  try {
    archive = await JSZip.loadAsync(await file.arrayBuffer())
    sheets = await loadSheets(archive, budget)
    for (const part of Object.values(archive.files)) {
      if (part.dir || !/^xl\/charts\/chart[^/]*\.xml$/i.test(part.name)) continue
      const source = await part.async('string')
      budget.characters += source.length
      if (budget.characters > MAX_XML_CHARACTERS) throw new Unsupported('workbook too large')
      charts.set(part.name, parseXml(source))
    }
  } catch {
    return { file, report: { ...report, status: 'skipped' } }
  }

  const evaluator = new WorkbookEvaluator(sheets)
  for (const sheet of sheets.values()) {
    for (const cell of sheet.cells.values()) {
      if (cell.opaque) {
        report.unverifiedFormulas += 1
        continue
      }
      if (!cell.formula) continue
      let value: Scalar
      try {
        value = evaluator.formulaValue(sheet, cell)
      } catch (error) {
        if (!isUnsupported(error)) throw error
        report.unverifiedFormulas += 1
        continue
      }
      if (sameValue(cell.cached, value)) continue
      writeCachedValue(cell.element, value)
      sheet.changed = true
      report.recalculatedFormulas += 1
    }
  }

  const changedCharts = recalculateCharts(charts, evaluator, report)

  if (!report.recalculatedFormulas && !changedCharts.size) return { file, report }
  let bytes: ArrayBuffer
  try {
    const serializer = new XMLSerializer()
    for (const sheet of sheets.values()) {
      if (sheet.changed) archive.file(sheet.path, serializer.serializeToString(sheet.document))
    }
    for (const path of changedCharts) {
      archive.file(path, serializer.serializeToString(charts.get(path) as Document))
    }
    bytes = await archive.generateAsync({ type: 'arraybuffer' })
  } catch {
    // Nothing was rewritten, so report no recalculation alongside the original file.
    return { file, report: { ...emptyReport(), status: 'skipped' } }
  }
  return {
    file: new File([bytes], file.name, { type: file.type, lastModified: file.lastModified }),
    report,
  }
}
