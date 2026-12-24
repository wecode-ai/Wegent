import { SaxesParser } from 'saxes'

/**
 * Office XML access without a DOM: workers have no DOMParser. Elements keep
 * their source offsets, so an edit replaces only the text it changes and every
 * other character of the part stays as the author's application wrote it.
 */
export interface XmlElement {
  /** Name as written, including any prefix. */
  name: string
  localName: string
  attributes: Record<string, string>
  /** Character data directly inside the element. */
  text: string
  children: XmlElement[]
  parent: XmlElement | null
  start: number
  end: number
}

export interface XmlEdit {
  start: number
  end: number
  text: string
}

/**
 * Parses well-formed XML and throws otherwise. `keep` runs as each element
 * closes; returning false drops it from the tree, so a large part can be read
 * without holding all of it.
 */
export function parseXml(
  source: string,
  keep: (element: XmlElement) => boolean = () => true
): XmlElement {
  const parser = new SaxesParser()
  let root: XmlElement | null = null
  let current: XmlElement | null = null
  parser.on('opentag', ({ name, attributes }) => {
    const element: XmlElement = {
      name,
      localName: name.slice(name.indexOf(':') + 1),
      attributes,
      text: '',
      children: [],
      parent: current,
      // A tag cannot contain another '<', so the last one opened it.
      start: source.lastIndexOf('<', parser.position - 1),
      end: parser.position,
    }
    root ??= element
    current = element
  })
  const appendText = (text: string) => {
    if (current) current.text += text
  }
  parser.on('text', appendText)
  parser.on('cdata', appendText)
  parser.on('closetag', () => {
    const element = current as XmlElement
    element.end = parser.position
    current = element.parent
    if (keep(element)) current?.children.push(element)
  })
  parser.write(source).close()
  return root as unknown as XmlElement
}

export function childElements(parent: XmlElement, localName: string): XmlElement[] {
  return parent.children.filter(child => child.localName === localName)
}

export function firstChild(parent: XmlElement, localName: string): XmlElement | undefined {
  return parent.children.find(child => child.localName === localName)
}

export function descendants(root: XmlElement, localName: string): XmlElement[] {
  const found: XmlElement[] = []
  const pending = [root]
  for (let element = pending.pop(); element; element = pending.pop()) {
    if (element.localName === localName) found.push(element)
    for (let index = element.children.length - 1; index >= 0; index -= 1) {
      pending.push(element.children[index])
    }
  }
  return found
}

/** Gives a new element the prefix of an existing one from the same namespace. */
export function qualified(sibling: XmlElement, localName: string): string {
  return sibling.name.slice(0, sibling.name.length - sibling.localName.length) + localName
}

export function xmlSource(source: string, element: XmlElement): string {
  return source.slice(element.start, element.end)
}

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  '\t': '&#9;',
  '\n': '&#10;',
  '\r': '&#13;',
}

export function writeElement(
  name: string,
  attributes: Record<string, string>,
  content: string
): string {
  const written = Object.entries(attributes)
    .map(([key, value]) => ` ${key}="${value.replace(/[&<>"\t\n\r]/g, char => ESCAPES[char])}"`)
    .join('')
  return `<${name}${written}>${content}</${name}>`
}

export function escapeText(text: string): string {
  return text.replace(/[&<>\r]/g, char => ESCAPES[char])
}

export function applyEdits(source: string, edits: XmlEdit[]): string {
  const parts: string[] = []
  let position = 0
  for (const edit of [...edits].sort((left, right) => left.start - right.start)) {
    parts.push(source.slice(position, edit.start), edit.text)
    position = edit.end
  }
  parts.push(source.slice(position))
  return parts.join('')
}
