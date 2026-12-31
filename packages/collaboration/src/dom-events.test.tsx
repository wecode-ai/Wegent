// @vitest-environment jsdom
import { attachWhenConnected } from './attachWhenConnected'
import { act, useRef, type RefObject } from "react";
import { createPortal } from "react-dom";
import { setupTestRoot } from "./test/setupTestRoot";
import { expect, test, vi } from "vitest";
import {
  createScopedFlagRef,
  useDOMEvent,
  useEscapeKey,
  useIntersectionEvent,
  useMutationEvent,
  useCommitFocusRequest,
  useFocusRequest,
  useOwnedFocusTarget,
  useAutoResizeTextarea,
  useScrollRequest,
  type DomEventOptions,
} from "./dom-events";
import { ProjectChatComposerSurface } from "./composer/ProjectChatComposerSurface";
import { observeReadableScrollRequest } from "./readableScrollRequest";

const view = setupTestRoot();
function Probe({
  listener,
  options,
  target = "document",
}: {
  listener: (event: Event) => void;
  options?: DomEventOptions;
  target?: "window" | "document";
}) {
  useDOMEvent(target, "native-probe", listener, options);
  return null;
}

test("scopes overlapping mounted flags to each workbench and releases the last owner", () => {
  const attribute = "data-test-dialog-open";
  const attach = createScopedFlagRef(attribute, (element) =>
    element.closest<HTMLElement>("[data-workbench]"),
  );
  const render = (first: number, second: boolean) =>
    act(() =>
      view.root.render(
        <>
          <section data-workbench="first" inert>
            {first > 0 && <div key="one" ref={attach} />}
            {first > 1 && <div key="two" ref={attach} />}
          </section>
          <section data-workbench="second">
            {second && <div ref={attach} />}
          </section>
          <div ref={attach} />
        </>,
      ),
    );
  render(2, true);
  const first = view.container.querySelector('[data-workbench="first"]')!;
  const second = view.container.querySelector('[data-workbench="second"]')!;
  expect(first.hasAttribute(attribute)).toBe(true);
  expect(second.hasAttribute(attribute)).toBe(true);
  expect(document.body.hasAttribute(attribute)).toBe(false);

  render(1, true);
  expect(first.hasAttribute(attribute)).toBe(true);
  render(0, true);
  expect(first.hasAttribute(attribute)).toBe(false);
  expect(second.hasAttribute(attribute)).toBe(true);
  render(1, false);
  expect(first.hasAttribute(attribute)).toBe(true);
  expect(second.hasAttribute(attribute)).toBe(false);
  act(() => view.root.render(null));
  expect(first.hasAttribute(attribute)).toBe(false);
  expect(second.hasAttribute(attribute)).toBe(false);
});

test("updated callbacks retain native listener ordering; disabling and unmounting detach them", () => {
  const calls: string[] = [];
  const first = () => calls.push("first"),
    second = () => calls.push("second"),
    external = () => calls.push("external");
  act(() => view.root.render(<Probe listener={first} />));
  document.addEventListener("native-probe", external);
  try {
    act(() => view.root.render(<Probe listener={second} />));
    act(() => document.dispatchEvent(new Event("native-probe")));
    expect(calls).toEqual(["second", "external"]);
    calls.length = 0;
    act(() =>
      view.root.render(<Probe listener={second} options={{ enabled: false }} />),
    );
    act(() => document.dispatchEvent(new Event("native-probe")));
    expect(calls).toEqual(["external"]);
    act(() => view.root.render(null));
    calls.length = 0;
    document.dispatchEvent(new Event("native-probe"));
    expect(calls).toEqual(["external"]);
  } finally {
    document.removeEventListener("native-probe", external);
  }
});

test("native capture and stopImmediatePropagation semantics remain intact", () => {
  const calls: string[] = [];
  function Capture() {
    useDOMEvent("document", "native-probe", () => calls.push("capture"), {
      capture: true,
    });
    useDOMEvent("document", "native-probe", () => calls.push("bubble"));
    return <button data-testid="capture-target">target</button>;
  }
  act(() => view.root.render(<Capture />));
  const button = view.container.querySelector("button")!;
  button.addEventListener("native-probe", () => calls.push("target"));
  act(() => button.dispatchEvent(new Event("native-probe", { bubbles: true })));
  expect(calls).toEqual(["capture", "target", "bubble"]);
  calls.length = 0;
  function Stop() {
    useDOMEvent("document", "native-probe", (event) => {
      calls.push("stop");
      event.stopImmediatePropagation();
    });
    useDOMEvent("document", "native-probe", () => calls.push("later"));
    return null;
  }
  act(() => view.root.render(<Stop />));
  act(() => document.dispatchEvent(new Event("native-probe")));
  expect(calls).toEqual(["stop"]);
});

