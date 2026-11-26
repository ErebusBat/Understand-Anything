import { rubyCall, rubyConstant, rubyLiteral, rubyOptions, rubyStatements, type RubyAstNode } from "./ast.js";
import { rubyFileGlobMatcher } from "./file-loads.js";

/** An unconditional Rails boot hook which loads every Ruby file in one
 * root-relative glob, in lexical order, before the conventional initializers. */
function earlyInitializerGlob(statement: RubyAstNode): string | null {
  const hook = rubyCall(statement);
  if (hook?.receiver || hook?.method !== "initializer" || !hook.block || hook.args[0]?.type !== "simple_symbol"
    || hook.block.childForFieldName("parameters")) return null;
  const options = rubyOptions(hook.args.slice(1));
  if (hook.args.slice(1).some(pair => pair.type !== "pair" || pair.childForFieldName("value")?.type !== "simple_symbol")
    || !options || !["let_zeitwerk_take_over", "load_config_initializers"].includes(String(options.get("before")))
    || [...options.keys()].some(key => key !== "before" && key !== "after")
    || options.has("after") && options.get("after") !== "prepend_helpers_path") return null;

  const body = rubyStatements(hook.block.childForFieldName("body"));
  const each = rubyCall(body[0]);
  const sort = rubyCall(each?.receiver);
  const dir = sort?.receiver;
  if (body.length !== 1 || each?.method !== "each" || each.args.length || !each.block
    || sort?.method !== "sort" || sort.args.length || sort.block || dir?.type !== "element_reference"
    || rubyConstant(dir.childForFieldName("object"))?.replace(/^::/, "") !== "Dir" || dir.namedChildCount !== 2) return null;
  const join = rubyCall(dir.namedChildren[1]);
  const root = rubyCall(join?.receiver);
  if (join?.method !== "join" || join.block || !join.args.length || root?.method !== "root" || root.args.length
    || root.block || rubyConstant(root.receiver)?.replace(/^::/, "") !== "Rails") return null;
  const parts = join.args.map(arg => arg.type === "string" ? rubyLiteral(arg) : null);
  if (!parts.every((part): part is string => typeof part === "string" && !part.startsWith("/"))) return null;
  const pattern = parts.join("/");
  if (!/^config\/(?:[\w-]+\/)+(?:\*\*\/)?\*\.rb$/.test(pattern) || pattern.startsWith("config/initializers/")) return null;

  const params = rubyStatements(each.block.childForFieldName("parameters"));
  const statements = rubyStatements(each.block.childForFieldName("body"));
  const load = rubyCall(statements[0]);
  if (params.length !== 1 || params[0].type !== "identifier" || statements.length !== 1
    || load?.receiver || load?.method !== "load_config_initializer" || load.block || load.args.length !== 1
    || load.args[0].type !== "identifier" || load.args[0].text !== params[0].text) return null;
  return pattern;
}

export function earlyInitializerMatcher(root: RubyAstNode): ((path: string) => boolean) | null {
  const patterns: string[] = [];
  function visit(body: RubyAstNode | null) {
    for (const node of rubyStatements(body)) {
      if (node.type === "module") visit(node.childForFieldName("body"));
      if (node.type !== "class" || rubyConstant(node.childForFieldName("superclass")?.namedChildren[0])?.replace(/^::/, "") !== "Rails::Application") continue;
      for (const statement of rubyStatements(node.childForFieldName("body"))) {
        const pattern = earlyInitializerGlob(statement);
        if (pattern) patterns.push(pattern);
      }
    }
  }
  visit(root);
  // Multiple hooks have their own initializer ordering constraints.
  return patterns.length === 1 ? rubyFileGlobMatcher(patterns[0], true) : null;
}
