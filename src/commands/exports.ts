import { dirname, resolve, sep } from "node:path";
import ts from "typescript";
import { bool, expectPositionals, flag, flags, intFlag, parseArgs } from "../args.js";
import type { CommandContext } from "../context.js";
import { axiError, usageError } from "../errors.js";
import { sourceFs } from "../fs.js";
import { block, helpBlock, out } from "../render.js";
import { REFS_HOPS, scopeFields, scopeHelp, semanticFor } from "../scope.js";
import { isTestFile } from "../settings.js";
import { kindOf, type Kind } from "../symbols.js";
import { detectWorkspace, type Workspace } from "../workspace.js";
import { open, projectFields, useRef } from "./common.js";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const UNUSED_ROWS = 10;

export const EXPORTS_USAGE = "ts-axi refs --exports <file> [--outside <dir|glob>]... [--members] [flags]";

export const EXPORTS_HELP = `refs --exports: ${EXPORTS_USAGE}
References to every export of a barrel or module file from outside its own project and the --outside dirs.
flags:
  --exports <file> (the barrel; required), --outside <dir> (repeatable; also excluded - the file's own project always is), --members (adds the public members of exported classes, interfaces and enums as Class.member), --tests (lists Test file rows; default a count), --limit <1-${MAX_LIMIT}> (default ${DEFAULT_LIMIT} rows), --test-glob <glob> (repeatable), -P <tsconfig>, --ref <rev>, --json
output:
  exports, project, excluded, exported, refs_total, files, projects
  refs[n]{project,symbol,at,caller} = grouped by the caller's project; caller = enclosing function or method - (top-level) for module code
  module_imports[n]{project,symbol,at} = the export listed in a module's imports or exports array (@Module / @NgModule)
  unused_outside = exports with no reference outside (up to ${UNUSED_ROWS} names)
  test_refs: n in m files = Test file rows (--tests lists them)
  import and export statements are not counted
examples[2]:
  ts-axi refs --exports libs/billing/src/index.ts --outside libs/billing-domain --members
  ts-axi refs --exports libs/billing/src/index.ts --ref origin/main
`;

interface Target {
  symbol: string;
  kind: Kind;
  absFile: string;
  pos: number;
}

interface Hit {
  project: string;
  symbol: string;
  file: string;
  line: number;
  caller: string;
  moduleImport: boolean;
  test: boolean;
}

