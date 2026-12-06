import DOMPurify from "dompurify";

// Explicit allow-list for HTML originating from other Magister users
// (message bodies, assignment/activity/studiewijzer descriptions).
// No style, no on* event attributes, no script/iframe/object/embed/forms.
const ALLOWED_TAGS = [
  "#text",
  "a",
  "b",
  "blockquote",
  "br",
  "code",
  "del",
  "div",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "img",
  "li",
  "ol",
  "p",
  "pre",
  "s",
  "span",
  "strong",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
];

// `class` is deliberately absent: the app's own Tailwind classes exist in the
// CSS, so a sender could use e.g. `fixed inset-0 z-50` to cover the app with a
// fake login screen. Styling of sanitized HTML is done by the wrapper
// components, never by attributes from the sender.
export const ALLOWED_ATTR = ["href", "src", "alt", "target", "rel"];

// Only these URI schemes may be used in href/src; anything else (javascript:,
// data:, vbscript:, file:, etc.) is stripped by DOMPurify and then double
// checked here.
const ALLOWED_URI_SCHEMES = /^(https?|mailto|tel):/i;

/** Minimal Element surface used by the sanitizer hooks (also testable in node). */
export interface SanitizeNode {
  tagName?: string;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

/**
 * Force safe `rel` values on every surviving link. `target="_blank"` without
 * `noopener` would let the opened page control the Friday tab/window.
 */
export function enforceSafeLinkRel(node: SanitizeNode): void {
  if (node.tagName?.toUpperCase() !== "A") return;
  node.setAttribute("rel", "noopener noreferrer");
}

/**
 * Refuse unknown URI schemes, then harden links. Runs inside DOMPurify's
 * afterSanitizeAttributes hook; exported so the rules stay unit-testable
 * without a browser DOM.
 */
export function sanitizeNodeAttributes(node: SanitizeNode): void {
  const href = node.getAttribute("href");
  if (
    href &&
    /^[a-z][a-z0-9+.-]*:/i.test(href) &&
    !ALLOWED_URI_SCHEMES.test(href)
  ) {
    node.removeAttribute("href");
  }
  enforceSafeLinkRel(node);
  const src = node.getAttribute("src");
  if (
    src &&
    /^[a-z][a-z0-9+.-]*:/i.test(src) &&
    !/^(https?:|data:image\/)/i.test(src)
  ) {
    node.removeAttribute("src");
  }
}

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  sanitizeNodeAttributes(node as unknown as SanitizeNode);
});

// Matches one <img …> tag, including quoted attribute values that contain `>`.
const IMG_TAG = /<img\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
const REMOTE_IMAGE = /^(?:https?:)?\/\//i;

function attrValue(tag: string, name: string): string {
  const match = tag.match(
    new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i"),
  );
  return match ? (match[1] ?? match[2] ?? match[3] ?? "") : "";
}

// Input is DOMPurify output, so `&` is already escaped. Escape only the
// characters that could otherwise become markup in text/attribute context.
function escapeText(value: string): string {
  return value.replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(value: string): string {
  return value
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Never load remote images from untrusted HTML (AI replies, messages,
 * assignment descriptions). Tracking pixels and prompt-injection exfiltration
 * both rely on the renderer fetching an attacker URL; we turn such an image
 * into a plain link instead. Local/relative images and inline `data:image/*`
 * images keep working.
 *
 * Only call this on DOMPurify output (the string is re-emitted as HTML).
 */
export function neutralizeRemoteImages(html: string): string {
  if (!html) return html;
  return html.replace(IMG_TAG, (tag) => {
    const src = attrValue(tag, "src").trim();
    if (!src || !REMOTE_IMAGE.test(src)) return tag;
    const alt = attrValue(tag, "alt").trim();
    const label = alt || src;
    return `<a href="${escapeAttr(src)}" rel="noopener noreferrer">Afbeelding: ${escapeText(label)}</a>`;
  });
}

export function sanitizeHtml(raw: string | null | undefined): string {
  if (!raw) return "";
  const clean = DOMPurify.sanitize(raw, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: false,
  });
  return neutralizeRemoteImages(clean);
}
