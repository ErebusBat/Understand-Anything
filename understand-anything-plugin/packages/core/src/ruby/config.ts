import { realpathSync, statSync } from "node:fs";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import type { RubyAstNode } from "./ast.js";
import { rubyCall, rubyConstant, rubyLiteral, rubyOptions, rubyStatements, walkRuby } from "./ast.js";
import { RubyInflections } from "./inflections.js";
import type { DependencyDiagnostic, RubyAutoloadRoot } from "./types.js";

export interface RubyConfiguration {
  isRails: boolean;
  classicAutoloading: boolean;
  roots: RubyAutoloadRoot[];
  ignored: string[];
  generatorTemplateRoots: string[];
  inflections: RubyInflections;
  customViews: boolean;
  unsafe: boolean;
}

/** Recognize applications by actual AST inheritance in config/application.rb,
 * not arbitrary mentions of Rails, an app directory, or capitalized tokens. */
export function detectRailsApplication(root: RubyAstNode): boolean {
  let found = false;
  walkRuby(root, node => {
    if (node.type === "class") {
      const parent = node.childForFieldName("superclass")?.namedChildren[0];
      if (rubyConstant(parent)?.replace(/^::/, "") === "Rails::Application") found = true;
    }
  });
  return found;
}

/** Accept a single direct Gemfile requirement pinned to a Rails major that
 * ships the classic loader. Rails 6 can switch modes during configuration. */
export function classicCapableRailsMajor(root: RubyAstNode): number | undefined {
  let declarations = 0;
  let major: number | undefined;
  walkRuby(root, node => {
    const call = rubyCall(node);
    if (call?.method !== "gem" || call.receiver || rubyLiteral(call.args[0]) !== "rails") return;
    declarations++;
    const version = rubyLiteral(call.args[1]);
    if (node.parent?.type === "program" && !call.block && call.args.length === 2
      && call.args.every(arg => arg.type === "string") && typeof version === "string") {
      const match = /^(?:(?:=|~>)\s*)?([3-6])(?:\.\d+)*$/.exec(version.trim());
      if (match) major = Number(match[1]);
    }
  });
  return declarations === 1 ? major : undefined;
}

export function initialRubyConfiguration(paths: string[], isRails: boolean, classicMajor?: number): RubyConfiguration {
  const roots = new Set<string>();
  if (isRails) for (const path of paths) {
    const match = path.match(/^app\/([^/]+)\/(.+)$/);
    if (!match || ["assets", "javascript", "views"].includes(match[1])) continue;
    roots.add(`app/${match[1]}`);
    if (!match[2].startsWith("concerns/")) continue;
    // Rails 4 first registered model/controller concerns. Rails 5 widened the
    // engine's default app glob to {*,*/concerns}.
    if (classicMajor === 3 || (classicMajor === 4 && !["models", "controllers"].includes(match[1]))) continue;
    roots.add(`app/${match[1]}/concerns`);
  }
  return {
    isRails, classicAutoloading: classicMajor !== undefined,
    roots: [...roots].sort().map(path => ({path, provenance: "Rails conventional app directories", kind: "conventional"})),
    ignored: [], generatorTemplateRoots: [], inflections: new RubyInflections(), customViews: false, unsafe: false,
  };
}

function chain(node: RubyAstNode | null): string | null {
  if (!node) return null;
  if (["identifier", "constant"].includes(node.type)) return node.text;
  if (node.type === "scope_resolution") return rubyConstant(node);
  const call = rubyCall(node);
  if (!call || call.args.length || call.block) return null;
  const receiver = chain(call.receiver);
  return receiver ? `${receiver}.${call.method}` : call.receiver ? null : call.method;
}

const ROOT_KEYS = ["config.autoload_paths", "config.autoload_once_paths", "config.eager_load_paths"];
interface RootPath { path: string; expanded?: boolean }
interface ConfigurationContext { projectRoot: string; applicationRootKnown: boolean; engineRoot?: string; earlyInitializer: boolean; railsMajor?: number }

function rootBase(node: RubyAstNode | null, context: ConfigurationContext): string | null {
  const value = chain(node);
  if (value === "Rails.root") return context.applicationRootKnown ? "" : null;
  if (value === "config.root" || value === "root") return context.engineRoot ?? "";
  return null;
}

