// `impact --lost`: Declarations the diff leaves unchanged but whose last non-test Reference it removed.
// The base side is the working tree with every diffed file's before text laid over it, so it works for
// a git range, --staged and a stdin diff alike; files outside the diff are the same on both sides.
import { join, sep } from "node:path";
import ts from "typescript";
import type { Range } from "./diff.js";
import { sourceFs, setSourceFs, type DirEntry, type SourceFs } from "./fs.js";
import { matchKey, type FileInput } from "./impact.js";
import type { SemanticProject, SyntacticIndex } from "./project.js";
import type { Declaration } from "./symbols.js";

export interface LostTarget {
  /** Head-side repo-relative file of the Declaration. */
  file: string;
  key: string;
  /** First removed non-test use, `file:line` on the before side. */
  removed: string;
  /** Head-side files declaring the classes and interfaces its class extends or implements: callers through them import those. */
  bases: string[];
}

export interface LostRow {
  symbol: string;
  kind: string;
  at: string;
  removed: string;
  test_refs: number;
}

/** The before side of every diffed file over `base`: deleted files come back, added ones disappear. */
export function overlayFs(base: SourceFs, root: string, files: readonly FileInput[]): SourceFs {
  const texts = new Map<string, string | null>();
  for (const f of files) {
    if (f.status === "renamed" && f.oldPath) {
      texts.set(join(root, f.path), null);
      if (typeof f.beforeText === "string") texts.set(join(root, f.oldPath), f.beforeText);
    } else if (f.beforeText !== undefined) {
      texts.set(join(root, f.path), f.beforeText);
    }
  }
  const has = (abs: string): boolean | undefined => (texts.has(abs) ? texts.get(abs) !== null : undefined);
  return {
    exists: (abs) => has(abs) ?? base.exists(abs),
    isFile: (abs) => has(abs) ?? base.isFile(abs),
    isDirectory: (abs) => base.isDirectory(abs),
    readFile: (abs) => (texts.has(abs) ? texts.get(abs) ?? undefined : base.readFile(abs)),
    readdir(abs) {
      const entries = new Map<string, DirEntry>(base.readdir(abs).map((e) => [e.name, e]));
      const prefix = abs.endsWith(sep) ? abs : abs + sep;
      for (const [file, text] of texts) {
        if (!file.startsWith(prefix) || file.slice(prefix.length).includes(sep)) continue;
        const name = file.slice(prefix.length);
        if (text === null) entries.delete(name);
        else entries.set(name, { name, isFile: true, isDirectory: false });
      }
      return [...entries.values()];
    },
    realpath: (abs) => (has(abs) ? abs : base.realpath(abs)),
    listFiles(listRoot) {
      const listed = base.listFiles(listRoot);
      if (!listed) return listed;
      const set = new Set(listed);
      for (const [file, text] of texts) {
        if (!file.startsWith(listRoot + sep)) continue;
        const rel = file.slice(listRoot.length + 1).split(sep).join("/");
        if (text === null) set.delete(rel);
        else set.add(rel);
      }
      return [...set];
    },
    prefetch: (abs) => base.prefetch(abs),
  };
}

const inRanges = (ranges: readonly Range[], line: number): boolean => ranges.some(([a, b]) => line >= a && line <= b);

/**
 * Before side: every identifier on a removed line that resolves to a Project Declaration, except
 * Declarations removed or changed by the diff (`changed` holds `file#key`). Runs `open` and all base
 * queries under the overlay, then restores the previous fs.
 */