/** `refs --exports <file>`: References to every export of a module file from outside the given dirs. */
export async function exportsCommand(args: string[], ctx: CommandContext): Promise<string> {
  const command = "ts-axi refs --exports";
  const parsed = parseArgs(
    args,
    [
      { name: "--exports" },
      { name: "--outside", repeatable: true },
      { name: "--members", boolean: true },
      { name: "--tests", boolean: true },
      { name: "--limit" },
      { name: "--test-glob", repeatable: true },
      { name: "-P" },
      { name: "--ref" },
    ],
    command,
  );
  expectPositionals(parsed, 0, EXPORTS_USAGE);
  const rawFile = flag(parsed, "--exports");
  if (!rawFile) throw usageError("--exports needs a file", [EXPORTS_USAGE]);
  const limit = intFlag(parsed, "--limit", DEFAULT_LIMIT, { min: 1, max: MAX_LIMIT });
  const members = bool(parsed, "--members");
  const listTests = bool(parsed, "--tests");
  const started = performance.now();
  ctx = useRef(ctx, parsed);

  const barrel = resolve(ctx.cwd, rawFile);
  if (!sourceFs().exists(barrel)) throw axiError(`file not found: ${rawFile}`, "NOT_FOUND", [`Run \`ts-axi outline ${dirname(rawFile)}\` to list the files there`]);
  const opened = open(ctx.cwd, parsed, dirname(barrel));
  const workspace = opened.index.project.scope?.workspace ?? detectWorkspace(opened.root);
  const own = projectAt(workspace, barrel);
  const excluded = [...(own ? [own.dir] : []), ...flags(parsed, "--outside").map((d) => resolve(ctx.cwd, d))];
  const isExcluded = (abs: string): boolean => excluded.some((d) => abs === d || abs.startsWith(d + sep));

  // The barrel alone resolves the export list; the second program adds the importers of every declaring file.
  const first = semanticFor(opened, [barrel], 0).semantic;
  const exported = exportTargets(first.program, barrel, members);
  if (!exported) throw usageError(`${rawFile} is not a module - it has no import or export`);
  const seeds = [...new Set([barrel, ...exported.targets.map((t) => t.absFile)])];
  // An unscoped Project is already whole: the first program has every importer.
  const { semantic, scope } = opened.index.project.scope ? semanticFor(opened, seeds, REFS_HOPS) : { semantic: first, scope: undefined };
  const program = semantic.program;

  const hits: Hit[] = [];
  const used = new Set<string>();
  for (const t of exported.targets) {
    // Positions are re-resolved in the second program: its source files are new objects.
    for (const ref of semantic.findReferences(t.absFile, t.pos)) {
      if (ref.isDefinition) continue;
      const abs = opened.index.abs(ref.file);
      if (isExcluded(abs)) continue;
      const sf = program.getSourceFile(abs);
      if (!sf) continue;
      const node = nodeAt(sf, sf.getPositionOfLineAndCharacter(ref.line - 1, ref.col - 1));
      if (inImportOrExport(node)) continue;
      used.add(t.symbol.split(".")[0]!);
      hits.push({
        project: projectAt(workspace, abs)?.name ?? "(root)",
        symbol: t.symbol,
        file: ref.file,
        line: ref.line,
        caller: callerOf(node),
        moduleImport: inModuleArray(node),
        test: isTestFile(ref.file, opened.settings),
      });
    }
  }
  const order = (a: Hit, b: Hit): number => a.project.localeCompare(b.project) || a.file.localeCompare(b.file) || a.line - b.line;
  const unique = dedupe(hits).sort(order);
  const tests = unique.filter((h) => h.test);
  const listed = unique.filter((h) => (listTests || !h.test) && !h.moduleImport);
  const modules = unique.filter((h) => h.moduleImport && (listTests || !h.test));
  const counted = listTests ? unique : unique.filter((h) => !h.test);
  const topLevel = [...new Set(exported.targets.filter((t) => !t.symbol.includes(".")).map((t) => t.symbol))];
  const unused = topLevel.filter((name) => !used.has(name));
  const testFiles = new Set(tests.map((h) => h.file));

  const rel = (abs: string): string => opened.index.rel(abs);
  const shown = listed.slice(0, limit);
  const help: string[] = [];
  if (listed.length > limit) help.push(`Showing ${limit} of ${listed.length}; run \`ts-axi refs --exports ${rawFile}${outsideArgs(parsed)} --limit ${Math.min(MAX_LIMIT, listed.length)}\` for more`);
  if (!members && exported.classes > 0) help.push(`Run \`ts-axi refs --exports ${rawFile}${outsideArgs(parsed)} --members\` to add method and property References of the ${exported.classes} exported classes`);
  const callable = new Set(exported.targets.filter((t) => t.kind === "function" || t.kind === "method").map((t) => t.symbol));
  const firstCall = shown.find((h) => callable.has(h.symbol));
  if (firstCall) help.push(`Run \`ts-axi callers ${firstCall.symbol}\` for every call site of that one with its caller`);
  if (!listTests && tests.length > 0) help.push(`Run with --tests to list the ${tests.length} Test file rows`);

  return out(
    block({
      ...projectFields(opened),
      exports: rel(barrel),
      project: own?.name ?? "(none)",
      excluded: excluded.length > 0 ? excluded.map(rel).join("; ") : "(none)",
      exported: members || exported.external > 0
        ? `${topLevel.length}${members ? ` (+${exported.targets.length - topLevel.length} members)` : ""}${exported.external > 0 ? ` - ${exported.external} re-exported from packages not searched` : ""}`
        : topLevel.length,
      refs_total: counted.length,
      files: new Set(counted.map((h) => h.file)).size,
      projects: new Set(counted.map((h) => h.project)).size,
      refs: shown.length === 0 ? 0 : shown.map((h) => ({ project: h.project, symbol: h.symbol, at: `${h.file}:${h.line}`, caller: h.caller })),
      ...(listed.length > limit ? { truncated: `${shown.length} of ${listed.length}` } : {}),
      ...(modules.length > 0 ? { module_imports: modules.map((h) => ({ project: h.project, symbol: h.symbol, at: `${h.file}:${h.line}` })) } : {}),
      ...(unused.length > 0 ? { unused_outside: `${unused.length} (${unused.slice(0, UNUSED_ROWS).join("; ")}${unused.length > UNUSED_ROWS ? "; ..." : ""})` } : {}),
      ...(!listTests && tests.length > 0 ? { test_refs: `${tests.length} in ${testFiles.size} files` } : {}),
      ...scopeFields(scope),
      elapsed_ms: Math.round(performance.now() - started),
    }),
    helpBlock([...help, ...scopeHelp(scope)]),
  );
}

function outsideArgs(parsed: ReturnType<typeof parseArgs>): string {
  return flags(parsed, "--outside").map((d) => ` --outside ${d}`).join("");
}

/** The workspace project whose dir holds `abs` (deepest wins). */
function projectAt(workspace: Workspace, abs: string): { name: string; dir: string } | undefined {
  let best: { name: string; dir: string } | undefined;
  for (const p of workspace.projects) {
    if ((abs === p.dir || abs.startsWith(p.dir + sep)) && (!best || p.dir.length > best.dir.length)) best = { name: p.name, dir: p.dir };
  }
  return best;
}

