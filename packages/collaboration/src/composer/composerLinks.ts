import {
  getRecognizedLink,
  HTTP_PROSE_DELIMITER,
  matchHttpUrls,
  type RecognizedLink,
} from "../markdown/link-preview";
import { COMPOSER_LINK_LABEL_CLASS } from "../markdown/linkPresentation";
import { unescapeMarkdownReference } from "./composerReference";

export interface ComposerLinkPayload {
  url: string;
  label: string;
  iconUrl: string;
  provider: string;
}

export interface ParsedComposerLink extends ComposerLinkPayload {
  start: number;
  end: number;
  source?: string
  boundary?: ComposerLinkBoundary | null
}

export interface ComposerLinkBoundary {
  before: string
  after: string
}

// Keep the punctuation run and whether it still terminates the word. Reading
// one more character catches edits such as a final period becoming ".Next".
export function linkEdge(value: string, at: number, step: -1 | 1, next?: () => string): string {
  let result = ''
  while (value) {
    let end = at
    while (end >= 0 && end < value.length && /\p{P}/u.test(value[end])) {
      if (HTTP_PROSE_DELIMITER.test(value[end])) {
        return step === 1 ? result + value.slice(at, end) : value.slice(end + 1, at + 1) + result
      }
      end += step
    }
    const exhausted = end < 0 || end >= value.length
    if (!exhausted && /\S/.test(value[end])) end += step
    result = step === 1 ? result + value.slice(at, end) : value.slice(end + 1, at + 1) + result
    if (!exhausted || !next) break
    value = next()
    at = step === 1 ? 0 : value.length - 1
  }
  return result
}

export interface ComposerLinkSpan {
  start: number
  end: number
  url: string
  label: string
  boundary: ComposerLinkBoundary | null
  labelStart?: number
  labelEnd?: number
}

// The Markdown parser supplies the exact label bounds, including inline
// syntax. Keep the original delimiters until the user changes the label.
export function draftLinkSpelling(raw: string, span: ComposerLinkSpan) {
  const { url, label, labelStart, labelEnd } = span
  if (raw === url || serializeComposerLink(span) === raw) return null
  // An empty label has no text node. Display the URL at its source position.
  const start = labelStart ?? raw.indexOf(url)
  const end = labelEnd ?? start + url.length
  if (start < 0 || end <= start || end > raw.length) return { open: '', text: raw, close: '', label }
  return { open: raw.slice(0, start), text: raw.slice(start, end), close: raw.slice(end), label }
}

export interface ComposerLinkEditRange {
  start: number;
  end: number;
  inCell?: boolean;
}

// The mark keeps this local ID across prefix edits. Recreate it on import,
// never from clipboard HTML. Only the link's Markdown is saved in the draft.
let linkInstance = 0
export function nextComposerLinkInstance() {
  return String(++linkInstance)
}

export function composerTextLinkAttributes(url: string, offset?: number) {
  return {
    class: 'composer-text-link cursor-pointer',
    role: 'link',
    tabindex: '0',
    'data-testid': 'composer-text-link',
    'data-composer-text-link': offset === undefined ? '' : String(offset),
    'aria-label': url,
  }
}

const MARKDOWN_LINK_REGEX =
  /\[((?:\\.|[^\]\\])*)\]\(([a-z][a-z0-9+.-]*:\/\/[^\s)\]]+)\)/gi;
const MARKDOWN_LINK_LABEL_ESCAPE_REGEX = /[\\`*_[\]<>~]/g;
const MARKDOWN_TABLE_LINK_LABEL_ESCAPE_REGEX = /[\\`*_[\]<>~|]/g;
const UNSAFE_LINK_PROTOCOL_REGEX = /^\s*(?:javascript|data|vbscript):/i;
const RICH_ANCHOR_CONTENT_SELECTOR =
  "strong, b, em, i, s, del, code, pre, br, p, div, ul, ol, li, table, blockquote, h1, h2, h3, h4, h5, h6";

