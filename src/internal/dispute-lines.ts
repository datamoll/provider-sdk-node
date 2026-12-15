// Line rules shared by the dispute helpers (internal, not exported from the
// package). They must give the same results as the PHP and Python SDKs and as
// Datamoll itself.

import { sha256Hex } from "./sha256.js";

/** Datamoll keeps this many characters of a submitted line (`submitted_preview`). */
const PREVIEW_LIMIT = 140;

/**
 * Whitespace exactly as Datamoll's Python `str.split()` / `str.strip()` see it.
 * JavaScript's `\s` and `trim()` differ: they include U+FEFF and miss
 * U+001C..U+001F and U+0085.
 */
const WHITESPACE_CODE_POINTS = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003,
  0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
];
const WHITESPACE = new Set(WHITESPACE_CODE_POINTS);
const WHITESPACE_CLASS =`[${WHITESPACE_CODE_POINTS.map((code) => `\\u${code.toString(16).padStart(4, "0")}`).join("")}]`;
const WHITESPACE_RUN = new RegExp(`${WHITESPACE_CLASS}+`);
const KEY_NOISE = new RegExp(`${WHITESPACE_CLASS}+|[:|;,]+|-{2,}`, "g");
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const UTF8 = new TextEncoder();

export type DisputeLineMatchStatus = "matched" | "not_in_order" | "ambiguous" | "duplicate_line";

export interface DisputeLineMatch {
  line: string;
  status: DisputeLineMatchStatus;
  matched: string | null;
}

/** Previews and keys of one order's lines, for linesForPreview(). */
export interface DisputeLineIndex {
  preview: Map<string, string[]>;
  key: Map<string, string[]>;
}

/**
 * Comparison key that survives the usual storefront reformatting: spaces, line
 * breaks and the separator between fields (`:`, `|`, `;`, `,`, tab or a run of
 * dashes such as `----`). Letter case is kept: passwords are case sensitive.
 */
export function key(line: string): string {
  // Not well-formed (a lone surrogate): it can only equal itself, and no
  // Datamoll line is like that.
  return isWellFormed(line) ? line.replace(KEY_NOISE, "") : line;
}

/**
 * The `submitted_preview` Datamoll stores for a line: surrounding and repeated
 * whitespace collapsed, cut to 140 characters (code points) with "...".
 */
export function preview(line: string): string {
  const text = line.split(WHITESPACE_RUN).filter((part) => part !== "").join(" ");
  const characters = Array.from(text);
  if (characters.length <= PREVIEW_LIMIT) {
    return text;
  }

  return `${characters.slice(0, PREVIEW_LIMIT - 1).join("")}...`;
}

export function index(orderLines: readonly string[]): DisputeLineIndex {
  const result: DisputeLineIndex = { preview: new Map(), key: new Map() };
  for (const line of orderLines) {
    append(result.preview, preview(line), line);
    append(result.key, key(line), line);
  }

  return result;
}

/**
 * The order lines a stored `submitted_preview` can stand for: the lines with
 * exactly this preview, otherwise those equal to it after key() or, for a
 * preview cut with "...", starting with it.
 */
export function linesForPreview(storedPreview: string, lineIndex: DisputeLineIndex): string[] {
  const exact = lineIndex.preview.get(storedPreview);
  if (exact !== undefined) {
    return exact;
  }
  if (!storedPreview.endsWith("...")) {
    const previewKey = key(storedPreview);

    return previewKey !== "" ? lineIndex.key.get(previewKey) ?? [] : [];
  }

  const prefix = key(storedPreview.slice(0, -3));
  if (prefix === "") {
    return [];
  }
  const lines: string[] = [];
  for (const [lineKey, keyLines] of lineIndex.key) {
    if (lineKey.startsWith(prefix)) {
      lines.push(...keyLines);
    }
  }

  return lines;
}

/**
 * Whether a stored preview can be this line: same text, same key, or a key
 * starting with the key of a preview cut with "...".
 */
export function previewMatches(storedPreview: string, line: string): boolean {
  if (storedPreview === preview(line)) {
    return true;
  }
  if (!storedPreview.endsWith("...")) {
    const previewKey = key(storedPreview);

    return previewKey !== "" && previewKey === key(line);
  }
  const prefix = key(storedPreview.slice(0, -3));

  return prefix !== "" && key(line).startsWith(prefix);
}