test("once and AbortSignal are enforced by the native target", () => {
  const listener = vi.fn();
  act(() =>
    view.root.render(<Probe listener={listener} options={{ once: true }} />),
  );
  act(() => {
    document.dispatchEvent(new Event("native-probe"));
    document.dispatchEvent(new Event("native-probe"));
  });
  expect(listener).toHaveBeenCalledTimes(1);
  const controller = new window.AbortController();
  act(() =>
    view.root.render(
      <Probe listener={listener} options={{ signal: controller.signal }} />,
    ),
  );
  controller.abort();
  act(() => document.dispatchEvent(new Event("native-probe")));
  expect(listener).toHaveBeenCalledTimes(1);
});

test("changing event owners detaches the previous target", () => {
  const listener = vi.fn();
  act(() => view.root.render(<Probe listener={listener} />));
  act(() => view.root.render(<Probe listener={listener} target="window" />));
  act(() => document.dispatchEvent(new Event("native-probe")));
  expect(listener).not.toHaveBeenCalled();
  act(() => window.dispatchEvent(new Event("native-probe")));
  expect(listener).toHaveBeenCalledTimes(1);
});

test("composer stays expanded for internal clicks and collapses on outside clicks", () => {
  const onClickCapture = vi.fn();
  act(() =>
    view.root.render(
      <ProjectChatComposerSurface
        formProps={{ onClickCapture }}
        canCollapseInShortPane
      >
        <button type="button" data-testid="composer-action">
          Action
        </button>
      </ProjectChatComposerSurface>,
    ),
  );
  const form = view.container.querySelector(
    '[data-testid="project-chat-composer-form"]',
  )!;
  const action = view.container.querySelector('[data-testid="composer-action"]')!;
  act(() => action.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  expect(form.getAttribute("data-short-expanded")).toBe("true");
  act(() => action.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  expect(form.getAttribute("data-short-expanded")).toBe("true");
  expect(onClickCapture).toHaveBeenCalledTimes(2);
  act(() =>
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true })),
  );
  expect(form.getAttribute("data-short-expanded")).toBe("false");
});

test("visibility sessions resolve mounted root refs and release old observers on callback changes or disabling", () => {
  const sessions: {
    callback: IntersectionObserverCallback;
    options?: IntersectionObserverInit;
    observe: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }[] = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
      constructor(
        callback: IntersectionObserverCallback,
        options?: IntersectionObserverInit,
      ) {
        sessions.push({
          callback,
          options,
          observe: this.observe,
          disconnect: this.disconnect,
        });
      }
    },
  );
  function Visibility({
    listener,
    enabled = true,
  }: {
    listener: IntersectionObserverCallback;
    enabled?: boolean;
  }) {
    const owner = useRef<HTMLDivElement>(null);
    const target = useRef<HTMLSpanElement>(null);
    useIntersectionEvent(target, listener, {
      root: owner,
      enabled,
      rootMargin: "160px",
      threshold: 0.01,
    });
    return (
      <div ref={owner}>
        <span ref={target} />
      </div>
    );
  }
  try {
    const first = vi.fn(),
      second = vi.fn();
    act(() => view.root.render(<Visibility listener={first} />));
    expect(sessions).toHaveLength(1);
    expect(sessions[0].options).toMatchObject({
      root: view.container.firstElementChild,
      rootMargin: "160px",
      threshold: 0.01,
    });
    expect(sessions[0].observe).toHaveBeenCalledWith(
      view.container.querySelector("span"),
    );
    act(() => view.root.render(<Visibility listener={second} />));
    expect(sessions[0].disconnect).toHaveBeenCalledTimes(1);
    const entries = [{ isIntersecting: true }] as IntersectionObserverEntry[];
    sessions[0].callback(entries, {} as IntersectionObserver);
    sessions[1].callback(entries, {} as IntersectionObserver);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    act(() => view.root.render(<Visibility listener={second} enabled={false} />));
    expect(sessions[1].disconnect).toHaveBeenCalledTimes(1);
    expect(sessions).toHaveLength(2);
    act(() => view.root.render(null));
  } finally {
    vi.unstubAllGlobals();
  }
});

