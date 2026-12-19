import { sourceFs } from "../fs.js";
import { posix, relative, resolve, sep } from "node:path";
import { bool, flag, parseArgs, parseFields } from "../args.js";
import type { CommandContext } from "../context.js";
import { usageError } from "../errors.js";
import { hasGlobMagic, matchesGlob } from "../glob.js";
import { createSyntacticIndex, findRepoRoot, isSourceFile, openProject, SOURCE_EXTENSIONS } from "../project.js";
import { listFiles } from "../walk.js";
import { block, helpBlock, out } from "../render.js";
import type { Declaration } from "../symbols.js";
import { useRef } from "./common.js";

const MAX_ROWS = 300;

export const OUTLINE_HELP = `usage: ts-axi outline <file | glob>... [flags]
flags[5]:
  --exported (alias --exports; exported Declarations only), --fields exported (adds an exported column), -P <tsconfig> (file list for globs), --ref <rev> (the file at a git revision), --json
output:
  one file = file + decls[n]{line,kind,name,signature} (signature empty when it only repeats kind and name; name .m = member m of the nearest row above whose name does not start with a dot); requires[n]{line,name} (several files: {at,name}) = bindings of a one-line const x = require('m') (CommonJS imports), left out of decls; several = decls[n]{at,kind,name,signature} (at = path:line); --exported keeps only exported Declarations, --fields exported adds the column
  class members follow their class as Class.member; at most ${MAX_ROWS} rows
  kind state = a ui-router / ngRoute state as states.<name> (routes.<path>); its callbacks follow as states.<name>.resolve.<key> / states.<name>.onEnter
examples[3]:
  ts-axi outline src/models/user.ts
  ts-axi outline src/models/user.ts --exported
  ts-axi outline "src/services/**"
`;

const COMMAND = "ts-axi outline";

function isSource(path: string): boolean {
  return SOURCE_EXTENSIONS.some((ext) => path.endsWith(ext));
}

