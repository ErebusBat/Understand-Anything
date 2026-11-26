import type { TreeSitterPlugin } from "../plugins/tree-sitter-plugin.js";
import { rubyCall, rubyConstant, rubyLiteral, rubyStatements, walkRuby, type RubyAstNode } from "./ast.js";
import type { RubyMethodSymbol } from "./method-calls.js";
import type { RubyDependencyResolver } from "./resolver.js";
import { databasePathKey } from "./config.js";
import type { DependencyFact } from "./types.js";

interface Directory {
  path: string;
  source: string;
  line: number;
  guard: string;
}

function literalPart(node: RubyAstNode): string | null {
  const value = node.type === "string" ? rubyLiteral(node) : null;
  return typeof value === "string" && /^[\w-]+(?:\/[\w-]+)*$/.test(value) ? value : null;
}

function migrationDirectory(node: RubyAstNode | null, dbParam?: string): string | null {
  if (!node) return null;
  const string = literalPart(node);
  if (string) return string;
  const call = rubyCall(node);
  if (call?.method === "to_s" && !call.args.length && !call.block) return migrationDirectory(call.receiver, dbParam);
  const root = rubyCall(call?.receiver);
  if (call?.method !== "join" || !call.args.length || call.block || root?.method !== "root" || root.args.length || root.block
    || rubyConstant(root.receiver)?.replace(/^::/, "") !== "Rails") return null;
  const parts = call.args.map((arg, i) => i === 0 && arg.type === "identifier" && arg.text === dbParam ? "db" : literalPart(arg));
  return parts.every(p => p !== null) ? parts.join("/") : null;
}

function migratorPaths(node: RubyAstNode | null): boolean {
  const call = rubyCall(node);
  return call?.method === "migrations_paths" && !call.args.length && !call.block
    && rubyConstant(call.receiver)?.replace(/^::/, "") === "ActiveRecord::Migrator";
}

function registrationTarget(node: RubyAstNode, applicationConfig = false): RubyAstNode | null {
  if (node.type !== "binary" || node.childForFieldName("operator")?.text !== "<<") return null;
  const left = node.childForFieldName("left");
  return databasePathKey(left, applicationConfig) === "db/migrate" || migratorPaths(left)
    ? node.childForFieldName("right") : null;
}

/** A no-argument initializer call may enter this method with literal keyword
 * defaults. Preserve an environment opt-out when the default enables it. */
function helperGuard(node: RubyAstNode, defaults: Map<string, boolean>): string | null {
  if (node.type !== "if_modifier" || node.childForFieldName("body")?.text !== "return") return null;
  let condition = node.childForFieldName("condition");
  if (condition?.type === "binary" && condition.childForFieldName("operator")?.text === "&&") {
    const right = condition.childForFieldName("right");
    const param = right?.childForFieldName("operand");
    if (right?.type !== "unary" || right.childForFieldName("operator")?.text !== "!"
      || param?.type !== "identifier" || defaults.get(param.text) !== false) return null;
    condition = condition.childForFieldName("left");
  }
  if (condition?.type !== "element_reference" || rubyConstant(condition.childForFieldName("object")) !== "ENV"
    || condition.namedChildren.length !== 2 || condition.namedChildren[1].type !== "string"
    || typeof rubyLiteral(condition.namedChildren[1]) !== "string") return null;
  return "unless " + condition.text;
}

/** Interpret the whole helper or discard it. Locals only survive the literal
 * assignment and the optional idempotency check on that exact path. */
