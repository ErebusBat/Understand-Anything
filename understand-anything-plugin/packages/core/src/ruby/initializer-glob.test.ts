import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, expect, it } from "vitest";
import { builtinLanguageConfigs } from "../languages/index.js";
import { TreeSitterPlugin } from "../plugins/tree-sitter-plugin.js";
import { createRubyDependencyResolver } from "./resolver.js";

const plugin = new TreeSitterPlugin(builtinLanguageConfigs.filter(c => c.id === "ruby"));
beforeAll(() => plugin.init());
const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, {force: true, recursive: true}); });

const loader = `initializer :custom_words, before: :let_zeitwerk_take_over, after: :prepend_helpers_path do
  Dir[Rails.root.join('config/word_lists/*.rb')].sort.each do |entry|
    load_config_initializer(entry)
  end
end`;

function analyze(hook: string, customFile = "config/word_lists/terms.rb") {
  const projectRoot = mkdtempSync(join(tmpdir(), "ua-initializer-glob-"));
  temporary.push(projectRoot);
  const contents = {
    "config/application.rb": `module Demo; class Application < Rails::Application; ${hook}; end; end`,
    [customFile]: `ActiveSupport::Inflector.inflections do |i|
      i.acronym "JSON"
      i.irregular "cache", "cached"
    end`,
    "config/initializers/override.rb": "ActiveSupport::Inflector.inflections { |i| i.irregular 'cache', 'caches' }",
    "app/models/json_value.rb": "class JSONValue; end",
  };
  const files = Object.entries(contents).map(([path, source]) => {
    mkdirSync(dirname(join(projectRoot, path)), {recursive: true});
    writeFileSync(join(projectRoot, path), source);
    return {path, language: "ruby", fileCategory: "code"};
  });
  return createRubyDependencyResolver({projectRoot, files, plugin});
}

it("applies a declared initializer glob before conventional initializers", () => {
  const resolver = analyze(loader);
  expect(resolver.inferenceBlocked).toBe(false);
  expect(resolver.resolveConstant("JSONValue")).toBe("app/models/json_value.rb");
  expect(resolver.pluralize("cache")).toBe("caches");
});

it.each([
  ["a conditional initializer", `if feature?; ${loader}; end`],
  ["a conditional load", loader.replace("load_config_initializer(entry)", "load_config_initializer(entry) if enabled?")],
  ["a transformed path", loader.replace("initializer(entry)", "initializer(entry.downcase)")],
  ["a dynamic glob", loader.replace("'config/word_lists/*.rb'", "ENV['PATTERN']")],
  ["an escaping directory", loader.replace("config/word_lists", "config/../config/word_lists")],
  ["a late hook", loader.replace("before: :let_zeitwerk_take_over", "before: :finisher_hook")],
])("keeps inflections from %s unresolved", (_, expression) => {
  expect(analyze(expression).inferenceBlocked).toBe(true);
});

it("does not load nested files through a direct-child glob", () => {
  expect(analyze(loader, "config/word_lists/nested/terms.rb").inferenceBlocked).toBe(true);
});
