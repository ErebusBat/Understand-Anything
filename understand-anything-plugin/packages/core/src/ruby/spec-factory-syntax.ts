import { posix } from "node:path";
import { rubyCall, rubyConstant, rubyLiteral, rubyStatements, walkRuby, type RubyAstNode } from "./ast.js";
import { blockOwner, inExampleGroup } from "./rspec-groups.js";
import { collectRubyFileLoads } from "./file-loads.js";

const standardHelper = /^spec\/(?:rails|spec)_helper\.rb$/;
const instanceBlocks = new Set(["let", "let!", "subject", "subject!", "it", "specify", "example", "before", "after", "around"]);
const helperDeclarations = new Set(["let", "let!", "subject", "subject!", "set", "define_method", "alias_method", "attr_reader", "attr_accessor"]);

/** Only a block known to run with the example instance as self can use
 * FactoryBot's instance helpers. Unknown nested blocks can change self. */
export function exampleForBuilder(node: RubyAstNode): RubyAstNode | null {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (["class", "module", "singleton_class", "method", "singleton_method", "lambda"].includes(parent.type)) return null;
    if (parent.type === "block" || parent.type === "do_block") {
      const owner = parent.parent;
      const call = rubyCall(owner);
      const set = call?.method === "set" && call.args.length === 1 && call.args[0].type === "simple_symbol"
        && !call.block?.childForFieldName("parameters");
      return call && !call.receiver && (instanceBlocks.has(call.method) || set) ? owner : null;
    }
  }
  return null;
}

/** A nested RSpec example group owns its memoized helpers, including when
 * declared by a shared example. Including the shared example in another file
 * cannot install a child group's helper on the including parent group. */
function nestedExampleHelper(node: RubyAstNode): boolean {
  const declaration = rubyCall(node);
  if (!declaration || declaration.receiver || !["let", "let!", "subject", "subject!"].includes(declaration.method)) return false;
  const group = rubyCall(blockOwner(node));
  return !!group && ["describe", "context"].includes(group.method) && inExampleGroup(node);
}

type HelperLoads = {direct: Set<string>; supportGlob: boolean};
export class SpecFactorySyntax {
  private readonly defaultHelpers = new Set<string>();
  private readonly wiring = new Set<string>();
  private readonly loads = new Map<string, HelperLoads>();
  private readonly localShadows = new Map<string, Set<string>>();
  private readonly supportShadows = new Set<string>();

  private bundledSet = false;
  private loadsTestGroup = false;
  private readonly setHelpers = new Set<string>();
  private readonly environmentHelpers = new Set<string>();

  indexSetBundle(path: string, root: RubyAstNode): void {
    if (path === "Gemfile") {
      const autoRequired = (node: RubyAstNode) => {
        const gem = rubyCall(node);
        return gem?.method === "gem" && !gem.receiver && !gem.block && rubyLiteral(gem.args[0]) === "rspec-set"
          && gem.args.every(arg => arg.type === "string" && typeof rubyLiteral(arg) === "string");
      };
      for (const node of rubyStatements(root)) {
        if (autoRequired(node)) this.bundledSet = true;
        const group = rubyCall(node);
        if (group?.method === "group" && !group.receiver && group.block && group.args.every(a => a.type === "simple_symbol")
          && group.args.some(a => ["test", "default"].includes(String(rubyLiteral(a))))
          && rubyStatements(group.block.childForFieldName("body")).some(autoRequired)) this.bundledSet = true;
      }
    } else if (path === "config/application.rb") {
      this.loadsTestGroup = rubyStatements(root).some(node => {
        const call = rubyCall(node);
        return call?.method === "require" && rubyConstant(call.receiver)?.replace(/^::/, "") === "Bundler" && !call.block
          && call.args.some(arg => {
            const env = rubyCall(arg);
            return env && ["env", "groups"].includes(env.method) && !env.args.length && !env.block
              && rubyConstant(env.receiver)?.replace(/^::/, "") === "Rails";
          });
      });
    }
  }

  setAvailable(path: string, hasRailsRoot: boolean): boolean {
    if (this.supportShadows.has("set") || this.localShadows.get(path)?.has("set")) return false;
    const loaded = (helper: string) => path === helper || this.loadsHelper(path, helper, hasRailsRoot);
    return [...this.setHelpers].some(loaded) || hasRailsRoot && this.bundledSet && this.loadsTestGroup
      && [...this.environmentHelpers].some(loaded);
  }

  /** RSpec evaluates ERB in option files. Restrict this pass to complete,
   * common literal option lines; custom options can change the load path. */
  readDefaultOptions(content: string): void {
    if (content.includes("<%")) return;
    const helpers: string[] = [];
    for (const raw of content.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const required = line.match(/^(?:--require(?:\s+|=)|-r\s*)(spec_helper|rails_helper)(?:\.rb)?$/);
      if (required) helpers.push("spec/" + required[1] + ".rb");
      else if (!/^(?:--(?:color|no-color|profile|fail-fast|warnings)|--(?:tag|format|order)\s+[~\w:.-]+)$/.test(line)) return;
    }
    for (const helper of helpers) this.defaultHelpers.add(helper);
  }

