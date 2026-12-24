import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// What a log pop-out calls in the backend, found by following its code from
// LogWindowShell: the backend refuses it every other command
// (`POPOUT_COMMANDS` in write_guard.rs). A command the pop-out starts to use
// without being listed there would fail for the user; one listed and no longer
// used is a permission too many. Both fail here.

const LIB = __dirname;
const TAURI = resolve(LIB, "tauri.ts");
const GUARD = resolve(LIB, "../../src-tauri/src/commands/write_guard.rs");

interface Imported {
  file: string;
  name: string;
}
interface Module {
  imports: Map<string, Imported>;
  /** The names each top-level declaration uses. */
  declarations: Map<string, Set<string>>;
  /** What runs, or is drawn, as soon as the module loads: a component's whole script. */
  top: Set<string>;
}

function fileOf(from: string, specifier: string): string | null {
  const base = specifier.startsWith("#lib/")
    ? resolve(LIB, specifier.slice("#lib/".length))
    : specifier.startsWith(".")
      ? resolve(dirname(from), specifier)
      : null;
  if (base === null) return null;
  const found = ["", ".ts", ".svelte.ts", ".svelte", "/index.ts"]
    .map((end) => base + end)
    .find((path) => existsSync(path) && statSync(path).isFile());
  if (found === undefined) throw new Error(`${specifier}, imported by ${from}, was not found`);
  return found;
}

const modules = new Map<string, Module>();

function read(file: string): Module {
  const known = modules.get(file);
  if (known) return known;
  const component = file.endsWith(".svelte");
  const text = readFileSync(file, "utf8");
  const code = component ? [...text.matchAll(/<script[^>]*>([\s\S]*?)<\/script[^>]*>/gi)].map((m) => m[1]).join("\n") : text;
  const source = ts.createSourceFile(`${file}.ts`, code, ts.ScriptTarget.Latest, true);
  const module: Module = { imports: new Map(), declarations: new Map(), top: new Set() };
  modules.set(file, module);

  const identifiers = (node: ts.Node): Set<string> => {
    const names = new Set<string>();
    const visit = (n: ts.Node) => {
      if (ts.isIdentifier(n)) names.add(n.text);
      if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        throw new Error(`${file}: a dynamic import is not followed by this test`);
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return names;
  };

  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
      throw new Error(`${file}: a re-export is not followed by this test`);
    }
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      const target = fileOf(file, (statement.moduleSpecifier as ts.StringLiteral).text);
      if (target === null || !clause || clause.isTypeOnly) continue;
      if (clause.name) module.imports.set(clause.name.text, { file: target, name: "default" });
      const named = clause.namedBindings;
      if (named && ts.isNamespaceImport(named)) {
        throw new Error(`${file}: a namespace import is not followed by this test`);
      }
      for (const element of named?.elements ?? []) {
        if (element.isTypeOnly) continue;
        module.imports.set(element.name.text, { file: target, name: (element.propertyName ?? element.name).text });
      }
      continue;
    }
    const used = identifiers(statement);
    if (ts.isVariableStatement(statement)) {
      for (const { name } of statement.declarationList.declarations) {
        for (const declared of identifiers(name)) module.declarations.set(declared, used);
      }
    } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
      module.declarations.set(statement.name.text, used);
    } else if (!ts.isInterfaceDeclaration(statement) && !ts.isTypeAliasDeclaration(statement)) {
      for (const name of used) module.top.add(name);
    }
  }
  if (component) {
    // The markup uses what the script imports: all of it counts.
    for (const name of module.imports.keys()) module.top.add(name);
    for (const used of module.declarations.values()) for (const name of used) module.top.add(name);
  }
  return module;
}

/** The functions of tauri.ts that `entry` can reach, each with the file that uses it. */
function reached(entry: string): Map<string, string> {
  const found = new Map<string, string>();
  const seen = new Set<string>();
  const loaded = new Set<string>();
  const follow = (file: string, name: string, from: string) => {
    if (file === TAURI) {
      found.set(name, relative(LIB, from));
      return;
    }
    const module = read(file);
    if (!loaded.has(file)) {
      loaded.add(file);
      for (const used of module.top) use(file, module, used);
    }
    if (seen.has(`${file} ${name}`)) return;
    seen.add(`${file} ${name}`);
    for (const used of module.declarations.get(name) ?? []) use(file, module, used);
  };
  const use = (file: string, module: Module, name: string) => {
    const imported = module.imports.get(name);
    if (imported) follow(imported.file, imported.name, file);
    else if (module.declarations.has(name)) follow(file, name, file);
  };
  follow(entry, "default", entry);
  return found;
}

/** The command each function of tauri.ts invokes. */
function commandOf(name: string): string | null {
  const source = ts.createSourceFile(TAURI, readFileSync(TAURI, "utf8"), ts.ScriptTarget.Latest, true);
  const declaration = source.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === name);
  return declaration?.getText().match(/invoke(?:<[\s\S]*?>)?\(\s*"([a-z_]+)"/)?.[1] ?? null;
}

const allowed = [
  ...(readFileSync(GUARD, "utf8").match(/POPOUT_COMMANDS: &\[&str\] = &\[([\s\S]*?)\];/)?.[1] ?? "").matchAll(
    /^\s*"([a-z_]+)"/gm,
  ),
].map((m) => m[1]);

describe("a log pop-out's commands", () => {
  const functions = reached(resolve(LIB, "components/logpanel/LogWindowShell.svelte"));

  it("are all found in tauri.ts", () => {
    const unknown = [...functions.keys()].filter((name) => /^[a-z]/.test(name) && commandOf(name) === null);
    expect(unknown).toEqual([]);
  });

  it("are the ones the backend lets it call, no more and no less", () => {
    const used = [...functions]
      .map(([name, file]) => ({ command: commandOf(name), file }))
      .filter((c) => c.command !== null);
    const missing = used.filter((c) => !allowed.includes(c.command ?? ""));
    expect(missing, "used by a pop-out and refused to it: add it to POPOUT_COMMANDS in write_guard.rs").toEqual([]);
    const unused = allowed.filter((command) => !used.some((c) => c.command === command));
    expect(unused, "in POPOUT_COMMANDS and not used by a pop-out").toEqual([]);
  });
});
