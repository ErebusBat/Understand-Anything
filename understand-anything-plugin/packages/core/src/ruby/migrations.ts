import type { TreeSitterPlugin } from "../plugins/tree-sitter-plugin.js";
import { rubyCall, rubyConstant, rubyLiteral, rubyStatements, walkRuby, type RubyAstNode } from "./ast.js";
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
      } else if (node.type === "binary" && node.childForFieldName("operator")?.text === "<<") {
        const left = node.childForFieldName("left");
        if (pathKey(left) === "db/migrate" || migratorPaths(left)) {
          let value = node.childForFieldName("right");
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
export function migrationDependencies(sources: Map<string, string>, plugin: TreeSitterPlugin): Map<string, DependencyFact[]> {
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