function rootExpression(node: RubyAstNode, path: string, context: ConfigurationContext, allowLocal = true): RootPath | null {
  const value = rubyLiteral(node);
  if (typeof value === "string" && ["string", "bare_string"].includes(node.type)) return {path:value};
  // Rails' generated legacy configuration uses %W(#{config.root}/extras).
  // Interpret only a leading application-root interpolation plus literal path
  // text. No Ruby expression, escape, glob, or environment variable is evaluated.
  if (["string", "bare_string"].includes(node.type)) {
    const [first, ...rest] = node.namedChildren;
    if (first?.type === "interpolation" && first.namedChildren.length === 1
      && rootBase(first.namedChildren[0], context) !== null
      && rest.length > 0 && rest.every(child => child.type === "string_content")) {
      const suffix = rest.map(child => child.text).join("");
      if (suffix.startsWith("/") && !suffix.includes("\\")) return {path:[rootBase(first.namedChildren[0], context), suffix.slice(1)].filter(Boolean).join("/")};
    }
  }
  const call = rubyCall(node);
  if (call?.method === "join" && rootBase(call.receiver, context) !== null && !call.block && call.args.length) {
    const parts = call.args.map(rubyLiteral);
    if (parts.every(p => typeof p === "string" && !p.startsWith("/"))) return {path:[rootBase(call.receiver, context), ...parts].filter(Boolean).join("/")};
  }
  if (call?.method === "expand_path" && chain(call.receiver) === "File" && !call.block && call.args.length === 2) {
    const value = rubyLiteral(call.args[0]);
    const baseNode = call.args[1];
    const base = baseNode.type === "file" || baseNode.type === "identifier" && baseNode.text === "__FILE__" ? path : rootBase(baseNode, context);
    if (typeof value === "string" && !/^[~/]/.test(value) && !value.includes("\\") && base !== null) {
      return {path:posix.normalize(posix.join(base, value)), expanded:true};
    }
  }
  if (allowLocal && node.type === "identifier") {
    let scope = node.parent;
    while (scope && scope.type !== "class") scope = scope.parent;
    if (!scope) return null;
    const assignments: RubyAstNode[] = [];
    let escaped = false;
    // A local is supported only if assigned once, before use, in this static
    // class body, and used exclusively as an additive loader path. Unknown
    // calls can mutate objects, so they invalidate the binding as well.
    walkRuby(scope, child => {
      if (child !== scope && ["class", "module", "method", "singleton_method"].includes(child.type)) return false;
      if (["assignment", "operator_assignment"].includes(child.type) && child.childForFieldName("left")?.text === node.text) assignments.push(child);
      if (child.type !== "identifier" || child.text !== node.text) return;
      if (child.parent?.childForFieldName("method")?.id === child.id) return;
      if (child.parent?.childForFieldName("left")?.id === child.id && child.parent.type === "assignment") return;
      let consumer = child.parent;
      while (consumer && consumer.id !== scope!.id && !ROOT_KEYS.includes(chain(consumer.childForFieldName("left")) ?? "")) consumer = consumer.parent;
      if (!consumer || consumer.id === scope!.id) escaped = true;
    });
    const assignment = assignments[0];
    if (!escaped && assignments.length === 1 && assignment.type === "assignment" && assignment.startIndex < node.startIndex && withinStaticConfiguration(assignment)) {
      const right = assignment.childForFieldName("right");
      if (right) return rootExpression(right, path, context, false);
    }
  }
  return null;
}

function rootArray(node: RubyAstNode, path: string, context: ConfigurationContext): (RootPath | null)[] {
  if (["array", "string_array"].includes(node.type)) return rubyStatements(node).map(n => rootExpression(n, path, context));
  const map = rubyCall(node);
  const block = map?.args[0];
  const method = block?.type === "block_argument" ? rubyCall(block.namedChildren[0]) : null;
  if (map?.method === "map" && !map.block && map.args.length === 1 && map.receiver
    && ["array", "string_array"].includes(map.receiver.type) && method?.method === "method" && !method.block
    && method.args.length === 1 && rubyLiteral(method.args[0]) === "join" && rootBase(method.receiver, context) !== null) {
    return rubyStatements(map.receiver).map(n => {
      const value = rubyLiteral(n);
      return typeof value === "string" && !value.startsWith("/") ? {path:[rootBase(method.receiver, context), value].filter(Boolean).join("/")} : null;
    });
  }
  return [null];
}

