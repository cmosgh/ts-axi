import { bool, expectPositionals, flag, parseArgs } from "../args.js";
import type { CommandContext } from "../context.js";
import { semanticFor } from "../scope.js";
import { textualScan, textualScanHint } from "./impact.js";
import { block, fenced, helpBlock, isJsonMode, out, setJsonMode } from "../render.js";
import { decode } from "@toon-format/toon";
import { AxiError } from "../errors.js";
import { isOutside, missFallback, missRows, notSearched, outsideReason } from "./miss.js";
import { isFunctionLike, kindFromScriptElement, parseTarget, type Declaration, type SymbolGroup } from "../symbols.js";
import {
  BODY_LINES,
  declarationAt,
  filterSuffix,
  MATCH_ROWS,
  matchRows,
  narrowHints,
  numberedLines,
  open,
  positionStartDir,
  resolveNameTarget,
  resolvePosition,
  suggestions,
  TARGET_FLAGS,
  targetLabel,
  readFilters,
  useRef,
  type Opened,
} from "./common.js";

const MAX_TARGETS = 20;

export const DEF_HELP = `usage: ts-axi def <name | Class.member | path:line[:col]>... [flags]
flags[8]:
  --kind <function|class|method|property|variable|interface|type|enum|enum-member|namespace|state>, --in <dir|glob> (repeatable; restrict to files), --exported, --fuzzy (substring, case-insensitive), --full (whole body; default first ${BODY_LINES} lines), -P <tsconfig>, --ref <rev> (read the code at a git revision; working tree ignored), --json
output:
  1 match = file, line, kind, exported + body fenced with file line numbers (common indent stripped; a gap in the numbers = blank lines)
  several = matches[n]{at,kind,signature} (at = path:line) (at most ${MATCH_ROWS}; matches_total + truncated past that) + the narrowing forms (--in, --kind, Class.member, --exported) with how many each keeps
  not indexed = a function-local Declaration (local_to: Comp) or one in a file the tsconfig leaves out (project: outside (not in tsconfig.json | own tsconfig x | Deno x/deno.json)) shows the same way; several = matches[n]{at,kind,name,where} (at = path:line:col)
  several targets (ts-axi def A B.m file.ts:12, at most ${MAX_TARGETS}; flags apply to all) = defs[n]{n,target,file,line,kind,exported} + body_<n> fences (--json: body inside each row) + unresolved[n]{target,result} for misses and ambiguous names; one merged help
  none = matches: 0 + did_you_mean; when the name still occurs in source files (left-out files too), help gives the refs --grep that lists those textual matches
examples[6]:
  ts-axi def User
  ts-axi def User.save User.load src/db.ts:40
  ts-axi def User.save
  ts-axi def parse --in src/models
  ts-axi def src/services/sync.ts:12
  ts-axi def sav --fuzzy --exported
`;

const COMMAND = "ts-axi def";

