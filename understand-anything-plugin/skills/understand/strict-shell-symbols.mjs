import { createRequire } from 'node:module';
import { Language, Parser } from 'web-tree-sitter';

const require = createRequire(import.meta.url);
let parserPromise;

async function createParser() {
  await Parser.init();
  const grammar = await Language.load(require.resolve('tree-sitter-bash/tree-sitter-bash.wasm'));
  const parser = new Parser();
  parser.setLanguage(grammar);
  return parser;
}

export async function strictShellSymbols(content) {
  let tree;
  try {
    const parser = await (parserPromise ??= createParser());
    tree = parser.parse(content, null, { bufferSize: 64 * 1024 });
    if (!tree || tree.rootNode.hasError) return { status: 'failed' };
    const functions = [];
    const uncertainNames = new Set();
    for (const node of tree.rootNode.descendantsOfType('function_definition')) {
      const name = node.childForFieldName('name')?.text;
      if (!name) return { status: 'failed' };
      if (node.parent?.id !== tree.rootNode.id) {
        uncertainNames.add(name);
        continue;
      }
      functions.push({
        name,
        scope: { kind: 'file' },
        lineRange: [node.startPosition.row + 1, node.endPosition.row + 1],
      });
    }
    // Sourcing and eval can introduce declarations. Only prove positive matches.
    const gap = { kind: null, name: null, scope: { kind: 'unknown' }, lineRange: [1, 1],
      reason: 'Shell declaration absence is unverified' };
    return { status: 'succeeded', language: 'shell', structure: { functions: [], classes: [] },
      symbolEvidence: { version: 2, functions: functions.filter(fn => !uncertainNames.has(fn.name)), classes: [], effects: [],
        coverage: { profile: 'structural-declarations-v1', gaps: [gap] } } };
  } catch {
    return { status: 'failed' };
  } finally {
    tree?.delete();
  }
}
