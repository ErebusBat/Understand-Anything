import type { DependencyFact, RubyAutoloadRoot } from "./types.js";

/** Classic Rails recursively enumerates Ruby files below registered eager directories, then
 * calls require_dependency with the relative feature. Competing load roots
 * can redirect that require even when both files were enumerated. */
export function classicEagerLoadDependencies(roots: RubyAutoloadRoot[], paths: string[], symlinked: Set<string>) {
  const result = new Map<string, DependencyFact[]>();
  const registrations = roots.filter(root => root.eagerRegistration && /^[\w./-]+$/.test(root.path));
  if (!registrations.length) return result;

  const rootPaths = [...new Set(roots.map(root => root.path))];
  const providers = new Map<string, string | null>();
  for (const path of paths) {
    for (const root of rootPaths) {
      if (!path.startsWith(root + "/")) continue;
      const feature = path.slice(root.length + 1);
      providers.set(feature, providers.has(feature) ? null : path);
    }
  }
  for (const {path: root, eagerRegistration} of registrations) {
    const {source, line} = eagerRegistration!;
    const facts = result.get(source) ?? [];
    for (const target of paths) {
      if (!target.startsWith(root + "/") || target === source || symlinked.has(target)) continue;
      const feature = target.slice(root.length + 1);
      if (feature.split("/").some(part => part.startsWith(".")) || providers.get(feature) !== target) continue;
      facts.push({target, type: "depends_on", kind: "rails_eager_load", resolution: "inferred", line,
        reference: `config.eager_load_paths (${root})`});
    }
    result.set(source, facts);
  }
  return result;
}