test("commit focus requests focus the attached target only when enabled", () => {
  function Target({ enabled }: { enabled: boolean }) {
    const button = useRef<HTMLButtonElement>(null);
    useCommitFocusRequest(button, undefined, { enabled });
    return <button ref={button}>Target</button>;
  }
  act(() => view.root.render(<Target enabled={false} />));
  const button = view.container.querySelector("button")!;
  expect(document.activeElement).not.toBe(button);
  act(() => view.root.render(<Target enabled={true} />));
  expect(document.activeElement).toBe(button);
});

test("focus requests select input text, replace pending frames and cancel on unmount", () => {
  let sequence = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++sequence, callback);
    return sequence;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  function Focus({ request }: { request: number }) {
    const input = useRef<HTMLInputElement>(null);
    useFocusRequest(input, request, { selectAll: true, animationFrame: true });
    return <input ref={input} defaultValue="Find this text" />;
  }
  const flushFrame = () => {
    const entries = [...frames];
    frames.clear();
    act(() => entries.forEach(([, callback]) => callback(0)));
  };
  try {
    act(() => view.root.render(<Focus request={0} />));
    const input = view.container.querySelector("input")!;
    expect(document.activeElement).not.toBe(input);
    flushFrame();
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    act(() => view.root.render(<Focus request={1} />));
    act(() => view.root.render(<Focus request={2} />));
    expect(frames.size).toBe(1);
    flushFrame();
    act(() => view.root.render(<Focus request={3} />));
    act(() => view.root.render(null));
    expect(frames.size).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("scroll requests target the selected descendant and run only when navigation changes", () => {
  const scroll = vi.fn();
  const previous = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scroll;
  function ScrollProbe({ request, label }: { request: string; label: string }) {
    const ref = useRef<HTMLDivElement>(null);
    useScrollRequest(ref, "[data-selected]", request);
    return (
      <div ref={ref}>
        <span data-selected>{label}</span>
      </div>
    );
  }
  try {
    act(() => view.root.render(<ScrollProbe request="one" label="initial" />));
    expect(scroll).toHaveBeenCalledTimes(1);
    act(() => view.root.render(<ScrollProbe request="one" label="refreshed" />));
    expect(scroll).toHaveBeenCalledTimes(1);
    act(() => view.root.render(<ScrollProbe request="two" label="refreshed" />));
    expect(scroll).toHaveBeenCalledTimes(2);
    expect(scroll).toHaveBeenLastCalledWith({
      block: "nearest",
    });
  } finally {
    HTMLElement.prototype.scrollIntoView = previous;
  }
});

test("focus requests select only the requested descendant and never substitute the scope", () => {
  function DescendantFocus({ selector }: { selector: string }) {
    const ref = useRef<HTMLDivElement>(null);
    useFocusRequest(ref, undefined, { selector, preventScroll: true });
    return (
      <div ref={ref} tabIndex={-1}>
        <button data-first>First</button>
        <button data-second>Second</button>
      </div>
    );
  }
  act(() => view.root.render(<DescendantFocus selector="[data-second]" />));
  const first = view.container.querySelector<HTMLButtonElement>("[data-first]")!;
  const second = view.container.querySelector("[data-second]")!;
  expect(document.activeElement).toBe(second);
  first.focus();
  act(() => view.root.render(<DescendantFocus selector="[data-missing]" />));
  expect(document.activeElement).toBe(first);
});

test("coalesces composer sizing to the latest content and cancels detached layout work", () => {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  function Composer({
    value,
    maximum,
  }: {
    value: string;
    maximum: number | null;
  }) {
    const ref = useAutoResizeTextarea(value, maximum);
    return (
      <textarea
        ref={ref as RefObject<HTMLTextAreaElement | null>}
        defaultValue={value}
      />
    );
  }
  try {
    act(() => view.root.render(<Composer value="a" maximum={128} />));
    act(() => view.root.render(<Composer value="ab" maximum={128} />));
    expect(frames.size).toBe(1);
    const textarea = view.container.querySelector("textarea")!;
    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      value: 200,
    });
    act(() => {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((callback) => callback(0));
    });
    expect(textarea.style.height).toBe("128px");
    act(() => view.root.render(<Composer value="ab" maximum={null} />));
    act(() => {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((callback) => callback(0));
    });
    expect(textarea.style.height).toBe("");
    expect(textarea.style.maxHeight).toBe("");
    act(() => view.root.render(<Composer value="abc" maximum={128} />));
    expect(frames.size).toBe(1);
    act(() => view.root.render(null));
    expect(frames.size).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("Escape stays with a focused portal even when its parent registers last", () => {
  const parentClose = vi.fn(),
    childClose = vi.fn();
  function Child() {
    const ref = useRef<HTMLDivElement>(null);
    const button = useRef<HTMLButtonElement>(null);
    useEscapeKey(childClose, true, ref);
    useFocusRequest(button);
    return createPortal(
      <div ref={ref}>
        <button ref={button}>Portal action</button>
      </div>,
      document.body,
    );
  }
  function Parent() {
    const ref = useRef<HTMLDivElement>(null);
    useEscapeKey(parentClose, true, ref);
    return (
      <div ref={ref}>
        <Child />
      </div>
    );
  }
  act(() => view.root.render(<Parent />));
  act(() =>
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  expect(childClose).toHaveBeenCalledOnce();
  expect(parentClose).not.toHaveBeenCalled();
  act(() =>
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  expect(childClose).toHaveBeenCalledTimes(2);
  expect(parentClose).not.toHaveBeenCalled();
});

test("visibility margins measure the mounted root before creating the native observer", () => {
  let observed: IntersectionObserverInit | undefined;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(
        _callback: IntersectionObserverCallback,
        options: IntersectionObserverInit,
      ) {
        observed = options;
      }
      observe() {}
      disconnect() {}
    },
  );
  const margin = vi.fn(
    (owner: Element | Document | null) =>
      (owner instanceof Element ? owner.clientHeight : 0) + "px 0px 0px",
  );
  const listener = vi.fn();
  function Visibility() {
    const owner = useRef<HTMLDivElement>(null);
    const target = useRef<HTMLSpanElement>(null);
    useIntersectionEvent(target, listener, { root: owner, rootMargin: margin });
    return (
      <div
        ref={(node) => {
          owner.current = node;
          if (node)
            Object.defineProperty(node, "clientHeight", { value: 1200 });
        }}
      >
        <span ref={target} />
      </div>
    );
  }
  try {
    act(() => view.root.render(<Visibility />));
    expect(margin).toHaveBeenCalledExactlyOnceWith(view.container.firstElementChild);
    expect(observed).toMatchObject({
      root: view.container.firstElementChild,
      rootMargin: "1200px 0px 0px",
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

function OwnedFocusProbe({
  selector,
  enabled = true,
}: {
  selector?: string | null;
  enabled?: boolean;
}) {
  const ref = useRef<HTMLElement>(null);
  useOwnedFocusTarget(ref, selector, enabled);
  return <section ref={ref} tabIndex={-1} />;
}

test("owned focus resolves a late editable target and detaches DOM observation on unmount", async () => {
  act(() => view.root.render(<OwnedFocusProbe selector="input" />));
  const section = view.container.querySelector("section")!;
  act(() => section.focus());
  const input = document.createElement("input");
  await act(async () => {
    section.append(input);
  });
  expect(document.activeElement).toBe(input);
  act(() => view.root.render(null));
  const late = document.createElement("input");
  const focus = vi.spyOn(late, "focus");
  await act(async () => {
    section.replaceChildren(late);
  });
  expect(focus).not.toHaveBeenCalled();
});

test("owned focus remembers controls before a target request and preserves another deliberate focus", async () => {
  act(() => view.root.render(<OwnedFocusProbe />));
  const section = view.container.querySelector("section")!;
  const initial = document.createElement("input");
  initial.addEventListener("focusin", (event) => event.stopPropagation());
  section.append(initial);
  act(() => initial.focus());
  const next = document.createElement("button");
  section.replaceChildren(next);
  await act(async () => view.root.render(<OwnedFocusProbe selector="button" />));
  expect(document.activeElement).toBe(next);
  const outside = document.createElement("button");
  document.body.append(outside);
  try {
    act(() => outside.focus());
    const replacement = document.createElement("button");
    await act(async () => section.replaceChildren(replacement));
    expect(document.activeElement).toBe(outside);
    await act(async () =>
      view.root.render(<OwnedFocusProbe selector="button" enabled={false} />),
    );
    act(() => section.focus());
    await act(async () =>
      section.replaceChildren(document.createElement("button")),
    );
    expect(document.activeElement).toBe(section);
  } finally {
    outside.remove();
  }
});

test("deferred scroll requests cancel superseded and detached navigation frames", () => {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  const requestFrame = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((callback) => {
      const id = ++nextFrame;
      frames.set(id, callback);
      return id;
    });
  const cancelFrame = vi
    .spyOn(window, "cancelAnimationFrame")
    .mockImplementation((id) => {
      frames.delete(id);
    });
  const scroll = vi.fn(),
    previous = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scroll;
  function DeferredScroll({ request }: { request: { path: string } }) {
    const ref = useRef<HTMLDivElement>(null);
    useScrollRequest(ref, "[data-destination]", request, {
      animationFrame: true,
      block: "start",
      behavior: "instant",
    });
    return (
      <div ref={ref}>
        <span data-destination>{request.path}</span>
      </div>
    );
  }
  try {
    act(() => view.root.render(<DeferredScroll request={{ path: "old" }} />));
    const oldFrame = nextFrame;
    act(() => view.root.render(<DeferredScroll request={{ path: "current" }} />));
    expect(cancelFrame).toHaveBeenCalledWith(oldFrame);
    expect(frames.size).toBe(1);
    for (const [id, callback] of [...frames]) {
      frames.delete(id);
      act(() => callback(0));
    }
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll.mock.contexts[0].textContent).toBe("current");
    expect(scroll).toHaveBeenCalledWith({
      block: "start",
      behavior: "instant",
    });
    act(() => view.root.render(<DeferredScroll request={{ path: "removed" }} />));
    act(() => view.root.render(null));
    expect(frames.size).toBe(0);
    expect(scroll).toHaveBeenCalledTimes(1);
  } finally {
    requestFrame.mockRestore();
    cancelFrame.mockRestore();
    HTMLElement.prototype.scrollIntoView = previous;
  }
});

test("observes target and ancestor mutations while enabled and disconnects on disable or unmount", async () => {
  const observed: string[] = [];
  function Observed({
    enabled,
    hidden,
    label,
  }: {
    enabled: boolean;
    hidden: boolean;
    label: string;
  }) {
    const ref = useRef<HTMLDivElement>(null);
    useMutationEvent(
      ref,
      (records) => {
        for (const record of records) {
          observed.push(`${record.type}:${record.attributeName ?? "child"}`);
        }
      },
      {
        enabled,
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-item"],
        ancestorAttributeFilter: ["inert", "aria-hidden"],
      },
    );
    return (
      <aside aria-hidden={hidden} inert={hidden}>
        <div ref={ref}>
          <button type="button" data-item={label}>
            {label}
          </button>
        </div>
      </aside>
    );
  }

  act(() => view.root.render(<Observed enabled hidden label="one" />));
  act(() => view.root.render(<Observed enabled hidden={false} label="one" />));
  await act(async () => {
    await Promise.resolve();
  });
  expect(
    observed.some(
      (entry) =>
        entry === "attributes:aria-hidden" || entry === "attributes:inert",
    ),
  ).toBe(true);

  observed.length = 0;
  act(() => view.root.render(<Observed enabled hidden={false} label="two" />));
  await act(async () => {
    await Promise.resolve();
  });
  expect(observed).toContain("attributes:data-item");

  observed.length = 0;
  act(() =>
    view.root.render(<Observed enabled={false} hidden={false} label="three" />),
  );
  act(() => view.root.render(<Observed enabled={false} hidden label="four" />));
  await act(async () => {
    await Promise.resolve();
  });
  expect(observed).toEqual([]);

  act(() => view.root.render(<Observed enabled hidden={false} label="five" />));
  act(() => view.root.render(null));
  observed.length = 0;
  view.container.setAttribute("aria-hidden", "true");
  await act(async () => {
    await Promise.resolve();
  });
  expect(observed).toEqual([]);
});

test('keeps the notification anchor readable as preceding content and sticky overlays move', () => {
  const frames: FrameRequestCallback[] = []
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    frames.push(callback)
    return frames.length
  })
  let resizeContent: (element: Element) => void
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private observed = new Set<Element>()
      constructor(callback: ResizeObserverCallback) {
        resizeContent = element => {
          if (this.observed.has(element)) callback([], this)
        }
      }
      observe(element: Element) {
        this.observed.add(element)
      }
      unobserve(element: Element) {
        this.observed.delete(element)
      }
      disconnect() {
        this.observed.clear()
      }
    }
  )
  view.container.style.overflowY = 'auto'
  view.container.innerHTML =
    '<div><aside></aside><div><article data-message></article></div></div><footer></footer>'
  const content = view.container.firstElementChild as HTMLElement
  const footer = view.container.lastElementChild as HTMLElement
  const list = content.lastElementChild as HTMLElement
  const target = list.firstElementChild as HTMLElement
  const question = content.firstElementChild as HTMLElement
  const leadingContext = { current: null as HTMLElement | null }
  view.container.scrollTop = 200
  vi.spyOn(question, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, 345 - view.container.scrollTop, 600, 276)
  )
  const viewport = vi.spyOn(view.container, 'getBoundingClientRect')
  viewport.mockReturnValue(new DOMRect(0, 200, 800, 620))
  let footerTop = 820
  vi.spyOn(footer, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, footerTop, 600, 151)
  )
  let anchorTop = 781
  let anchorHeight = 134
  vi.spyOn(target, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, anchorTop - view.container.scrollTop, 600, anchorHeight)
  )
  const located = vi.fn()
  const stop = observeReadableScrollRequest(
    list,
    { selector: '[data-message]', ready: true, leadingContext, occlusionSelector: 'footer' },
    { located: false, cancelled: false },
    located
  )
  const flushFrame = () => frames.splice(0).forEach(callback => callback(0))
  try {
    flushFrame()
    expect(located).toHaveBeenCalledTimes(1)

    // A late question and its source can share the viewport without hiding the first choice.
    leadingContext.current = question
    resizeContent!(content)
    flushFrame()
    expect(question.getBoundingClientRect().top).toBeGreaterThanOrEqual(200)
    expect(target.getBoundingClientRect().bottom).toBeLessThanOrEqual(820)

    // If the pair no longer fits, the original notification target retains priority.
    anchorTop += 192
    resizeContent!(content)
    flushFrame()
    expect(target.getBoundingClientRect().bottom).toBeLessThanOrEqual(820)
    expect(located).toHaveBeenCalledTimes(1)

    // The question scrolls away. The same footer becomes sticky without a resize.
    viewport.mockReturnValue(new DOMRect(0, 200, 461, 365))
    anchorHeight = 214
    resizeContent!(view.container)
    flushFrame()
    footerTop = 398
    flushFrame()
    expect(target.getBoundingClientRect().top).toBeCloseTo(200)
    expect(located).toHaveBeenCalledTimes(1)
    flushFrame()
    expect(frames).toHaveLength(0)

    view.container.dispatchEvent(new WheelEvent('wheel'))
    const readerScrollTop = view.container.scrollTop
    anchorTop += 192
    resizeContent!(content)
    flushFrame()
    expect(view.container.scrollTop).toBe(readerScrollTop)
  } finally {
    stop()
    vi.unstubAllGlobals()
    requestFrame.mockRestore()
  }
})

test('initializes detached portal content only after connection and cancels stale refs', () => {
  const callbacks: ResizeObserverCallback[] = []
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { callbacks.push(callback) }
    observe() {}
    disconnect() {}
  })
  try {
    const layer = document.createElement('div')
    const destroy = vi.fn()
    const attach = vi.fn(() => destroy)
    const stale = attachWhenConnected(layer, attach)
    stale?.()
    const release = attachWhenConnected(layer, attach)
    expect(attach).not.toHaveBeenCalled()
    view.container.append(layer)
    for (const notify of callbacks) notify([], {} as ResizeObserver)
    expect(attach).toHaveBeenCalledExactlyOnceWith(layer)
    release?.()
    expect(destroy).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllGlobals()
  }
})