function normalizeLinkLabel(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function hasRichInlineStyle(element: HTMLElement): boolean {
  const fontWeight = element.style.fontWeight.trim().toLowerCase();
  if (fontWeight === "bold" || Number(fontWeight) >= 600) return true;
  if (element.style.fontStyle.trim().toLowerCase() === "italic") return true;
  const textDecoration =
    `${element.style.textDecoration} ${element.style.textDecorationLine}`.toLowerCase();
  return textDecoration.includes("line-through");
}

function hasRichAnchorContent(element: HTMLElement): boolean {
  if (hasRichInlineStyle(element)) return true;
  if (element.querySelector(RICH_ANCHOR_CONTENT_SELECTOR)) return true;
  return Array.from(element.querySelectorAll<HTMLElement>("[style]")).some(
    hasRichInlineStyle,
  );
}

function parseComposerLinkSpan(
  element: HTMLElement,
  url: string,
  recognized: RecognizedLink | undefined,
): ComposerLinkPayload {
  const label = normalizeLinkLabel(
    element.getAttribute("data-composer-link-label") ??
      element.getAttribute("aria-label") ??
      element.querySelector(".composer-mention-label")?.textContent ??
      element.textContent,
  );
  return {
    url: recognized?.url ?? url,
    label: label || recognized?.label || url,
    iconUrl:
      element.querySelector("img")?.getAttribute("src") ||
      recognized?.iconUrl ||
      "",
    provider:
      element.getAttribute("data-composer-link-provider") ||
      recognized?.provider ||
      "",
  };
}

export function parseComposerLinkElement(
  element: HTMLElement,
): ComposerLinkPayload | false {
  const isChipElement = element.hasAttribute("data-composer-link-url");
  const url = (
    element.getAttribute("data-composer-link-url") ??
    element.getAttribute("href") ??
    ""
  ).trim();
  if (!url || UNSAFE_LINK_PROTOCOL_REGEX.test(url)) return false;

  const recognized = getRecognizedLink(url);
  if (element.tagName === "SPAN") {
    return isChipElement
      ? parseComposerLinkSpan(element, url, recognized)
      : false;
  }

  if (!recognized) return false;
  if (!isChipElement && hasRichAnchorContent(element)) {
    return false;
  }

  const visibleLabel =
    normalizeLinkLabel(
      element.querySelector(".composer-mention-label")?.textContent,
    ) || normalizeLinkLabel(element.textContent);
  const rawLabel =
    visibleLabel ||
    (isChipElement
      ? normalizeLinkLabel(
          element.getAttribute("data-composer-link-label") ??
            element.getAttribute("aria-label"),
        )
      : "");
  if (!rawLabel && !isChipElement) return false;

  const label =
    !rawLabel ||
    (recognized.isAbbreviated &&
      (rawLabel === url || rawLabel === recognized.url))
      ? recognized.label
      : rawLabel;

  return {
    url: recognized.url,
    label,
    iconUrl: recognized.iconUrl,
    provider: recognized.provider,
  };
}

export function serializeComposerLink(
  { url, label }: Pick<ComposerLinkPayload, "url" | "label">,
  options?: { inCell?: boolean },
): string {
  if (!label) return url;
  const pattern = options?.inCell
    ? MARKDOWN_TABLE_LINK_LABEL_ESCAPE_REGEX
    : MARKDOWN_LINK_LABEL_ESCAPE_REGEX;
  return `[${label.replace(pattern, "\\$&")}](${url})`;
}

function recognizedToParsed(
  recognized: RecognizedLink,
  start: number,
  end: number,
  label?: string,
): ParsedComposerLink {
  return {
    url: recognized.url,
    label: label ?? recognized.label,
    iconUrl: recognized.iconUrl,
    provider: recognized.provider,
    start,
    end,
  };
}

export function parseComposerLinks(
  value: string,
  spans?: readonly ComposerLinkSpan[]
): ParsedComposerLink[] {
  const links: ParsedComposerLink[] = [];
  // Use the original Markdown boundaries for drafts. Punctuation immediately
  // after a URL belongs to the document, not to its editable link target.
  if (spans) {
    for (const { start, end, url, label, boundary } of spans) {
      // Markdown also reports local files. URL recognizers require a scheme.
      if (!url.includes(':') || UNSAFE_LINK_PROTOCOL_REGEX.test(url)) continue
      const recognized = getRecognizedLink(url)
      if (!recognized) continue
      links.push({
        ...recognizedToParsed(recognized, start, end, value[start] === '[' && label ? label : undefined),
        source: value.slice(start, end),
        boundary,
      })
    }
    return links
  }
  for (const match of value.matchAll(MARKDOWN_LINK_REGEX)) {
    const raw = match[0];
    const label = unescapeMarkdownReference(match[1] ?? "");
    const url = match[2] ?? "";
    const recognized = getRecognizedLink(url);
    if (!recognized) continue;
    const start = match.index ?? 0;
    links.push(
      recognizedToParsed(
        recognized,
        start,
        start + raw.length,
        label || undefined,
      ),
    );
  }
  // Both matchAll iterators yield non-overlapping spans in source order.
  const markdownCount = links.length
  let markdown = 0
  for (const match of matchHttpUrls(value)) {
    const start = match.index ?? 0
    while (markdown < markdownCount && links[markdown].end <= start) markdown++
    if (markdown < markdownCount && links[markdown].start <= start) continue
    // A command's matching quotes belong to the surrounding text, not the chip.
    const quote = value[start - 1]
    const raw = (quote === '"' || quote === "'") && match[0].endsWith(quote)
      ? match[0].slice(0, -1)
      : match[0]
    const recognized = getRecognizedLink(raw);
    if (!recognized) continue;
    links.push(recognizedToParsed(recognized, start, start + raw.length));
  }
  return links.sort((a, b) => a.start - b.start);
}

export function createComposerLinkElement(
  payload: ComposerLinkPayload,
): HTMLSpanElement {
  const element = document.createElement("span");
  element.className = "composer-link-node composer-mention-link";
  element.setAttribute("data-testid", "composer-link-chip");
  element.setAttribute("data-composer-link-url", payload.url);
  element.setAttribute("data-composer-link-provider", payload.provider);
  element.setAttribute("data-composer-link-label", payload.label);
  element.setAttribute("contenteditable", "false");
  element.setAttribute("aria-label", payload.label);
  element.setAttribute("spellcheck", "false");
  element.setAttribute("tabindex", "0");

  const iconSlot = document.createElement("span");
  iconSlot.className = "composer-mention-icon-slot";
  iconSlot.setAttribute("aria-hidden", "true");
  const icon = document.createElement("img");
  icon.className = "composer-mention-icon";
  icon.src = payload.iconUrl;
  icon.alt = "";
  icon.loading = "lazy";
  iconSlot.append(icon);

  const label = document.createElement("span");
  label.className = COMPOSER_LINK_LABEL_CLASS;
  label.textContent = payload.label;

  element.append(iconSlot, label);
  return element;
}
