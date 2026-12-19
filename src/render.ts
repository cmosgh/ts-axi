import { decode, encode } from "@toon-format/toon";

export type Obj = Record<string, unknown>;

/** Keys that say the result is cut or scoped: printed before the first list so `| head` keeps them. */
const SIGNALS = new Set(["truncated", "refs_shown", "refs_outside_total", "matches_total", "decls_total", "unresolved_total", "scope", "scope_partial"]);

/** Encode one structured block as TOON; completeness signals move ahead of the first list or nested object. */
export function block(value: Obj): string {
  return encode(signalsFirst(value));
}

export function signalsFirst(value: Obj): Obj {
  const keys = Object.keys(value);
  const firstBulk = keys.findIndex((k) => !SIGNALS.has(k) && typeof value[k] === "object" && value[k] !== null);
  if (firstBulk < 0 || !keys.some((k, i) => i > firstBulk && SIGNALS.has(k))) return value;
  const head = keys.slice(0, firstBulk);
  const signals = keys.slice(firstBulk).filter((k) => SIGNALS.has(k));
  const rest = keys.slice(firstBulk).filter((k) => !SIGNALS.has(k));
  return Object.fromEntries([...head, ...signals, ...rest].map((k) => [k, value[k]]));
}

let jsonMode = false;

/** Global `--json`: set once per run by `main()`; fenced text then becomes a string field. */
export function setJsonMode(on: boolean): void {
  jsonMode = on;
}

export function isJsonMode(): boolean {
  return jsonMode;
}

let hintRef: string | undefined;

/** `--ref` of this run (set once per run, reset by `main()`): follow-up hints carry it. */
export function setHintRef(rev: string | undefined): void {
  hintRef = rev;
}

const REF_HINT = /`(ts-axi (?:def|refs|callers|outline)\b[^`]*)`/g;

/** Append ` --ref <rev>` to every def/refs/callers/outline command in a hint. */
export function withRef(line: string, rev: string | undefined = hintRef): string {
  if (rev === undefined) return line;
  const value = /^[\w./@^~+-]+$/.test(rev) ? rev : `'${rev.replace(/'/g, "'\\''")}'`;
  return line.replace(REF_HINT, (whole, cmd: string) => (/ --ref[ =]/.test(cmd) ? whole : `\`${cmd} --ref ${value}\``));
}

/**
 * Next-step suggestions, one list item per line. `encode()` would inline a
 * primitive array as one comma-joined line; this keeps the payload decodable.
 */
export function helpBlock(lines: readonly string[]): string {
  if (lines.length === 0) return "";
  return `help[${lines.length}]:\n${lines.map((l) => `  - ${listItem(withRef(l))}`).join("\n")}`;
}

/** Quoted only when a decoder would read the bare line differently (`a: b`, `42`). */
function listItem(line: string): string {
  try {
    if ((decode(`x[1]:\n  - ${line}`, { strict: true }) as { x: unknown[] }).x[0] === line) return line;
  } catch {
    // Falls through to quoting.
  }
  return JSON.stringify(line);
}

/**
 * Raw text (source code) between `---` fences after `key:`. Under `--json` it
 * is the string field `key`, so the whole payload still decodes.
 */
export function fenced(key: string, text: string): string {
  const body = text.replace(/\s+$/, "");
  return jsonMode ? encode({ [key]: body }) : `${key}:\n---\n${body}\n---`;
}

/** Rows minus exact repeats (two References on one line print the same row). Order kept. */
export function uniqueRows<T extends Obj>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const key = JSON.stringify(r);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** `{ a: { b: [rest] } }` for keys `[a, b]`; groups keep first-seen order, rows keep theirs. */
export function groupRows(rows: readonly Obj[], keys: readonly string[]): Obj {
  const [key, ...more] = keys;
  const groups = new Map<string, Obj[]>();
  for (const r of rows) {
    const { [key!]: k, ...rest } = r;
    const name = String(k);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(rest);
  }
  return Object.fromEntries([...groups].map(([k, g]) => [k, more.length > 0 ? groupRows(g, more) : g]));
}