/** Several targets in one call: one table of the resolved ones, their bodies as body_<n> fences, the rest under unresolved; help merged. */
async function defMany(args: string[], targets: string[], ctx: CommandContext): Promise<string> {
  if (targets.length > MAX_TARGETS) throw new AxiError(`at most ${MAX_TARGETS} targets per call`, "VALIDATION_ERROR", [`Split the ${targets.length} targets over several calls`]);
  const rest = [...args];
  for (const t of targets) rest.splice(rest.indexOf(t), 1);
  const json = isJsonMode();
  const results: Array<Record<string, unknown>> = [];
  // Each target renders as in --json (body as a string field), so the parts can be regrouped.
  setJsonMode(true);
  try {
    for (const t of targets) {
      try {
        results.push(decode(await defCommand([t, ...rest], ctx), { strict: true }) as Record<string, unknown>);
      } catch (error) {
        if (!(error instanceof AxiError)) throw error;
        results.push({ error: error.message });
      }
    }
  } finally {
    setJsonMode(json);
  }
  const help: string[] = [];
  for (const r of results) for (const h of (r["help"] as string[] | undefined) ?? []) if (!help.includes(h)) help.push(h);
  const warning = results.find((r) => typeof r["warning"] === "string")?.["warning"];
  const resolved = results.map((r, i) => ({ r, target: targets[i]! })).filter(({ r }) => typeof r["body"] === "string");
  const unresolved = results.map((r, i) => ({ r, target: targets[i]! })).filter(({ r }) => typeof r["body"] !== "string");
  const rows = resolved.map(({ r, target }, i) => {
    const { body: _body, help: _help, warning: _warning, ...fields } = r;
    return { n: i + 1, target, ...fields };
  });
  const result = (r: Record<string, unknown>): string =>
    typeof r["error"] === "string" ? r["error"] : Array.isArray(r["matches"]) ? `${(r["matches_total"] as number | undefined) ?? r["matches"].length} matches - run it alone to narrow` : "no match";
  const head = {
    ...(typeof warning === "string" ? { warning } : {}),
    ...(rows.length > 0 ? { defs: rows } : {}),
    ...(unresolved.length > 0 ? { unresolved: unresolved.map(({ r, target }) => ({ target, result: result(r) })) } : {}),
  };
  const shownHelp = help.slice(0, 4);
  if (json) return out(block({ ...head, ...(rows.length > 0 ? { defs: rows.map((row, i) => ({ ...row, body: resolved[i]!.r["body"] })) } : {}) }), helpBlock(shownHelp));
  return out(block(head), ...resolved.map(({ r }, i) => fenced(`body_${i + 1}`, r["body"] as string)), helpBlock(shownHelp));
}

function detail(ctx: Opened, decls: Declaration[], full: boolean, label: string, extra: Record<string, unknown> = {}, at?: string): string {
  const primary = decls.find((d) => d.hasBody) ?? decls[0]!;
  const first = decls[0]!;
  const from = Math.min(...decls.map((d) => d.line));
  const to = Math.max(...decls.map((d) => d.endLine));
  const body = numberedLines(ctx.index.text(ctx.index.abs(primary.file)) ?? "", from, to, full ? undefined : BODY_LINES);
  const position = at ?? `${first.file}:${first.nameLine}`;
  // One hint: agents rarely follow either; callers for functions, refs otherwise.
  const help = [
    isFunctionLike(primary.kind)
      ? `Run \`ts-axi callers ${position}\` for its call sites (refs for every use)`
      : `Run \`ts-axi refs ${position}\` for its references`,
  ];
  if (!full && to - from + 1 > BODY_LINES) help.unshift(`Run \`ts-axi def ${label} --full\` for the whole body`);
  return out(
    block({
      ...(ctx.warning ? { warning: ctx.warning } : {}),
      file: primary.file,
      line: first.nameLine,
      kind: primary.kind,
      exported: primary.exported,
      ...(decls.filter((d) => !d.hasBody).length > 0 ? { overloads: decls.filter((d) => !d.hasBody).length } : {}),
      ...(isOutside(ctx, ctx.index.abs(primary.file)) ? { project: outsideReason(ctx, ctx.index.abs(primary.file)) } : {}),
      // Above the fence, so a reader that cuts the output with head still learns the body is cut.
      ...(!full && to - from + 1 > BODY_LINES ? { truncated: `${BODY_LINES} of ${to - from + 1} lines` } : {}),
      ...extra,
    }),
    fenced("body", body),
    helpBlock(help),
  );
}