export function lostTargets(
  root: string,
  files: readonly FileInput[],
  changed: ReadonlySet<string>,
  openBase: () => { index: SyntacticIndex; semantic: SemanticProject },
  isTest: (file: string) => boolean,
): LostTarget[] {
  const previous = sourceFs();
  setSourceFs(overlayFs(previous, root, files));
  try {
    const { index, semantic } = openBase();
    // Before-side path -> head-side path, for renamed files.
    const headPath = new Map(files.flatMap((f) => (f.status === "renamed" && f.oldPath ? [[f.oldPath, f.path] as const] : [])));
    const removedIn = new Map(files.map((f) => [f.oldPath ?? f.path, f.before] as const));
    const found = new Map<string, LostTarget>();
    for (const f of files) {
      const beforePath = f.oldPath ?? f.path;
      // Only a removed non-test use can cost a Declaration its last production caller.
      if (f.before.length === 0 || typeof f.beforeText !== "string" || isTest(beforePath)) continue;
      const abs = index.abs(beforePath);
      const sf = semantic.program.getSourceFile(abs);
      if (!sf) continue;
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node)) {
          if (isBindingNode(node)) return;
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          if (inRanges(f.before, line)) resolve(node.getStart(sf), `${beforePath}:${line}`);
          return;
        }
        ts.forEachChild(node, visit);
      };
      const resolve = (pos: number, at: string): void => {
        const def = semantic.definitionAt(abs, pos);
        if (!def || def.line === 0 || def.file.includes("node_modules/")) return;
        const decl = index.declarations(def.absFile).find((d: Declaration) => d.namePos === def.pos);
        if (!decl) return;
        // The Declaration itself sits on removed lines: a removal, reported as a Change.
        if (inRanges(removedIn.get(decl.file) ?? [], decl.nameLine)) return;
        const file = headPath.get(decl.file) ?? decl.file;
        const key = matchKey(decl);
        const id = `${file}#${key}`;
        // Test-file Declarations have no non-test uses to lose.
        if (changed.has(id) || found.has(id) || isTest(file) || at === `${decl.file}:${decl.nameLine}`) return;
        const bases = heritageFiles(semantic, def.absFile, def.pos).map((b) => headPath.get(b) ?? b);
        found.set(id, { file, key, removed: at, bases });
      };
      visit(sf);
    }
    return [...found.values()];
  } finally {
    setSourceFs(previous);
  }
}

/** Files declaring what the class around `pos` extends or implements (one level), repo-relative. */
function heritageFiles(semantic: SemanticProject, abs: string, pos: number): string[] {
  const sf = semantic.program.getSourceFile(abs);
  if (!sf) return [];
  let node: ts.Node | undefined = nodeAt(sf, pos);
  while (node && !ts.isClassLike(node)) node = node.parent;
  if (!node) return [];
  const files = new Set<string>();
  for (const clause of node.heritageClauses ?? []) {
    for (const type of clause.types) {
      const def = semantic.definitionAt(abs, type.expression.getStart(sf));
      if (def && def.line > 0 && !def.file.includes("node_modules/")) files.add(def.file);
    }
  }
  return [...files];
}

function nodeAt(sf: ts.SourceFile, pos: number): ts.Node {
  let node: ts.Node = sf;
  for (;;) {
    const child = node.getChildren(sf).find((c) => c.getStart(sf) <= pos && pos < c.getEnd());
    if (!child) return node;
    node = child;
  }
}

function isBindingNode(node: ts.Node): boolean {
  const p = node.parent;
  return !!p && (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isExportSpecifier(p) || ts.isImportEqualsDeclaration(p));
}

/** An import or re-export binding: it names the Symbol without using it. */
export function isBinding(semantic: SemanticProject, abs: string, line: number, col: number): boolean {
  const sf = semantic.program.getSourceFile(abs);
  if (!sf) return false;
  return isBindingNode(nodeAt(sf, sf.getPositionOfLineAndCharacter(line - 1, col - 1)));
}

/** Head side: targets that still exist and have no non-test use left (direct or via a base member; import bindings are not uses). */
export function lostRows(
  targets: readonly LostTarget[],
  index: SyntacticIndex,
  semantic: SemanticProject,
  isTest: (file: string) => boolean,
): LostRow[] {
  const rows: LostRow[] = [];
  for (const t of targets) {
    const decl = index.declarations(index.abs(t.file)).find((d) => matchKey(d) === t.key);
    if (!decl) continue;
    const split = semantic.referenceSplit(index.abs(t.file), decl.namePos);
    const refs = [...split.direct, ...split.via].filter((e) => !e.isDefinition && !isBinding(semantic, index.abs(e.file), e.line, e.col));
    const tests = refs.filter((e) => isTest(e.file)).length;
    if (refs.length > tests) continue;
    rows.push({ symbol: decl.qualifiedName, kind: decl.kind, at: `${t.file}:${decl.nameLine}`, removed: t.removed, test_refs: tests });
  }
  return rows;
}
