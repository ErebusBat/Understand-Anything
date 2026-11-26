# Ruby dependencies in workspaces

The resolver handles nested Rails applications independently. An inventory
path such as `service/master/app/models/user.rb` stays workspace-relative in
the graph, while its application uses `service/master` as its resolution root.

The extractor discovers candidate application boundaries from inventory entries
ending in `config/application.rb`. It discovers standalone engine boundaries from
`lib/**/engine.rb` when they are outside an application. The existing Ruby AST
checks still determine whether a candidate contains a Rails application or engine;
filenames alone do not enable autoload inference.

Each file belongs to its nearest boundary. Nested dummy applications have their
own contexts. An engine inside an application remains with its host. Constants,
autoload configuration, inflections, and parse failures do not leak between
independent applications. Ordinary Ruby outside those contexts retains explicit
require resolution without inferred Rails dependencies.

Explicit `require` probes use the owning application's `lib/`, `app/`, and root.
A literal Gemfile `path:` dependency also exposes the selected gemspec's
`require_paths` in declaration order (RubyGems defaults to `lib/`). A bare
`gemspec` directive exposes the single local gemspec. A hosted gem uses its
host's bundle. An independent Gemfile scopes its own consumers. A conditional
path gem can make an import ambiguous. The resolver emits an import only when
one eligible provider remains across the application and these packages.
Rails `require_dependency` searches the owning application and engine autoload
directories first and falls back to normal import lookup. Multiple matching
autoload roots leave the target unresolved.
`require_relative` keeps its source-relative behavior. Inferred constants do not
fall back to a sibling application even when that sibling has a unique matching
class name. Symlinks must stay within both the workspace and the owning context.

A literal `autoload :Client, "library/client"` in a module or class body can
connect the declaration to the file Ruby will load. The extractor checks the
application and bundle candidates and recognizes an earlier top-level
`$LOAD_PATH << __dir__` or equivalent file-relative addition. Competing
providers and unknown load-path mutations leave the autoload unresolved.

The resolver follows literal Rails `draw` calls from the application's routes
into reachable route files, including nested draws. These edges record which
file the mapper reads. Controller resolution in a drawn file can also depend
on the namespace at the draw site. For an explicit Grape mount, pragmatic mode
can use a unique endpoint declaration and matching load path as evidence for
an acronym spelling. Those edges carry `resolution: "inferred"`.

When a Rails application explicitly loads Active Record, the resolver links
the railtie registration in `config/application.rb` to numbered migration files
under `db/migrate`. A supported literal migration-directory append in the
application or an initializer links that registration to the files in its
directory. A top-level initializer can also call a uniquely resolved singleton
helper with no arguments. If the helper registers a static path, the discovery
edges originate at its registration line. Supported environment opt-outs appear
in the evidence, including those controlled by a defaulted boolean keyword.
The `rails_migration` evidence describes discovery and carries the inferred
resolution marker. It conveys no execution order or database deployment state.
Database-specific paths supplied through YAML are outside this analysis.

Factory references can originate in RSpec examples, FactoryBot attribute
blocks, callbacks, and named association declarations. RSpec instance builders
need evidence that the suite loads FactoryBot's syntax methods. A
`set(:record) { create(:record) }` example also needs evidence that the suite
loads `rspec-set`. A memoized helper inside a child example group belongs to
that group.

Supported root expressions include literal paths/arrays, `%w`/`%W`, root joins,
leading root interpolation, literal arrays mapped with `&Rails.root.method(:join)`,
and local paths assigned once and used only for additive loader configuration.
`File.expand_path` accepts literal relative paths with a known root or `__FILE__`
base. In a hosted engine, `root` and `config.root` refer to the engine while
`Rails.root` refers to the application. An unknown standalone engine host remains
unsupported. No Ruby or application configuration is executed.

Legacy Rails applications can add eager-load roots with
`config.eager_load_paths.push(*%W[...])` and copy them with
`config.autoload_paths = config.eager_load_paths.dup`. The resolver recognizes
this sequence when it can account for the paths in the copy. An application
can also mirror its eager paths under a literal subdirectory by collecting
existing directories with `each_with_object([])` and immediately pushing the
result. Competing declarations in the base and mirror stay ambiguous. A literal
prepend to the task or view path preserves constant lookup. An existing prepended
view directory suppresses conventional template matches. A direct application
configuration branch can also collect a mirror and append literal paths before
pushing the array. When the mirror prefix and all additional paths are absent,
either branch gives the same available roots. An existing prefix or unknown
path expression keeps conditional lookup unresolved.

