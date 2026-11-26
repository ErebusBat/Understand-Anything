import { rubyCall, rubyConstant, type RubyAstNode } from "./ast.js";

export const sharedDefinitions = new Set(["shared_examples", "shared_examples_for", "shared_context"]);
const exampleGroups = new Set(["describe", "context", "fdescribe", "fcontext", "xdescribe", "xcontext", "it_behaves_like", "it_should_behave_like", ...sharedDefinitions]);

/** The call whose block directly contains this statement (do/end or {}). */
export function blockOwner(node: RubyAstNode): RubyAstNode | null {
  const body = node.parent;
  if (body?.type !== "body_statement" && body?.type !== "block_body") return null;
  const block = body.parent;
  return block?.type === "do_block" || block?.type === "block" ? block.parent : null;
}

export function inExampleGroup(node: RubyAstNode): boolean {
  for (let owner = blockOwner(node); owner; owner = blockOwner(owner)) {
    const group = rubyCall(owner);
    if (!group || !exampleGroups.has(group.method)
      || group.receiver && rubyConstant(group.receiver)?.replace(/^::/, "") !== "RSpec") return false;
    if (owner.parent?.type === "program") return true;
  }
  return false;
}