/** The module's exports (aliases followed to their Declarations) and, with members, their public members. */
function exportTargets(program: ts.Program, file: string, members: boolean): { targets: Target[]; classes: number; external: number } | undefined {
  const sf = program.getSourceFile(file);
  const checker = program.getTypeChecker();
  const moduleSymbol = sf ? checker.getSymbolAtLocation(sf) : undefined;
  if (!moduleSymbol) return undefined;
  const targets: Target[] = [];
  let classes = 0;
  let external = 0;
  for (const exp of checker.getExportsOfModule(moduleSymbol)) {
    const symbol = exp.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exp) : exp;
    const decl = symbol.declarations?.find((d) => kindOf(d) !== undefined) ?? symbol.declarations?.[0];
    if (!decl) continue;
    const declFile = decl.getSourceFile();
    if (declFile.fileName.split(/[\\/]/).includes("node_modules") || declFile.isDeclarationFile) {
      external++;
      continue;
    }
    const name = ts.getNameOfDeclaration(decl);
    const kind = kindOf(decl) ?? "variable";
    targets.push({ symbol: exp.name, kind, absFile: declFile.fileName, pos: (name ?? decl).getStart(declFile) });
    if (kind === "class") classes++;
    if (!members) continue;
    for (const member of memberDeclarations(decl)) {
      const memberName = ts.getNameOfDeclaration(member);
      if (!memberName || !(ts.isIdentifier(memberName) || ts.isStringLiteral(memberName))) continue;
      targets.push({ symbol: `${exp.name}.${memberName.text}`, kind: kindOf(member) ?? "property", absFile: declFile.fileName, pos: memberName.getStart(declFile) });
    }
  }
  return { targets, classes, external };
}

function memberDeclarations(decl: ts.Declaration): ts.Declaration[] {
  const list: readonly ts.Node[] =
    ts.isClassDeclaration(decl) || ts.isInterfaceDeclaration(decl) ? decl.members : ts.isEnumDeclaration(decl) ? decl.members : [];
  return list.filter((m): m is ts.Declaration => {
    if (ts.isConstructorDeclaration(m) || ts.isClassStaticBlockDeclaration(m) || ts.isIndexSignatureDeclaration(m)) return false;
    const mods = ts.canHaveModifiers(m) ? ts.getModifiers(m) : undefined;
    if (mods?.some((x) => x.kind === ts.SyntaxKind.PrivateKeyword || x.kind === ts.SyntaxKind.ProtectedKeyword)) return false;
    const name = ts.getNameOfDeclaration(m as ts.Declaration);
    return name !== undefined && !ts.isPrivateIdentifier(name);
  });
}

/** One row per symbol and file:line (a line using a name twice is one use). */
function dedupe(hits: Hit[]): Hit[] {
  const seen = new Map<string, Hit>();
  for (const h of hits) {
    const key = `${h.symbol}@${h.file}:${h.line}`;
    if (!seen.has(key)) seen.set(key, h);
  }
  return [...seen.values()];
}

/** Deepest node whose span holds `pos`. */
function nodeAt(sf: ts.SourceFile, pos: number): ts.Node {
  let node: ts.Node = sf;
  for (;;) {
    const child: ts.Node | undefined = ts.forEachChild(node, (c) => (c.getStart(sf) <= pos && pos < c.end ? c : undefined));
    if (!child) return node;
    node = child;
  }
}

function inImportOrExport(node: ts.Node): boolean {
  for (let n: ts.Node | undefined = node; n; n = n.parent) {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isImportEqualsDeclaration(n) || ts.isExportAssignment(n)) return true;
    if (ts.isStatement(n)) return false;
  }
  return false;
}

/** Inside the `imports` / `exports` array of an object literal passed to a decorator (`@Module({ imports: [X] })`). */
function inModuleArray(node: ts.Node): boolean {
  for (let n: ts.Node | undefined = node; n; n = n.parent) {
    if (ts.isArrayLiteralExpression(n) && n.parent && ts.isPropertyAssignment(n.parent)) {
      const key = n.parent.name.getText();
      if (key !== "imports" && key !== "exports") return false;
      for (let d: ts.Node | undefined = n.parent; d; d = d.parent) {
        if (ts.isDecorator(d)) return true;
        if (ts.isStatement(d)) return false;
      }
      return false;
    }
    if (ts.isStatement(n) || ts.isFunctionLike(n)) return false;
  }
  return false;
}

/** Enclosing function or method as `Class.method`; `(top-level)` for module code. */
function callerOf(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isMethodDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n) || ts.isConstructorDeclaration(n) || ts.isPropertyDeclaration(n)) {
      const owner = n.parent && (ts.isClassLike(n.parent) || ts.isObjectLiteralExpression(n.parent)) ? nameOf(n.parent) : undefined;
      const member = ts.isConstructorDeclaration(n) ? "constructor" : (n.name?.getText() ?? "(anonymous)");
      return owner ? `${owner}.${member}` : member;
    }
    if (ts.isFunctionDeclaration(n)) return n.name?.text ?? "(anonymous)";
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && n.parent) {
      const named = nameOf(n.parent);
      if (named) return named;
    }
    if (ts.isClassLike(n)) return nameOf(n) ?? "(anonymous class)";
  }
  return "(top-level)";
}

function nameOf(node: ts.Node): string | undefined {
  if ((ts.isClassLike(node) || ts.isFunctionDeclaration(node)) && node.name) return node.name.text;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) return node.name.text;
  if (ts.isPropertyAssignment(node)) return node.name.getText();
  return undefined;
}