In classic mode, Rails enumerates Ruby files under explicitly registered
eager-load paths and requests each by its root-relative feature name. The
resolver records that relationship from the registration line to each unique
inventory match as inferred `rails_eager_load` evidence. It describes discovery
when eager loading runs. Hidden files, symlinked paths, and competing matches
are excluded. Rails 6 applications can retain classic mode or select Zeitwerk
through application defaults or an explicit loader setting.

An early Rails initializer may load inflection rules from a custom directory
under `config/`. The resolver follows a single sorted literal Ruby glob when
the initializer passes each match directly to `load_config_initializer` and
its declared boot phase precedes the conventional initializers.

The resolver also accepts literal compound uncountables such as `project_statistics` in an inflections
initializer.

Read-only `config.paths['log']` access does not customize loading. Literal
`config.paths.add` file globs (`*.rb`, `**/*.rb`) without loading flags are
recognized separately from autoload entries. Rails treats `autoload_paths`
entries literally; the resolver never expands a `*` in those entries. Missing
directories receive `inactive_autoload_root` diagnostics. Metadata checks can
establish that a statically expanded external directory is absent, but source
outside the owning context is never read. Existing external directories, symlink
escapes, inaccessible paths, and dynamic configuration still block inference.

Repeated module declarations preserve a namespace's identity. They no longer
block every child constant merely because library files reopen that namespace.
Class conflicts, assignments, conditional declarations, and competing autoload
roots remain ambiguous, and module mixins remain part of ancestor checks.

The resolver follows reads of unique nested literal constants and constants
defined in Rails initializers. It records references in assignment right-hand
sides and checks file-local shadows in tests and Rake tasks. For example, a
locally defined test double can shadow the application model of the same name.
An unconditional module declaration can establish a namespace even when an
initializer conditionally reopens that module.

The [vendored Ruby grammar](../understand-anything-plugin/packages/tree-sitter-ruby-wasm/BUILD.md)
fixes adjacent append operators being mistaken for heredocs and parenthesized
calls chained after command blocks. Strict structural and dependency analysis
share it; malformed Ruby still fails closed.

## Running the parser

Build the checkout's core package first:

```sh
pnpm --filter @understand-anything/core build
```

The existing extractor accepts a complete workspace inventory:

```json
{
  "projectRoot": "/path/to/workspace",
  "files": [
    {"path": "service/master/config/application.rb", "language": "ruby", "fileCategory": "code"},
    {"path": "service/master/app/models/user.rb", "language": "ruby", "fileCategory": "code"},
    {"path": "service/master/app/controllers/users_controller.rb", "language": "ruby", "fileCategory": "code"}
  ]
}
```

```sh
node understand-anything-plugin/skills/understand/extract-import-map.mjs input.json output.json
```

An optional `analysisPaths` array limits emitted facts, but `files` must still
contain the full selected inventory, including application configuration and
unchanged declarations. Output paths, failure locations, and diagnostic locations
are all workspace-relative. `dependencyContexts` lists each constructed context's
root, Rails detection result, and blocked status. Rejected context roots appear in
`failures` without reading their sources.

## Completeness and upgrades

A read or parse failure in a `.rb` file, or unsupported loader configuration,
normally blocks inferred dependencies within its owning context. Unrendered
class or module names in explicitly configured generator templates can fail
strict parsing while allowing inference elsewhere when the templates are
outside configuration and autoload directories. Ruby tasks, manifests
and binstubs can consume autoloaded constants. A failed parse in one of those
consumers is reported against that file. Other application contexts can complete.
Inspect `failures`, `dependencyDiagnostics`, and `dependencyContexts`; a completed
extractor process does not establish complete dependency coverage. Dynamic Ruby,
ambiguous constants, unknown ancestors, and unsupported route DSL constructs
remain explicit limitations. Zero parse failures does not mean zero unresolved
references, and isolated graph nodes are not a count of failed parses.

Incremental analysis detects the resolver-version change and refreshes both Ruby
dependency facts and explicit imports, even with no source edits. Existing
incremental publication checks still reject extraction failures. A non-Git
workspace cannot use the Git-based incremental command; a dependency-only repair
must preserve the saved graph, validate unchanged inputs and graph references,
and retain explicit diagnostics for incomplete contexts.
