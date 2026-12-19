// Model the native receiver checks used by the browser scripts without tying
// an element's JS prototype to its current owner document.
function ownValue<T>(node: object, name: string, fallback: T): T {
  if (!(node instanceof FixtureDomNode)) throw new TypeError('Invalid DOM node')
  const descriptor = Object.getOwnPropertyDescriptor(node, name)
  return descriptor && 'value' in descriptor ? (descriptor.value as T) : fallback
}

export class FixtureDomNode {
  get nodeType(): number {
    return ownValue(this, 'nodeType', this instanceof FixtureDomShadowRoot ? 11 : 1)
  }

  get parentNode(): unknown {
    return ownValue<unknown>(this, 'parentNode', undefined) ?? ownValue(this, 'parentElement', null)
  }

  get parentElement(): unknown {
    return ownValue(this, 'parentElement', null)
  }

  get ownerDocument(): unknown {
    return ownValue(this, 'ownerDocument', null)
  }

  get firstChild(): unknown {
    return ownValue(this, 'firstChild', null)
  }

  get childNodes(): unknown[] {
    return ownValue(this, 'childNodes', [])
  }

  get textContent(): string {
    return ownValue(this, 'textContent', ownValue(this, 'nodeValue', ''))
  }
}

export class FixtureDomElement extends FixtureDomNode {
  get tagName(): string {
    return ownValue(this, 'tagName', '')
  }

  get assignedSlot(): unknown {
    return ownValue(this, 'assignedSlot', null)
  }

  get shadowRoot(): unknown {
    return ownValue(this, 'shadowRoot', null)
  }

  get children(): unknown[] {
    return ownValue(this, 'children', [])
  }

  get childElementCount(): number {
    return ownValue(this, 'childElementCount', ownValue(this, 'children', []).length)
  }

  getAttribute(name: string): string | null {
    const method = ownValue<((name: string) => string | null) | null>(this, 'getAttribute', null)
    return method ? method.call(this, name) : null
  }

  hasAttribute(name: string): boolean {
    if (name === 'hidden' && ownValue(this, 'hidden', false)) return true
    const method = ownValue<((name: string) => boolean) | null>(this, 'hasAttribute', null)
    return method
      ? method.call(this, name)
      : FixtureDomElement.prototype.getAttribute.call(this, name) !== null
  }

  getBoundingClientRect(): unknown {
    const method = ownValue<(() => unknown) | null>(this, 'getBoundingClientRect', null)
    if (!method) throw new TypeError('Missing fixture layout bounds')
    return method.call(this)
  }
}

export class FixtureDomHTMLElement extends FixtureDomElement {
  get innerText(): string {
    return ownValue(this, 'innerText', '')
  }
}

export class FixtureDomText extends FixtureDomNode {
  get assignedSlot(): unknown {
    return ownValue(this, 'assignedSlot', null)
  }
}

export class FixtureDomShadowRoot extends FixtureDomNode {
  constructor(private readonly hostElement: unknown) {
    super()
  }

  get host(): unknown {
    if (!(this instanceof FixtureDomShadowRoot)) throw new TypeError('Invalid ShadowRoot')
    return this.hostElement
  }
}