/** A direct branch in the application class. Its predicate stays unevaluated. */
function conditionalLoaderStatement(node: RubyAstNode): boolean {
  const branch = node.parent;
  const guard = branch?.parent;
  return !!branch && ["then", "else"].includes(branch.type) && !!guard && ["if", "unless"].includes(guard.type)
    && guard.parent?.type === "body_statement" && guard.parent.parent?.type === "class" && withinStaticConfiguration(guard);
}

function absentLoaderPath(path: string | undefined, projectRoot: string): boolean {
  if (!path || !/^[\w-]+(?:\/[\w-]+)*$/.test(path)) return false;
  try { statSync(resolve(projectRoot, path)); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
  return false;
}

/** A local array of mirrored eager roots, followed by a splatted push.
 * In a branch, accept only a projection whose entire prefix and every
 * additional literal entry are absent, so either outcome has the same roots. */
function eagerPathProjection(node: RubyAstNode, path: string, context: ConfigurationContext, conditional: boolean): {prefix: string; push: RubyAstNode} | null {
  const local = node.childForFieldName("left");
  const collect = rubyCall(node.childForFieldName("right"));
  if (!conditional && (node.parent?.type !== "body_statement" || node.parent.parent?.type !== "class")
    || local?.type !== "identifier" || collect?.method !== "each_with_object"
    || chain(collect.receiver) !== "config.eager_load_paths" || collect.args.length !== 1
    || collect.args[0].type !== "array" || rubyStatements(collect.args[0]).length || !collect.block) return null;

  const params = rubyStatements(collect.block.childForFieldName("parameters"));
  const body = rubyStatements(collect.block.childForFieldName("body"));
  if (params.length !== 2 || params.some(p => p.type !== "identifier") || body.length !== 2) return null;
  const [binding, guard] = body;
  const candidate = binding.childForFieldName("left");
  const join = rubyCall(binding.childForFieldName("right"));
  if (binding.type !== "assignment" || candidate?.type !== "identifier"
    || new Set(["config", candidate.text, ...params.map(p => p.text)]).size !== 4 || local.text === "config"
    || join?.method !== "join" || chain(join.receiver) !== "config.root" || join.block || join.args.length !== 2) return null;
  const prefix = rubyLiteral(join.args[0]);
  const relative = rubyCall(join.args[1]);
  const pathname = rubyCall(relative?.receiver);
  if (join.args[0].type !== "string" || typeof prefix !== "string" || !/^[\w-]+(?:\/[\w-]+)*$/.test(prefix)
    || relative?.method !== "relative_path_from" || relative.block || relative.args.length !== 1
    || chain(relative.args[0]) !== "config.root" || pathname?.method !== "new" || pathname.block
    || rubyConstant(pathname.receiver)?.replace(/^::/, "") !== "Pathname" || pathname.args.length !== 1
    || pathname.args[0].type !== "identifier" || pathname.args[0].text !== params[0].text) return null;

  if (conditional && !absentLoaderPath(prefix, context.projectRoot)) return null;
  const filtered = guard.type === "if_modifier";
  if (filtered ? chain(guard.childForFieldName("condition")) !== candidate.text + ".exist?" : !conditional) return null;
  const append = filtered ? guard.childForFieldName("body") : guard;
  if (append?.type !== "binary" || append.childForFieldName("operator")?.text !== "<<"
    || append.childForFieldName("left")?.text !== params[1].text
    || chain(append.childForFieldName("right")) !== candidate.text + ".to_s") return null;
  let push = node.nextNamedSibling;
  while (push) {
    if (push.type !== "comment") {
      if (!conditional || push.type !== "binary" || push.childForFieldName("operator")?.text !== "<<"
        || push.childForFieldName("left")?.text !== local.text) break;
      const value = push.childForFieldName("right");
      if (!value || !absentLoaderPath(rootExpression(value, path, context, false)?.path, context.projectRoot)) return null;
    }
    push = push.nextNamedSibling;
  }
  const call = rubyCall(push);
  const splat = call?.args[0];
  if (!push || call?.method !== "push" || chain(call.receiver) !== "config.eager_load_paths" || call.block
    || call.args.length !== 1 || splat?.type !== "splat_argument" || splat.namedChildren.length !== 1
    || splat.namedChildren[0].type !== "identifier" || splat.namedChildren[0].text !== local.text) return null;
  return {prefix, push};
}

function withinStaticConfiguration(node: RubyAstNode): boolean {
  let inApplication = false;
  let foundClass = false;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (["if", "unless", "if_modifier", "unless_modifier", "case", "case_match", "conditional", "while", "until", "while_modifier", "until_modifier", "rescue_modifier", "rescue", "ensure", "for", "method", "singleton_method", "do_block", "block", "lambda"].includes(parent.type)) return false;
    if (parent.type === "class" && !foundClass) {
      const base = rubyConstant(parent.childForFieldName("superclass")?.namedChildren[0]);
      // Only the nearest class supplies the config/root receiver.
      inApplication = ["Rails::Application", "Rails::Engine"].includes(base?.replace(/^::/, "") ?? "");
      foundClass = true;
    }
  }
  return inApplication;
}