  indexLoads(path: string, root: RubyAstNode): void {
    const direct = new Set<string>();
    // Require the helper before the example groups can use its DSL. A require
    // inside a method or an arbitrary later block cannot establish that.
    for (const statement of rubyStatements(root)) {
      const call = rubyCall(statement);
      if (!call || call.receiver || call.block || !["require", "require_relative"].includes(call.method)) break;
      const name = rubyLiteral(call.args[0]);
      if (call.args.length !== 1 || call.args[0].type !== "string" || typeof name !== "string" || !/^[\w./-]+$/.test(name)) continue;
      if (name === "rspec-set" && call.method === "require") this.setHelpers.add(path);
      const rubyPath = name.endsWith(".rb") ? name : name + ".rb";
      const target = call.method === "require_relative" ? posix.join(posix.dirname(path), rubyPath) : "spec/" + rubyPath;
      if (target.startsWith("spec/")) direct.add(target);
    }
    let supportGlob = false;
    if (standardHelper.test(path)) {
      for (const statement of rubyStatements(root)) {
        const call = rubyCall(statement);
        if (call?.method !== "require" || call.receiver || call.block || call.args.length !== 1) continue;
        if (call.args[0].type === "string" && rubyLiteral(call.args[0]) === "rspec-set") this.setHelpers.add(path);
        if (collectRubyFileLoads(statement, path, ".").some(load => load.kind === "computed"
          && /^config\/environment(?:\.rb)?$/.test(load.source))) this.environmentHelpers.add(path);
      }
      const globLines = new Set(collectRubyFileLoads(root, path, ".")
        .filter(load => load.kind === "require_glob" && load.source === "spec/support/**/*.rb")
        .map(load => "line" in load ? load.line : 0));
      if (globLines.size) {
        walkRuby(root, node => {
          // A helper can define utilities or environment-specific setup that
          // never registers support in this suite. Keep those globs uncertain.
          if (["method", "singleton_method", "class", "module", "if", "unless", "if_modifier", "unless_modifier", "case"].includes(node.type)) return false;
          if (globLines.has(node.startPosition.row + 1) && rubyCall(node)?.method === "require") supportGlob = true;
        });
      }
    }
    if (direct.size || supportGlob) this.loads.set(path, {direct, supportGlob});
  }

  private indexShadow(path: string, name: string, node: RubyAstNode): void {
    const shadows = this.localShadows.get(path) ?? new Set<string>();
    shadows.add(name);
    this.localShadows.set(path, shadows);
    if ((path.startsWith("spec/support/") || standardHelper.test(path)) && !nestedExampleHelper(node)) this.supportShadows.add(name);
  }

  inspect(path: string, node: RubyAstNode, builders: Set<string>): void {
    let names: unknown[] = [];
    if (node.type === "method" || node.type === "singleton_method") names = [node.childForFieldName("name")?.text];
    if (node.type === "alias") names = [node.namedChildren[0]?.text.replace(/^:/, "")];
    const call = rubyCall(node);
    if (call && helperDeclarations.has(call.method)) {
      names = (call.method.startsWith("attr_") ? call.args : call.args.slice(0, 1)).map(rubyLiteral);
    }
    for (const name of names) if (typeof name === "string" && (builders.has(name) || name === "set")) this.indexShadow(path, name, node);
    if (call?.method !== "configure" || rubyConstant(call.receiver)?.replace(/^::/, "") !== "RSpec"
      || node.parent?.type !== "program" || !call.block || call.args.length) return;
    const params = rubyStatements(call.block.childForFieldName("parameters"));
    if (params.length !== 1 || params[0].type !== "identifier") return;
    const config = params[0].text;
    for (const statement of rubyStatements(call.block.childForFieldName("body"))) {
      const setting = rubyCall(statement);
      if (setting?.receiver?.type === "identifier" && setting.receiver.text === config
        && setting.method === "include" && !setting.block && setting.args.length === 1
        && rubyConstant(setting.args[0])?.replace(/^::/, "") === "FactoryBot::Syntax::Methods") {
        this.wiring.add(path);
        return;
      }
      // Traverse past ordinary configuration settings and registered hooks.
      // A different statement could exit the block or rebind its parameter.
      const receiver = (statement.type === "assignment" ? rubyCall(statement.childForFieldName("left")) : setting)?.receiver;
      if (receiver?.type !== "identifier" || receiver.text !== config) return;
      let unsafe = false;
      walkRuby(statement, child => {
        if (["assignment", "operator_assignment"].includes(child.type)
          && child.childForFieldName("left")?.text === config) unsafe = true;
        if (["return", "break", "next", "redo", "retry"].includes(child.type)) {
          // A registered hook has its own control flow.
          for (let scope = child.parent; scope && scope.id !== statement.id; scope = scope.parent) {
            if (scope.type === "block" || scope.type === "do_block") return;
          }
          unsafe = true;
        }
      });
      if (unsafe) return;
    }
  }

  available(path: string, method: string, hasRailsRoot: boolean): boolean {
    if (!this.wiring.size || this.supportShadows.has(method) || this.localShadows.get(path)?.has(method)) return false;
    return [...this.wiring].some(include => this.loadsHelper(path, include, hasRailsRoot));
  }

  loadsHelper(path: string, include: string, hasRailsRoot: boolean): boolean {
    const direct = this.loads.get(path)?.direct ?? [];
    const defaults = path.endsWith("_spec.rb") ? this.defaultHelpers : [];
    for (const target of [...direct, ...defaults]) {
      if (include === target) return true;
      if (!standardHelper.test(target)) continue;
      const helper = this.loads.get(target);
      if (helper?.direct.has(include) || hasRailsRoot && helper?.supportGlob && include.startsWith("spec/support/") && !include.split("/").some(part => part.startsWith("."))) return true;
    }
    return false;
  }
}