/** Matches submitted lines to the exact lines of one Datamoll order. */
export function match(lines: readonly string[], orderLines: readonly string[]): DisputeLineMatch[] {
  const exact = new Set(orderLines);
  const byKey = new Map<string, Set<string>>();
  for (const orderLine of orderLines) {
    const lineKey = key(orderLine);
    const keyLines = byKey.get(lineKey) ?? new Set<string>();
    keyLines.add(orderLine);
    byKey.set(lineKey, keyLines);
  }

  const used = new Set<string>();
  const report: DisputeLineMatch[] = [];
  for (const line of lines) {
    let matched: string | null = null;
    let status: DisputeLineMatchStatus = "not_in_order";
    if (exact.has(line)) {
      matched = line;
    } else {
      const candidates = [...(byKey.get(key(line)) ?? [])];
      if (candidates.length === 1) {
        matched = candidates[0]!;
      } else if (candidates.length > 1) {
        status = "ambiguous";
      }
    }

    if (matched !== null) {
      if (used.has(matched)) {
        status = "duplicate_line";
        matched = null;
      } else {
        used.add(matched);
        status = "matched";
      }
    }

    report.push({ line, status, matched });
  }

  return report;
}

/**
 * Deterministic dispute id for one set of lines of one partner ticket, so a
 * repeated forward replays the same dispute and a different set gets its own:
 * `<ticket>:` and the first 16 hex digits of SHA-256 over the lines sorted in
 * UTF-8 byte order and joined with "\n".
 */
export function disputeId(ticketId: string, lines: readonly string[]): string {
  return `${ticketId}:${sha256Hex(UTF8.encode(sortUtf8(lines).join("\n"))).slice(0, 16)}`;
}

/**
 * Lines in UTF-8 byte order, the order PHP's `sort()` and Python's `sorted()`
 * give. The default `sort()` compares UTF-16 units, which puts characters
 * above U+FFFF before U+E000..U+FFFF.
 */
export function sortUtf8(lines: readonly string[]): string[] {
  return lines
    .map((line) => ({ line, bytes: UTF8.encode(line) }))
    .sort((a, b) => compareBytes(a.bytes, b.bytes))
    .map((entry) => entry.line);
}

/**
 * What one line costs in a dispute request, measured the same way by every
 * Datamoll SDK so that all of them split an order into the same sets (and so
 * derive the same dispute ids): the length of the line as an ASCII-only JSON
 * string, exactly Python's `json.dumps(line, ensure_ascii=True)`, plus one for
 * the separator. It never undercounts what this SDK sends (raw UTF-8 JSON).
 */
export function disputeLineSize(line: string): number {
  let size = 3; // two quotes and the separator
  for (const character of line) {
    const code = character.codePointAt(0) ?? 0;
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
      size += 2; // \" \\ \b \t \n \f \r
    } else if (code >= 0x20 && code <= 0x7e) {
      size += 1;
    } else if (code > 0xffff) {
      size += 12; // a surrogate pair of \uXXXX escapes
    } else {
      size += 6; // \uXXXX: other controls, U+007F and the rest of the BMP
    }
  }

  return size;
}

/** Datamoll's `str.strip()`: whitespace removed from both ends. */
export function stripWhitespace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && WHITESPACE.has(text.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && WHITESPACE.has(text.charCodeAt(end - 1))) {
    end -= 1;
  }

  return text.slice(start, end);
}

/** Nothing but whitespace, as Datamoll sees it: it drops such dispute items. */
export function isBlank(text: string): boolean {
  return stripWhitespace(text) === "";
}

/** No lone surrogate, so the text has a UTF-8 form. */
export function isWellFormed(text: string): boolean {
  return !LONE_SURROGATE.test(text);
}

/** Characters (code points), as Datamoll counts them. */
export function codePointCount(text: string): number {
  let count = 0;
  for (const _ of text) {
    count += 1;
  }

  return count;
}

export function utf8Length(text: string): number {
  return UTF8.encode(text).length;
}

function append(map: Map<string, string[]>, mapKey: string, line: string): void {
  const lines = map.get(mapKey);
  if (lines === undefined) {
    map.set(mapKey, [line]);
  } else {
    lines.push(line);
  }
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const difference = a[i]! - b[i]!;
    if (difference !== 0) {
      return difference;
    }
  }

  return a.length - b.length;
}