export function databasePathKey(node: RubyAstNode | null | undefined, applicationConfig = false) {
  if (node?.type === "element_reference" && node.namedChildren.length === 2
    && (chain(node.childForFieldName("object")) === "Rails.application.config.paths"
      || applicationConfig && chain(node.childForFieldName("object")) === "config.paths")) return rubyLiteral(node.namedChildren[1]);
  return undefined;
}

function isTopLevel(node: RubyAstNode): boolean {
  return node.parent?.type === "program";
}

export function readRubyConfiguration(
  path: string, root: RubyAstNode, config: RubyConfiguration, diagnostics: DependencyDiagnostic[],
  context: ConfigurationContext,
): void {
  const diagnose = (node: RubyAstNode, code: string, message: string, unsafe = true) => {
    diagnostics.push({path, code, message, line: node.startPosition.row + 1});
    if (unsafe) config.unsafe = true;
  };
  const addRoot = (root: RootPath, node: RubyAstNode, collection?: string | null, optional = false) => {
    const value = root.path;
    if (!value || value.startsWith("/") || value.includes("\\") || /^[a-z]:/i.test(value) || !root.expanded && value.split("/").includes("..")) {
      diagnose(node, "unsupported_root_path", `Autoload root is outside the supported relative path subset: ${value}`);
      return;
    }
    const normalized = posix.normalize(value).replace(/\/$/, "");
    if (normalized === ".") {
      diagnose(node, "unsupported_root_path", "The entire project cannot be an inferred autoload root");
      return;
    }
    // autoload_paths entries are literal paths, not Dir.glob expressions.
    // Metadata checks may establish an inactive path; never read source beyond
    // the project boundary or suppress an inaccessible/existing external root.
    const absolute = resolve(context.projectRoot, normalized);
    try {
      if (!statSync(absolute).isDirectory()) {
        diagnose(node, "inactive_autoload_root", `Autoload entry is not a directory: ${normalized}`, false);
        return;
      }
      const rel = relative(realpathSync(context.projectRoot), realpathSync(absolute));
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        diagnose(node, "unsupported_root_path", `Existing autoload root escapes the project boundary: ${normalized}`);
        return;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (!optional) diagnose(node, "inactive_autoload_root", `Autoload directory does not exist: ${normalized}`, false);
        // Explicit entries remain in the collection even when the base directory is absent.
        if (!optional) return normalized;
      } else diagnose(node, "unsupported_root_path", `Cannot inspect autoload directory: ${normalized}`);
      return;
    }
    config.roots.push({path: normalized, provenance: `${path}:${node.startPosition.row + 1}`, kind: "configured",
      ...(collection === "config.eager_load_paths" && { eagerRegistration: { source: path, line: node.startPosition.row + 1 } })});
    return normalized;
  };
  let addedAutoloadPaths = false;
  const inLoaderConfiguration = (node: RubyAstNode) =>
    (path === "config/application.rb" || context.engineRoot !== undefined && /(?:^|\/)engine\.rb$/.test(path))
    && withinStaticConfiguration(node);
  const eager = new Set(config.roots.filter(root => root.provenance === "Rails conventional app directories").map(root => root.path));
  const projectedPushes = new Set<number>();
  let conditionalEagerEntries = false;
  const addPaths = (values: (RootPath | null)[], node: RubyAstNode, collection: string | null) => {
    if (values.some(v => v === null)) diagnose(node, "unsupported_autoload_config", "Root expressions must be static literal paths, root joins/maps, immutable local paths, or File.expand_path with a known root/__FILE__ base");
    else for (const value of values) {
      const added = addRoot(value!, node, collection);
      if (added && collection === "config.eager_load_paths") eager.add(added);
    }
  };
  walkRuby(root, node => {
    const call = rubyCall(node);
    const receiver = chain(call?.receiver ?? null);
    if (projectedPushes.has(node.id)) return false;
    const conditional = path === "config/application.rb" && conditionalLoaderStatement(node);
    if (node.type === "assignment" && path === "config/application.rb" && (conditional || withinStaticConfiguration(node))) {
      const projection = eagerPathProjection(node, path, context, conditional);
      if (projection && (conditional || !conditionalEagerEntries)) {
        if (conditional) {
          // The branch can add absent strings. A later mirror of those strings
          // could exist even though the original paths do not.
          conditionalEagerEntries = true;
        } else {
          for (const source of [...eager]) {
            const added = addRoot({path: posix.join(projection.prefix, source)}, projection.push, "config.eager_load_paths", true);
            if (added) eager.add(added);
          }
        }
        projectedPushes.add(projection.push.id);
        return false;
      }
    }
    if (call?.method === "unshift" && !call.block && call.args.length === 1 && (conditional || inLoaderConfiguration(node))) {
      const collection = databasePathKey(call.receiver, true);
      const value = rootExpression(call.args[0], path, context, false)?.path;
      if ((collection === "lib/tasks" || collection === "app/views") && value
        && /^[\w-]+(?:\/[\w-]+)*$/.test(value) && (!conditional || absentLoaderPath(value, context.projectRoot))) {
        if (collection === "app/views") {
          try { if (statSync(resolve(context.projectRoot, value)).isDirectory()) config.customViews = true; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") config.customViews = true; }
        }
        return false;
      }
    }
    if (call?.method === "push" && receiver === "config.generators.templates" && inLoaderConfiguration(node) && !call.block) {
      for (const arg of call.args) {
        const value = rootExpression(arg, path, context, false)?.path;
        if (value && !isAbsolute(value) && !value.split("/").includes("..")) config.generatorTemplateRoots.push(posix.normalize(value));
      }
    }
    // Inflections have a known global context only in an unconditional,
    // top-level English inflections block in config/initializers.
    if (call?.method === "inflections" && chain(call.receiver)?.replace(/^::/, "") === "ActiveSupport::Inflector") {
      const locale = call.args.length ? rubyLiteral(call.args[0]) : "en";
      const block = call.block;
      const params = rubyStatements(block?.childForFieldName("parameters"));
      if (!isTopLevel(node) || !(context.earlyInitializer || path.startsWith("config/initializers/")) || !block || call.args.length > 1 || locale !== "en" || params.length !== 1 || params[0].type !== "identifier") {
        diagnose(node, "unsupported_inflections", "Only unconditional English literal inflection blocks are supported");
        config.inflections.supported = false;
        return false;
      }
      for (const statement of rubyStatements(block.childForFieldName("body"))) {
        const rule = rubyCall(statement);
        const values = rule?.args.map(rubyLiteral) ?? [];
        let supported = !!rule && chain(rule.receiver) === params[0].text && !rule.block;
        if (supported && rule!.method === "acronym" && values.length === 1 && typeof values[0] === "string" && /^[A-Z]\w*$/.test(values[0])) {
          config.inflections.acronyms.set(values[0].toLowerCase(), values[0]);
        } else if (supported && rule!.method === "irregular" && values.length === 2 && values.every(v => typeof v === "string" && /^[a-z]+$/.test(v))) {
          config.inflections.addIrregular(values[0] as string, values[1] as string);
        } else if (supported && rule!.method === "uncountable" && values.length && values.flat().every(v => typeof v === "string" && /^[a-z]+(?:_[a-z]+)*$/.test(v))) {
          for (const v of values.flat()) config.inflections.uncountable.add(v as string);
        } else {
          supported = false;
        }
        if (!supported) {
          diagnose(statement, "unsupported_inflections", "Dynamic, regex, conditional, or custom inflection rules are unsupported");
          config.inflections.supported = false;
        }
      }
      return false;
    }
    if (call?.method === "inflect" && /^Rails\.autoloaders\.(main|once)\.inflector$/.test(chain(call.receiver) ?? "")) {
      const options = rubyOptions(call.args);
      if (!isTopLevel(node) || !(context.earlyInitializer || path.startsWith("config/initializers/")) || call.block || !options || [...options].some(([k,v]) => !/^[a-z]\w*$/.test(k) || typeof v !== "string" || !/^[A-Z]\w*$/.test(v))) {
        diagnose(node, "unsupported_inflections", "Only unconditional literal basename inflector overrides are supported");
        config.inflections.supported = false;
      } else for (const [key,value] of options) {
        const previous = config.inflections.overrides.get(key);
        if (previous && previous !== value) {
          diagnose(node, "ambiguous_inflections", `Conflicting loader override for ${key}`);
          config.inflections.supported = false;
        }
        config.inflections.overrides.set(key, value as string);
      }
      return false;
    }
    // Inspect the enclosing mutation, not its autoload_paths receiver again.
    const left = node.childForFieldName("left");
    const key = chain(left);
    if (context.railsMajor === 6 && (key === "config.autoloader" || call?.method === "load_defaults"
      && (receiver === "config" || receiver === "Rails.application.config"))) {
      const scope = node.parent?.parent;
      const direct = path === "config/application.rb" && node.parent?.type === "body_statement" && scope?.type === "class"
        && rubyConstant(scope.childForFieldName("superclass")?.namedChildren[0])?.replace(/^::/, "") === "Rails::Application"
        && withinStaticConfiguration(node);
      if (direct && key === "config.autoloader" && node.type === "assignment") {
        const choice = node.childForFieldName("right");
        if (choice?.type === "simple_symbol" && [":classic", ":zeitwerk"].includes(choice.text)) {
          config.classicAutoloading = choice.text === ":classic";
          return false;
        }
      }
      if (direct && call?.method === "load_defaults" && !call.block && call.args.length === 1) {
        const arg = call.args[0];
        const version = arg.type === "float" ? arg.text : arg.type === "string" ? rubyLiteral(arg) : null;
        if (typeof version === "string" && /^(5\.[012]|6\.[01])$/.test(version)) {
          // Rails 6 defaults opt into Zeitwerk on supported Ruby engines.
          // An unknown engine cannot establish the classic-only lookup rules.
          if (version.startsWith("6.")) config.classicAutoloading = false;
          return false;
        }
      }
      diagnose(node, "unsupported_autoload_config", "Rails loader selection requires unconditional literal application configuration");
      return false;
    }
    // This changes $LOAD_PATH exposure, not the Rails/Zeitwerk root set.
    // Explicit requires have their own resolver and are never inferred facts.
    if (key === "config.add_autoload_paths_to_load_path" && node.type === "assignment") return false;
    if ((node.type === "assignment" || node.type === "operator_assignment") && /\bconfig\.(?:paths|autoloader)\b/.test(left?.text ?? "")) {
      diagnose(node, "unsupported_autoload_config", "Custom Rails paths and loader mode changes are unsupported");
      return false;
    }
    if (call?.method === "push" && ROOT_KEYS.includes(receiver ?? "")) {
      if (!inLoaderConfiguration(node) || call.block) {
        diagnose(node, "unsupported_autoload_config", "Loader paths can only be pushed in unconditional application/engine configuration");
      } else {
        addPaths(call.args.flatMap(arg => arg.type === "splat_argument" && arg.namedChildren.length === 1
          ? rootArray(arg.namedChildren[0], path, context) : [rootExpression(arg, path, context)]), node, receiver);
        if (receiver === "config.autoload_paths") addedAutoloadPaths = true;
      }
      return false;
    }
    if (ROOT_KEYS.includes(key ?? "")) {
      const operator = node.childForFieldName("operator")?.text;
      const right = node.childForFieldName("right");
      // Eager paths already participate in the union of inferred roots. A copy
      // is neutral only when it cannot discard earlier custom autoload paths.
      if (inLoaderConfiguration(node) && key === "config.autoload_paths" && node.type === "assignment"
        && !addedAutoloadPaths && chain(right) === "config.eager_load_paths.dup") return false;
      if (!inLoaderConfiguration(node) || !right || !["<<", "+="].includes(operator ?? "")) {
        diagnose(node, "unsupported_autoload_config", "Only unconditional application/engine config << and += root additions are supported");
        return false;
      }
      const values = operator === "<<" ? [rootExpression(right, path, context)] : rootArray(right, path, context);
      addPaths(values, node, key);
      if (key === "config.autoload_paths") addedAutoloadPaths = true;
      return false;
    }
    if (call && ["autoload_lib", "autoload_lib_once"].includes(call.method) && chain(call.receiver) === "config") {
      const options = rubyOptions(call.args);
      const ignore = options?.get("ignore");
      if (path !== "config/application.rb" || !withinStaticConfiguration(node) || call.block || !options || options.size !== 1 || !Array.isArray(ignore) || !ignore.every(p => typeof p === "string" && /^[\w/-]+$/.test(p) && !p.split("/").includes(".."))) {
        diagnose(node, "unsupported_autoload_config", "autoload_lib requires a literal ignore: array in the application class");
      } else {
        addRoot({path:"lib"}, node);
        config.ignored.push(...ignore.map(p => `lib/${p}`));
      }
      return false;
    }
    if (call?.method === "add" && chain(call.receiver) === "config.paths") {
      const value = rubyLiteral(call.args[0]);
      const options = rubyOptions(call.args.slice(1));
      // Rails Paths has no loading flags by default. A file-only glob without
      // flags neither adds autoload roots nor subtracts conventional directories
      // from the parent's eager-load paths. Other path mutations remain unsafe.
      if (withinStaticConfiguration(node) && !call.block && typeof value === "string" && /^app\/[\w/-]+$/.test(value)
        && options?.size === 1 && ["*.rb", "**/*.rb"].includes(options.get("glob") as string)) return false;
      diagnose(node, "unsupported_autoload_config", "Only literal file-only config.paths.add globs without loading flags are supported");
      return false;
    }
    if (node.type === "element_reference" && chain(node.childForFieldName("object")) === "config.paths") {
      const args = node.namedChildren.slice(1);
      // Only the logging path is known not to participate in source loading.
      if (args.length === 1 && rubyLiteral(args[0]) === "log") return false;
    }
    if (call && ["to_a", "first", "last"].includes(call.method) && !call.args.length && !call.block) {
      let receiver = call.receiver;
      while (rubyCall(receiver) && ["to_a", "first", "last"].includes(rubyCall(receiver)!.method) && !rubyCall(receiver)!.args.length && !rubyCall(receiver)!.block) receiver = rubyCall(receiver)!.receiver;
      if (receiver?.type === "element_reference" && chain(receiver.childForFieldName("object")) === "config.paths"
        && receiver.namedChildren.length === 2 && rubyLiteral(receiver.namedChildren[1]) === "log") return false;
    }
    // Rails' database and migration path entries do not load source. Inspect
    // the block and appended expression normally: either can alter loaders.
    if (node.type === "element_reference") {
      const key = databasePathKey(node, path === "config/application.rb" && withinStaticConfiguration(node));
      const parent = node.parent;
      if (key === "db" && rubyCall(parent)?.method === "each" && parent?.childForFieldName("receiver")?.id === node.id) return false;
      if (key === "db/migrate" && parent?.type === "binary" && parent.childForFieldName("left")?.id === node.id
        && parent.childForFieldName("operator")?.text === "<<") return false;
    }
    const enumeratesDbPaths = call?.method === "each" && databasePathKey(call.receiver) === "db";
    if (call && !enumeratesDbPaths && /(?:autoload_paths|autoload_once_paths|eager_load_paths|autoload_lib|autoloaders|inflector|config\.paths)/.test(chain(node) ?? node.childForFieldName("receiver")?.text ?? "")) {
      diagnose(node, "unsupported_autoload_config", "Loader customization or dynamic root configuration is unsupported");
      return false;
    }
    if (node.type === "assignment" && /(?:autoloaders|inflector)/.test(left?.text ?? "")) {
      diagnose(node, "unsupported_inflections", "Executable inflector customization is unsupported");
      config.inflections.supported = false;
      return false;
    }
  });
}
