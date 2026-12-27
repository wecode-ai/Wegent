import {
  CODEX_VISUALIZATION_HOST_STYLES,
  MAX_VISUALIZATION_HEIGHT,
  MIN_VISUALIZATION_HEIGHT,
  VISUALIZATION_RESIZE_TYPE,
  escapeHtmlAttribute,
  visualizationResizeObserver,
} from '../../../../packages/chat-core/src/inline-visualization'

// A WebView message bridge would also be available to arbitrary frame scripts
// on Android. Keep it disabled. Only the outer document can change its own
// history entry. Publish a bounded height in place, without loading a URL.
const HEIGHT_FRAGMENT = '#wework-height='
const OVERFLOW_HEIGHT = MAX_VISUALIZATION_HEIGHT + 1

// Inside this sandbox, keypad scripts can update a field and then call focus()
// in the same tap. By the time a focus event arrives the keyboard is opening.
// Keep the write, and skip only that synchronous request to edit the field.
const touchFocus = `<script>(()=>{
  let press, releasedButton;
  const capture = event => {
    const button = event.target.closest?.('button,[role="button"],input[type="button"]');
    // WebKit bug 282988: a touch pointerup can produce a mouse-typed click.
    // Carry the release only into the next activation of that same button.
    const tap = event.type === 'click' && event.detail > 0 && releasedButton?.deref() === button;
    releasedButton = undefined;
    if (!button || (event.pointerType === 'mouse' && !tap)) return;
    if (event.type === 'click' && !event.pointerType && !event.detail) return;
    if (event.type === 'pointerup' || event.type === 'touchend') releasedButton = new WeakRef(button);
    press = { event: new WeakRef(event) };
  };
  for (const type of ['pointerdown','pointerup','touchstart','touchend','click']) {
    addEventListener(type, capture, { capture: true, passive: true });
  }
  const active = () => press?.event.deref()?.eventPhase;
  const record = field => {
    if (!active() || !field.isConnected) return;
    if (field instanceof HTMLOutputElement) press.output = new WeakRef(field);
    else (press.edits ??= new WeakSet()).add(field);
  };
  const updates = field => {
    if (field instanceof HTMLInputElement && !/^(text|number|search|tel|url|email|password)$/.test(field.type)) return false;
    if (press.edits?.has(field)) return true;
    // A result key can update just the paired output. Honor an explicit
    // association, or an input immediately followed by its unlabeled result.
    const output = press.output?.deref();
    if (!output) return false;
    return output.htmlFor.length ? output.htmlFor.contains(field.id) : field.nextElementSibling === output;
  };
  for (const proto of [HTMLInputElement.prototype, HTMLTextAreaElement.prototype, HTMLOutputElement.prototype]) {
    const value = Object.getOwnPropertyDescriptor(proto, 'value');
    Object.defineProperty(proto, 'value', {
      ...value,
      set(next) {
        value.set.call(this, next);
        record(this);
      }
    });
    if (proto === HTMLOutputElement.prototype) continue;
    const { setRangeText, focus } = proto;
    proto.setRangeText = function(...args) {
      setRangeText.apply(this, args);
      record(this);
    };
    proto.focus = function(...args) {
      if (active() && updates(this)) return;
      return focus.apply(this, args);
    };
  }
})()</script>`

export function inlineHeightFromUrl(url: string) {
  const prefix = 'about:blank' + HEIGHT_FRAGMENT
  if (!url.startsWith(prefix)) return
  const value = url.slice(prefix.length)
  if (!/^[1-9]\d{0,3}$/.test(value)) return
  const height = Number(value)
  if (height >= MIN_VISUALIZATION_HEIGHT && height <= OVERFLOW_HEIGHT) return height
}

function relayHeight(token: string) {
  return `<script>(()=>{
    let pending, published, scheduled=false, nextWrite=0;
    const publish=()=>{
      // Preserve the latest size during transitions without exhausting WebKit's
      // history update budget. Ordinary changes can use the initial burst.
      const now=performance.now();
      if(nextWrite>now+3000){
        setTimeout(publish,nextWrite-now-3000);
        return;
      }
      scheduled=false;
      if(pending===published) return;
      history.replaceState(null,'',location.href.split('#')[0]+'${HEIGHT_FRAGMENT}'+pending);
      nextWrite=Math.max(nextWrite,now)+400;
      published=pending;
    };
    addEventListener('message',event=>{
      const data=event.data;
      if(event.source!==document.querySelector('iframe').contentWindow ||
         data?.type!==${JSON.stringify(VISUALIZATION_RESIZE_TYPE)} || data.token!==${JSON.stringify(token)} ||
         !Number.isInteger(data.height) || data.height<${MIN_VISUALIZATION_HEIGHT} || data.height>${OVERFLOW_HEIGHT}) return;
      pending=data.height;
      if(scheduled || pending===published) return;
      scheduled=true;
      requestAnimationFrame(publish);
    });
  })()</script>`
}

export function visualizationDocument(
  fragment: string,
  title: string,
  wide: boolean,
  inlineToken?: string
) {
  const viewport = wide ? 'width=1024' : 'width=device-width,initial-scale=1'
  const observer = inlineToken ? `<script>${visualizationResizeObserver(inlineToken)}</script>` : ''
  const frame = `<!doctype html><html><head><meta charset="utf-8">
    <style>${CODEX_VISUALIZATION_HOST_STYLES}</style>
    ${touchFocus}</head><body>${fragment}${observer}</body></html>`
  return `<!doctype html><html><head><meta charset="utf-8">
    <meta name="viewport" content="${viewport},maximum-scale=5">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'">
    <style>:root{color-scheme:light dark}html,body,iframe{display:block;margin:0;border:0;width:100%;height:100%}</style>
    </head><body>${inlineToken ? relayHeight(inlineToken) : ''}
    <iframe title="${escapeHtmlAttribute(title)}" sandbox="allow-scripts"
    srcdoc="${escapeHtmlAttribute(frame)}"></iframe></body></html>`
}