export async function outlineCommand(args: string[], ctx: CommandContext): Promise<string> {
  const parsed = parseArgs(
    args,
    [
      { name: "--exported", alias: "--exports", boolean: true },
      { name: "--fields" },
      { name: "-P" },
      { name: "--ref" },
    ],
    COMMAND,
  );
  if (parsed.positionals.length === 0) {
    throw usageError("missing argument", [`usage: ${COMMAND} <file | glob>... [--exported]`]);
  }
  const exportedOnly = bool(parsed, "--exported");
  const showExported = parseFields(flag(parsed, "--fields"), ["exported"]).length > 0;
  const override = flag(parsed, "-P");
  ctx = useRef(ctx, parsed);
  const root = findRepoRoot(ctx.cwd);
  const cwdPrefix = relative(root, resolve(ctx.cwd)).split(sep).join("/");

  const files: string[] = [];
  const globs = parsed.positionals.filter(hasGlobMagic);
  for (const raw of parsed.positionals.filter((p) => !hasGlobMagic(p))) {
    const abs = resolve(ctx.cwd, raw);
    if (!sourceFs().isFile(abs)) {
      const ref = sourceFs().ref;
      throw usageError(ref ? `file not in ${ref.rev}: ${raw}` : `file not found: ${raw}`, ["pass a source file or a quoted glob such as \"src/**/*.ts\""]);
    }
    if (!isSource(abs)) throw usageError(`not a TypeScript/JavaScript source file: ${raw}`);
    files.push(abs);
  }

  // Only globs need the Project's file list; a plain path is parsed alone.
  const index = globs.length > 0
    ? openProject(ctx.cwd, override ? { override } : {}).index
    : createSyntacticIndex(root, { root, tsconfig: null, implicit: true, fileNames: files, options: {} });
  let outsideCount = 0;
  if (globs.length > 0) {
    const rooted = globs.map((g) => (cwdPrefix && !cwdPrefix.startsWith("..") ? posix.join(cwdPrefix, g.replace(/^\.\//, "")) : g));
    const matching = (list: readonly string[]): string[] => list.filter((file) => rooted.some((g) => matchesGlob(index.rel(file), g)));
    const inProject = matching(index.files);
    // Files the tsconfig leaves out parse alone, like a plain path.
    const outside = inProject.length === 0 && files.length === 0 ? matching(listFiles(root, isSourceFile, { maxFiles: 20_000, deadline: Date.now() + 600 }).files) : [];
    outsideCount = outside.length;
    files.push(...inProject, ...outside);
    if (files.length === 0) {
      return out(block({ files: 0, decls: 0 }), helpBlock([`No source file matches ${globs.join(" ")}; paths are relative to the current directory`]));
    }
  }
  const unique = [...new Set(files)];

  const decls: Declaration[] = [];
  const requires: Array<Record<string, string | number>> = [];
  for (const file of unique) {
    const lines = (index.text(file) ?? "").split(/\r?\n/);
    for (const d of index.declarations(file)) {
      // CommonJS bindings are imports; TS imports are not listed either, so they fold into one names row.
      if (d.kind === "variable" && d.parentName === undefined && !(exportedOnly && !d.exported) && REQUIRE_LINE.test(lines[d.line - 1] ?? "")) {
        requires.push(unique.length === 1 ? { line: d.nameLine, name: d.name } : { at: `${d.file}:${d.nameLine}`, name: d.name });
        continue;
      }
      // Interface and enum members stay out of the outline; `def` shows them.
      if (d.parentName !== undefined && (d.kind === "enum-member" || isInterfaceMember(index.declarations(file), d))) continue;
      if (exportedOnly && !d.exported) continue;
      decls.push(d);
    }
  }
  const shown = decls.slice(0, MAX_ROWS);
  const single = unique.length === 1;
  // `.m` = member m of the nearest row above printed in full; anything else (deeper nesting, another file) prints in full.
  let lastFull: string | undefined;
  let lastFile: string | undefined;
  const rows = shown.map((d) => {
    const short = d.parentName !== undefined && d.file === lastFile && d.parentName === lastFull && d.qualifiedName === `${d.parentName}.${d.name}`;
    if (!short) lastFull = d.qualifiedName;
    lastFile = d.file;
    return {
    ...(single ? { line: d.nameLine } : { at: `${d.file}:${d.nameLine}` }),
    kind: d.kind,
    name: short ? `.${d.name}` : d.qualifiedName,
    ...(showExported ? { exported: d.exported } : {}),
    signature: trivialSignature(d) ? "" : d.signature,
    };
  });

  const help: string[] = [];
  if (decls.length > MAX_ROWS) help.push(`Showing ${MAX_ROWS} of ${decls.length} Declarations; pass fewer files or --exported`);
  const pick = shown.find((d) => d.exported && d.parentName === undefined) ?? shown[0];
  if (pick) {
    help.push(`Run \`ts-axi def ${pick.file}:${pick.nameLine}\` for its body (refs for its uses)`);
  }
  return out(
    block({
      ...(single ? { file: index.rel(unique[0]!) } : { files: unique.length }),
      ...(requires.length > 0 ? { requires } : {}),
      decls: rows.length === 0 ? 0 : rows,
      ...(decls.length > MAX_ROWS ? { truncated: true, decls_total: decls.length } : {}),
      ...(outsideCount > 0 ? { note: `${outsideCount} files outside the Project` } : {}),
    }),
    helpBlock(help),
  );
}

const REQUIRE_LINE = /^\s*(?:const|let|var)\s+[^=]+=\s*require\(\s*['"`][^'"`]+['"`]\s*\)[\w.]*\s*;?\s*$/;

/** A signature that only repeats kind and name (`const x`, `class A`, a bare property) says nothing the row does not. */
export function trivialSignature(d: Pick<Declaration, "name" | "signature">): boolean {
  const sig = d.signature.trim();
  return sig === d.name || new RegExp(`^(?:declare )?(?:const|let|var|class|abstract class|function|enum|const enum|namespace|module) ${d.name.replace(/[$.*+?^(){}|[\]\\]/g, "\\$&")}$`).test(sig);
}

function isInterfaceMember(fileDecls: Declaration[], d: Declaration): boolean {
  return fileDecls.some((p) => p.qualifiedName === d.parentName && p.kind === "interface");
}