function helperDirectories(file: string, method: RubyAstNode): Directory[] {
  const defaults = new Map<string, boolean>();
  for (const param of rubyStatements(method.childForFieldName("parameters"))) {
    const value = rubyLiteral(param.childForFieldName("value")), name = param.childForFieldName("name");
    if (param.type !== "keyword_parameter" || typeof value !== "boolean" || !name) return [];
    defaults.set(name.text, value);
  }
  let guard = "";
  let body = rubyStatements(method.childForFieldName("body"));
  if (body[0]?.type === "if_modifier") {
    const condition = helperGuard(body[0], defaults);
    if (!condition) return [];
    guard = condition;
    body = body.slice(1);
  }
  let dbParam: string | undefined;
  const loop = rubyCall(body[0]);
  if (loop?.method === "each" && databasePathKey(loop.receiver) === "db" && !loop.args.length && loop.block) {
    const params = rubyStatements(loop.block.childForFieldName("parameters"));
    if (body.length !== 1 || params.length !== 1 || params[0].type !== "identifier") return [];
    dbParam = params[0].text;
    body = rubyStatements(loop.block.childForFieldName("body"));
  }
  let local: string | undefined, boundPath: string | null = null;
  if (body[0]?.type === "assignment") {
    const name = body[0].childForFieldName("left");
    boundPath = migrationDirectory(body[0].childForFieldName("right"), dbParam);
    if (name?.type !== "identifier" || !boundPath) return [];
    local = name.text;
    if (local === dbParam) dbParam = undefined;
    body = body.slice(1);
  }
  let guardedCollection: string | undefined;
  if (body[0]?.type === "unless") {
    const check = rubyCall(body[0].childForFieldName("condition"));
    if (body.length !== 1 || body[0].childForFieldName("alternative") || !local || check?.method !== "include?"
      || check.block || check.args.length !== 1 || check.args[0].type !== "identifier" || check.args[0].text !== local
      || databasePathKey(check.receiver) !== "db/migrate") return [];
    guardedCollection = check.receiver!.text;
    body = rubyStatements(body[0].childForFieldName("consequence"));
  }
  const directories = new Map<string, Directory>();
  for (const node of body) {
    const value = registrationTarget(node);
    if (!value) return [];
    const usesLocal = value.type === "identifier" && value.text === local;
    const path = usesLocal ? boundPath : migrationDirectory(value, dbParam);
    if (!path || guardedCollection && !usesLocal) return [];
    if (!directories.has(path)) directories.set(path, {path, source: file, guard, line: node.startPosition.row + 1});
  }
  if (guardedCollection && !body.some(node => node.childForFieldName("left")?.text === guardedCollection)) return [];
  return [...directories.values()];
}

function findHelperDirectories(root: RubyAstNode, file: string, callee: RubyMethodSymbol): Directory[] {
  let directories: Directory[] = [];
  walkRuby(root, node => {
    if (node.startPosition.row + 1 > callee.line || node.endPosition.row + 1 < callee.line) return false;
    if (["singleton_method", "method"].includes(node.type) && node.startPosition.row + 1 === callee.line
      && node.startPosition.column + 1 === callee.column && node.childForFieldName("name")?.text === callee.name) {
      directories = helperDirectories(file, node);
      return false;
    }
  });
  return directories;
}

function configuredDirectories(file: string, root: RubyAstNode): Directory[] | null {
  const directories: Directory[] = [];
  const application = "config/application.rb";
  const pathKey = (node: RubyAstNode | null) => databasePathKey(node, file === application);
  let changed = false;
  walkRuby(root, node => {
    const call = rubyCall(node);
    if (call?.method === "add" && /^(?:Rails\.application\.)?config\.paths$/.test(call.receiver?.text ?? "")
      && ["db", "db/migrate"].includes(String(rubyLiteral(call.args[0])))) changed = true;
    const key = pathKey(node);
    if (key !== "db" && key !== "db/migrate" && !migratorPaths(node)) return;
    const parent = node.parent;
    if (key === "db" && rubyCall(parent)?.method === "each") return;
    if (key !== "db" && parent?.type === "binary" && parent.childForFieldName("left")?.id === node.id
      && parent.childForFieldName("operator")?.text === "<<") return;
    changed = true;
  });
  if (changed) return null;

  function read(body: RubyAstNode | null, guard = "", dbParam?: string) {
    let previous: RubyAstNode | undefined;
    const statements = rubyStatements(body);
    for (const node of statements) {
      const call = rubyCall(node);
      if (file === application && (node.type === "module" || node.type === "class" &&
        rubyConstant(node.childForFieldName("superclass")?.namedChildren[0])?.replace(/^::/, "") === "Rails::Application")) {
        read(node.childForFieldName("body"), guard);
      } else if (["if", "unless"].includes(node.type)) {
        const condition = node.childForFieldName("condition");
        if (condition && !guard) read(node.childForFieldName("consequence"), node.type + " " + condition.text, dbParam);
      } else if (call?.method === "each" && !call.args.length && pathKey(call.receiver) === "db" && call.block) {
        const params = rubyStatements(call.block.childForFieldName("parameters"));
        if (params.length !== 1 || params[0].type !== "identifier") continue;
        read(call.block.childForFieldName("body"), guard, params[0].text);
      } else {
        let value = registrationTarget(node, file === application);
        if (value) {
          let bindingSite = node;
          if (value?.type === "identifier" && previous?.type === "assignment" && previous.childForFieldName("left")?.text === value.text) {
            value = previous.childForFieldName("right");
            bindingSite = previous;
          }
          // The yielded directory is known before any other loop statement can mutate it.
          const path = migrationDirectory(value, bindingSite.id === statements[0].id ? dbParam : undefined);
          if (path) directories.push({path, source: file, line: node.startPosition.row + 1, guard});
        }
      }
      previous = node;
    }
  }
  read(root);
  return directories;
}