export async function defCommand(args: string[], ctx: CommandContext): Promise<string> {
  const parsed = parseArgs(args, [...TARGET_FLAGS, { name: "--full", boolean: true }], COMMAND);
  if (parsed.positionals.length > 1) return defMany(args, parsed.positionals, ctx);
  const [raw] = expectPositionals(parsed, 1, `${COMMAND} <name | Class.member | path:line[:col]>... [flags]`);
  const f = readFilters(parsed);
  const target = parseTarget(raw!, { fuzzy: f.fuzzy });
  const full = bool(parsed, "--full");
  const project = flag(parsed, "-P");
  ctx = useRef(ctx, parsed);
  const opened = open(ctx.cwd, parsed, positionStartDir(ctx.cwd, target));
  const label = targetLabel(target);

  if (target.kind === "position") {
    const started = performance.now();
    const at = resolvePosition(opened.index, ctx.cwd, target);
    if (at.kind === "decl") return detail(opened, [at.decl], full, label);
    if (at.kind === "none") {
      return out(block({ matches: 0, reason: at.reason }), helpBlock([`Run \`ts-axi outline ${at.file}\` to see the Declarations of the file`]));
    }
    if (at.kind === "ambiguous") {
      return out(
        block({ position: label, identifiers: at.candidates }),
        helpBlock(at.candidates.slice(0, 3).map((c) => `Run \`ts-axi def ${at.file}:${c.line}:${c.col}\` for ${c.name}`)),
      );
    }
    // A reference, not a Declaration: ask the checker where it is declared.
    const { semantic } = semanticFor(opened, [at.abs], 0);
    const def = semantic.definitionAt(at.abs, at.pos);
    const decl = def && def.line > 0 ? declarationAt(opened.index, def.absFile, def.pos, kindFromScriptElement(def.kind)) : undefined;
    if (!decl) {
      return out(
        block({ matches: 0, reason: `no Declaration in the Project for '${at.name}' (external or built-in)` }),
        helpBlock([`Run \`ts-axi refs ${label}\` for its uses in the Project`]),
      );
    }
    const group = opened.index.declarations(def!.absFile).filter((d) => d.file === decl.file && d.qualifiedName === decl.qualifiedName);
    return detail(opened, group.length > 0 ? group : [decl], full, label, { elapsed_ms: Math.round(performance.now() - started) });
  }

  const groups: SymbolGroup[] = resolveNameTarget(opened, target, f);
  if (groups.length === 1) {
    // Unfiltered and unique: the name the agent typed resolves the same way for refs/callers and is shorter than path:line.
    const byName = !f.fuzzy && !f.kind && f.in.length === 0 && !f.exported && groups[0]!.decls.every((d) => !d.nameless && !d.injected);
    return detail(opened, groups[0]!.decls, full, label, {}, byName ? label : undefined);
  }
  if (groups.length === 0) {
    const miss = missFallback(opened, target, f);
    if (miss.hits.length === 1) {
      const hit = miss.hits[0]!;
      return detail(opened, [hit.decl], full, hit.at, hit.localTo !== undefined ? { local_to: hit.localTo } : {}, hit.at);
    }
    if (miss.hits.length > 1) {
      return out(
        block({ ...(opened.warning ? { warning: opened.warning } : {}), symbol: label, ...missRows(miss, MATCH_ROWS) }),
        helpBlock(miss.hits.slice(0, 3).map((h) => `Run \`ts-axi def ${h.at}\` for the one ${h.localTo !== undefined ? `in ${h.localTo}` : `in ${h.decl.file}`}`)),
      );
    }
    const suggested = suggestions(opened, target);
    const rows = f.fuzzy ? [] : textualScan(opened, target.member ?? target.name);
    const text = rows.length;
    const outsideCount = rows.filter((r) => isOutside(opened, opened.index.abs(r.file))).length;
    const help = [...(text > 0 ? [textualScanHint(label, text, outsideCount)] : []), ...suggested.slice(0, 2).map((s) => `Run \`ts-axi def ${s}\``)];
    if (!f.fuzzy) help.push(`Run \`ts-axi def ${label} --fuzzy\` for substring matches`);
    if (f.kind || f.in.length > 0 || f.exported) help.push(`Drop --kind / --in / --exported to widen the search`);
    return out(
      block({
        ...(opened.warning ? { warning: opened.warning } : {}),
        matches: 0,
        ...(suggested.length > 0 ? { did_you_mean: suggested } : {}),
        ...notSearched(miss),
      }),
      helpBlock(help),
    );
  }
  return out(
    block({
      ...(opened.warning ? { warning: opened.warning } : {}),
      symbol: label,
      ...matchRows(groups),
    }),
    helpBlock(narrowHints(opened, "def", groups, f, `${label}${filterSuffix(f, project)}`, target)),
  );
}