/**
 * A row list as `name[n]{...}`, or as `name_by_<keys>` (rows grouped under each key value) when
 * that encodes shorter: a path repeated on many rows is then written once, while a list with one
 * row per file stays flat. Each field name has one fixed shape, so a reader can tell them apart.
 */
export function rowsField(name: string, rows: readonly Obj[], groupings: ReadonlyArray<readonly string[]>): Obj {
  let best: Obj = { [name]: rows };
  let bestLength = encode(best).length;
  for (const keys of groupings) {
    if (rows.length < 2 || !keys.every((k) => k in rows[0]!)) continue;
    const candidate = { [`${name}_by_${keys.join("_")}`]: groupRows(rows, keys) };
    const length = encode(candidate).length;
    if (length < bestLength) {
      best = candidate;
      bestLength = length;
    }
  }
  return best;
}

/** `--json` payload: the TOON output decoded; non-TOON text (help pages) becomes `{ text }`. */
export function toJson(toon: string): string {
  let value: unknown;
  try {
    value = decode(toon, { strict: true });
  } catch {
    value = { text: toon.trimEnd() };
  }
  // Compact: a parser does not need the indent, and it was a third of the bytes.
  return `${JSON.stringify(value)}\n`;
}

/** Join blocks into one stdout payload, skipping empty ones. */
export function out(...blocks: Array<string | false | undefined>): string {
  return blocks.filter((b): b is string => Boolean(b)).join("\n");
}

export function renderErrorOutput(
  message: string,
  code: string,
  suggestions: readonly string[],
): string {
  return out(block({ error: message, code }), helpBlock(suggestions));
}

export interface Truncated {
  text: string;
  truncated: boolean;
  total: number;
}

/** Truncate with a size hint so the agent knows how much it is missing. */
export function truncate(text: string, limit: number): Truncated {
  if (text.length <= limit) {
    return { text, truncated: false, total: text.length };
  }
  return {
    text: `${text.slice(0, limit).trimEnd()}\n... (truncated, ${text.length} chars total)`,
    truncated: true,
    total: text.length,
  };
}

/** Keep the END of a text (logs fail at the bottom). */
export function truncateTail(text: string, limit: number): Truncated {
  if (text.length <= limit) {
    return { text, truncated: false, total: text.length };
  }
  const tail = text.slice(text.length - limit);
  const firstBreak = tail.indexOf("\n");
  const clean = firstBreak === -1 ? tail : tail.slice(firstBreak + 1);
  return {
    text: `... (truncated, showing last ${clean.length} of ${text.length} chars)\n${clean}`,
    truncated: true,
    total: text.length,
  };
}

export function relTime(iso: unknown, now: number = Date.now()): string {
  if (typeof iso !== "string" || iso === "") return "unknown";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "unknown";
  const sec = Math.floor((now - then) / 1000);
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mon = Math.floor(day / 30);
  if (mon < 12) return `${mon}mo ago`;
  return `${Math.floor(mon / 12)}y ago`;
}

export function duration(seconds: unknown): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return "unknown";
  }
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** "N of T total" when the backend knows the total, otherwise an honest bound. */
/** Exact counts stay numbers so TOON renders them unquoted. */
export function countLine(shown: number, total: number | undefined, more: boolean): string | number {
  if (total !== undefined && total >= shown) {
    return total === shown ? shown : `${shown} of ${total} total`;
  }
  return more ? `${shown}+ (more available)` : shown;
}

// --- loose JSON accessors: API payloads are untyped, keep narrowing in one place ---

export function obj(value: unknown): Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Obj)
    : {};
}

export function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function dig(value: unknown, ...path: string[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    current = obj(current)[key];
  }
  return current;
}