/** The registration site describes migration discovery. It does not imply a
 * migration was executed, or that one migration calls the next by version. */
export function migrationDependencies(resolver: RubyDependencyResolver, plugin: TreeSitterPlugin): Map<string, DependencyFact[]> {
  const {sources} = resolver;
  const result = new Map<string, DependencyFact[]>();
  const application = "config/application.rb";
  const source = sources.get(application);
  if (!source) return result;
  const candidates = [...sources.keys()].filter(path => /(?:^|\/)\d+_[a-z0-9_]+(?:\.[a-z0-9_]+)?\.rb$/.test(path)
    && !path.split("/").some(part => part.startsWith(".")));
  if (!candidates.length) return result;
  const railtie = plugin.withSyntaxTree(application, source, root => {
    const statement = rubyStatements(root).find(node => {
      const call = rubyCall(node);
      return call?.method === "require" && !call.receiver && !call.block && call.args.length === 1
        && call.args[0].type === "string" && ["rails/all", "active_record/railtie"].includes(String(rubyLiteral(call.args[0])));
    });
    return statement ? statement.startPosition.row + 1 : null;
  });
  if (railtie === null) return result;
  const directories: Directory[] = [{path: "db/migrate", source: application, line: railtie, guard: ""}];
  for (const [file, text] of sources) {
    if (!(file === application || file.startsWith("config/initializers/") || file.startsWith("config/environments/"))
      || !/migrat|config\.paths/.test(text)) continue;
    const configured = plugin.withSyntaxTree(file, text, root => configuredDirectories(file, root));
    if (!configured) return result;
    directories.push(...configured);
  }
  const visitedMethods = new Set<string>();
  for (const [file, text] of sources) {
    if (!file.startsWith("config/initializers/") || !file.endsWith(".rb") || resolver.inferenceBlocked) continue;
    const calls = resolver.getMethodCalls(file).filter(call => call.outcome === "resolved" && !call.caller && call.callee
      && call.target && /migrations_paths|db\/migrate/.test(sources.get(call.target) ?? ""));
    if (!calls.length) continue;
    const offsets = plugin.withSyntaxTree(file, text, root => new Set(rubyStatements(root).filter(node => {
      const call = rubyCall(node);
      return call && rubyConstant(call.receiver) && !call.args.length && !call.block;
    }).map(node => node.startIndex)));
    for (const call of calls) {
      const {target, callee} = call;
      if (!target || !callee || !offsets.has(call.offset)) continue;
      const key = JSON.stringify([target, callee.line, callee.column]);
      if (visitedMethods.has(key)) continue;
      visitedMethods.add(key);
      if (resolver.hasUniqueSingletonDefinition(call)) {
        directories.push(...plugin.withSyntaxTree(target, sources.get(target)!, root =>
          findHelperDirectories(root, target, callee)));
      }
    }
  }
  for (const directory of directories) {
    for (const target of candidates) {
      if (!target.startsWith(directory.path + "/")) continue;
      const facts = result.get(directory.source) ?? [];
      facts.push({target, type: "depends_on", kind: "rails_migration", resolution: "inferred", line: directory.line,
        reference: [directory.path, directory.guard].filter(Boolean).join(" ")});
      result.set(directory.source, facts);
    }
  }
  return result;
}
