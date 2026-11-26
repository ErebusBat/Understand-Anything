import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { TreeSitterPlugin } from "../plugins/tree-sitter-plugin.js";
import { builtinLanguageConfigs } from "../languages/index.js";
import { createRubyWorkspaceDependencyResolver } from "./workspace-resolver.js";

const plugin = new TreeSitterPlugin(builtinLanguageConfigs.filter(c => c.id === "ruby"));
const temporary: string[] = [];
beforeAll(async () => { await plugin.init(); });
afterEach(() => { for (const root of temporary.splice(0)) rmSync(root, {recursive: true, force: true}); });

const application = "module Demo; class Application < Rails::Application; end; end";
const app = {
  "config/application.rb": application,
  "app/models/user.rb": "class User; end",
  "app/controllers/users_controller.rb": "class UsersController; def show; User.find; end; end",
  "config/routes.rb": "Rails.application.routes.draw { resources :users }",
};
function nested(prefix: string, sources: Record<string, string> = app) {
  return Object.fromEntries(Object.entries(sources).map(([path, source]) => [prefix + path, source]));
}
function fixture(sources: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "ua-ruby-workspace-"));
  temporary.push(root);
  for (const [path, source] of Object.entries(sources)) {
    mkdirSync(dirname(join(root, path)), {recursive: true});
    writeFileSync(join(root, path), source);
  }
  const files = Object.keys(sources).map(path => path.includes("app/views/")
    ? {path, language: "html", fileCategory: "markup"} : {path, language: "ruby", fileCategory: "code"});
  return {root, files, resolve: () => createRubyWorkspaceDependencyResolver({projectRoot: root, files, plugin})};
}

describe("Ruby workspace contexts", () => {
  it("links Rails migration discovery to numbered files in each application's registered directories", () => {
    const registration = "config/initializers/migration_paths.rb";
    const migration = "db/migrate/001_add_accounts.rb";
    const extra = "db/after_release/003_backfill.engine.rb";
    const files = {
      "config/application.rb": "require 'active_record/railtie'\n" + application,
      [migration]: "class AddAccounts < ActiveRecord::Migration[7.0]; end",
      [extra]: "class Backfill < ActiveRecord::Migration; end",
      "db/after_release/helper.rb": "", "db/other/002_old.rb": "",
      [registration]: `unless ENV["SKIP_EXTRA"]
        Rails.application.config.paths["db"].each do |directory|
          path = Rails.root.join(directory, "after_release").to_s
          Rails.application.config.paths["db/migrate"] << path
        end
      end`,
    };
    const resolver = fixture({...nested("one/", files), ...nested("two/", files)}).resolve();
    const facts = (source: string) => resolver.getDependencies("one/" + source).filter(f => f.kind === "rails_migration");
    expect(facts("config/application.rb")).toEqual([{target: "one/" + migration, type: "depends_on",
      kind: "rails_migration", reference: "db/migrate", line: 1, resolution: "inferred"}]);
    expect(facts(registration)).toEqual([{target: "one/" + extra, type: "depends_on",
      kind: "rails_migration", reference: 'db/after_release unless ENV["SKIP_EXTRA"]', line: 4, resolution: "inferred"}]);
    expect(facts(migration)).toEqual([]);
  });

  it("follows a directly invoked, uniquely defined migration helper and retains its environment guard", () => {
    const source = "app/services/registry.rb", init = "config/initializers/boot.rb";
    const extra = "db/backfills/002_backfill.rb", standard = "db/migrate/001_setup.rb";
    const method = `def self.prepare(always: false)
  return if ENV["SKIP_BACKFILLS"] && !always
  Rails.application.config.paths["db"].each do |base|
    folder = Rails.root.join(base, "backfills").to_s
    unless Rails.application.config.paths["db/migrate"].include? folder
      Rails.application.config.paths["db/migrate"] << folder
      ActiveRecord::Migrator.migrations_paths << folder
    end
  end
end`;
    const load = (caller: string, body = method, additions = {}) => fixture({
      "config/application.rb": "require 'rails/all'\n" + application,
      [source]: "module Registry\n" + body + "\nend", [init]: caller, [extra]: "", [standard]: "", ...additions,
    }).resolve();
    const facts = (resolver: ReturnType<typeof load>, file = source) =>
      resolver.getDependencies(file).filter(f => f.kind === "rails_migration");
    const resolver = load("Registry.prepare\nRegistry.prepare");
    expect(resolver.getMethodCalls(init)).toContainEqual(expect.objectContaining({outcome: "resolved", target: source}));
    expect(facts(resolver)).toEqual([{target: extra, type: "depends_on", kind: "rails_migration",
      resolution: "inferred", reference: 'db/backfills unless ENV["SKIP_BACKFILLS"]', line: 7}]);
    for (const unresolved of [load(""), load("Registry.prepare(always: value)"), load("Registry.prepare if ready"),
      load("Registry.prepare", method.replace("    unless", "    folder.replace(other)\n    unless")),
      load("Registry.prepare", method.replace("include? folder", "include? other")),
      load("Registry.prepare", method.replace("always: false", "always: default")),
      load("Registry.prepare", method.replace('"backfills"', '"../backfills"')),
      load("Registry.prepare", method, {"app/services/registry/extension.rb":
        "module Registry; def self.prepare; end; module Extension; end; end"})]) {
      expect(facts(unresolved)).toEqual([]);
      expect(facts(unresolved, "config/application.rb").map(f => f.target)).toEqual([standard]);
    }
  });

  it("keeps helper files, dynamic directories and replaced migration paths out of inferred membership", () => {
    const path = "config/application.rb", init = "config/initializers/paths.rb";
    const load = (prefix: string, setup: string) => fixture({
      [path]: prefix + application, [init]: setup, "db/migrate/001_create.rb": "",
      "db/migrate/helper.rb": "", "db/extra/002_alter.rb": "",
    }).resolve();
    const migrations = (resolver: ReturnType<typeof load>, file = path) => resolver.getDependencies(file).filter(f => f.kind === "rails_migration");
    expect(migrations(load("", ""))).toEqual([]);
    const rails = "require 'rails/all'\n";
    expect(migrations(load(rails, 'ActiveRecord::Migrator.migrations_paths = ["db/extra"]'))).toEqual([]);
    expect(migrations(load(rails, 'ActiveRecord::Migrator.migrations_paths << ENV["DIR"]'), init)).toEqual([]);
    const appends = fixture({
      [path]: rails + "class App < Rails::Application; config.paths['db/migrate'] << 'db/extra'; end",
      "db/extra/002_alter.rb": "",
    }).resolve();
    expect(migrations(appends).map(f => f.target)).toEqual(["db/extra/002_alter.rb"]);
    expect(appends.contexts[0].blocked).toBe(false);
    expect(migrations(load(rails, 'ActiveRecord::Migrator.migrations_paths << "db/extra"'), init).map(f => f.target))
      .toEqual(["db/extra/002_alter.rb"]);
  });

  it("follows literal draw calls through reachable mapper scopes within the owning application", () => {
    const files = {
      ...app,
      "config/routes.rb": "Demo::Application.routes.draw { draw :accounts; draw name; other.draw :unused }",
      "config/routes/accounts.rb": "constraints(Access.new) { scope :private do; draw 'nested/audit'; end }",
      "config/routes/nested/audit.rb": "draw :accounts",
      "config/routes/unused.rb": "draw :accounts",
    };
    const resolver = fixture({...nested("service/", files), ...nested("other/", files)}).resolve();
    const reads = (p: string) => resolver.getDependencies("service/config/" + p)
      .filter(f => f.kind === "file_read").map(f => f.target);
    expect(reads("routes.rb")).toEqual(["service/config/routes/accounts.rb"]);
    expect(reads("routes/accounts.rb")).toEqual(["service/config/routes/nested/audit.rb"]);
    expect(reads("routes/nested/audit.rb")).toEqual(["service/config/routes/accounts.rb"]);
    expect(reads("routes/unused.rb")).toEqual([]);
  });

  it("uses the directory read by a custom mapper and leaves dynamic overrides unresolved", () => {
    const files = {
      ...app, "config/routes.rb": "Rails.application.routes.draw { draw :audit }",
      "config/routes/audit.rb": "", "config/sections/audit.rb": "",
    };
    const path = "config/initializers/router.rb";
    const make = (body: string) => fixture({...files, [path]: "class ActionDispatch::Routing::Mapper; def draw(name); " +
      body + "; end; end"}).resolve().getDependencies("config/routes.rb").filter(f => f.kind === "file_read");
    expect(make('instance_eval(File.read(Rails.root.join("config/sections/#{name}.rb")))').map(f => f.target))
      .toEqual(["config/sections/audit.rb"]);
    expect(make('custom_router.draw(name)')).toEqual([]);
  });

  it("keeps duplicate constants and routes local across sibling roots", () => {
    const f = fixture({
      ...nested("alpha/master/"), ...nested("beta/"),
      "alpha/master/config/routes.rb": "Demo::Application.routes.draw { resources :users }",
      "beta/app/models/only_beta.rb": "class OnlyBeta; end",
      "alpha/master/app/services/check.rb": "class Check; OnlyBeta.find; end",
    });
    const resolver = f.resolve();
    expect(resolver.failures).toEqual([]);
    for (const prefix of ["alpha/master/", "beta/"]) {
      expect(resolver.getDependencies(prefix + "app/controllers/users_controller.rb")).toEqual([
        expect.objectContaining({target: prefix + "app/models/user.rb", kind: "constant"}),
      ]);
      expect(resolver.getDependencies(prefix + "config/routes.rb")).toEqual([
        expect.objectContaining({target: prefix + "app/controllers/users_controller.rb", kind: "route"}),
      ]);
    }
    expect(resolver.getDependencies("alpha/master/app/services/check.rb")).toEqual([]);
    expect(resolver.diagnostics.some(d => d.code === "ambiguous_constant")).toBe(false);
    expect(resolver.contexts).toEqual([
      {root: "alpha/master", isRails: true, blocked: false}, {root: "beta", isRails: true, blocked: false},
    ]);
  });

  it("reads only the owning suite's inventoried .rspec helper defaults", () => {
    const spec = "spec/models/account_spec.rb";
    const suite = {
      "config/application.rb": application,
      "spec/spec_helper.rb": "RSpec.configure { |c| c.include FactoryBot::Syntax::Methods }",
      "spec/factories/accounts.rb": "FactoryBot.define { factory :account }",
      [spec]: "RSpec.describe Account do; let(:account) { create :account }; end",
    };
    const project = fixture({...nested("first/", suite), ...nested("second/", suite), "first/.rspec": "--require spec_helper"});
    expect(project.resolve().getDependencies("first/" + spec)).toContainEqual(
      expect.objectContaining({kind: "factory", target: "first/spec/factories/accounts.rb", resolution: "inferred"}));
    expect(project.resolve().getDependencies("second/" + spec)).toEqual([]);
    project.files.splice(project.files.findIndex(f => f.path === "first/.rspec"), 1);
    expect(project.resolve().getDependencies("first/" + spec)).toEqual([]);
  });

  it("isolates hosted engines' factories and RSpec configuration from the host", () => {
    const test = "spec/models/account_spec.rb";
    const factory = "test/factories/accounts.rb";
    const engine = "engines/ledger/";
    const suite = {
      [factory]: "FactoryGirl.define { factory :account }",
      "spec/factories.rb": "FactoryBot.define { factory :card }",
      "spec/spec_helper.rb": "RSpec.configure { |c| c.include FactoryBot::Syntax::Methods }",
      [test]: "describe Account do; let(:account) { FactoryGirl.create :account }; let(:card) { build :card }; end",
    };
    const resolver = fixture({
      ...app, ...suite, ...nested(engine, suite),
      [engine + "ledger.gemspec"]: "Gem::Specification.new",
      [engine + ".rspec"]: "--require spec_helper",
      [engine + "lib/ledger/engine.rb"]: "module Ledger; class Engine < Rails::Engine; end; end",
      "engines/unknown/test/factories/other.rb": "FactoryGirl.define { factory :account }",
      "gems/other/other.gemspec": "Gem::Specification.new",
      "gems/other/spec/isolated_spec.rb": "FactoryGirl.create :account",
    }).resolve();
    expect(resolver.getDependencies(test).filter(f => f.kind === "factory").map(f => f.target)).toEqual([factory]);
    expect(resolver.getDependencies(engine + test).filter(f => f.kind === "factory").map(f => f.target))
      .toEqual([engine + "spec/factories.rb", engine + factory]);
    expect(resolver.getDependencies("gems/other/spec/isolated_spec.rb")).toEqual([]);
  });

  it("uses each application's Gemfile for its own overlapping concern roots", () => {
    const sources = {
      "config/application.rb": application,
      "app/models/concerns/auditable.rb": "module Concerns::Auditable; end",
      "app/models/post.rb": "class Post; include Concerns::Auditable; end",
      "app/models/comment.rb": "class Comment < ExternalRecord; include Concerns::Auditable; end",
    };
    const f = fixture({
      ...sources, Gemfile: "gem 'rails', '~> 7.1'",
      ...nested("services/legacy/", {...sources, Gemfile: "gem 'rails', '~> 4.2.10'"}),
    });
    const resolver = f.resolve();
    expect(resolver.getDependencies("services/legacy/app/models/post.rb")).toEqual([
      expect.objectContaining({target: "services/legacy/app/models/concerns/auditable.rb", kind: "include"}),
    ]);
    expect(resolver.getDependencies("app/models/post.rb")).toEqual([]);
    expect(resolver.getDependencies("services/legacy/app/models/comment.rb")).toEqual([
      expect.objectContaining({target: "services/legacy/app/models/concerns/auditable.rb", kind: "include", resolution: "inferred"}),
    ]);
    const strict = createRubyWorkspaceDependencyResolver({projectRoot: f.root, files: f.files, plugin, mixinResolution: "strict"});
    expect(strict.getDependencies("services/legacy/app/models/comment.rb")).toEqual([]);
    expect(strict.diagnostics).toContainEqual(expect.objectContaining({
      path: "services/legacy/app/models/comment.rb", code: "unsupported_ancestor_lookup",
      candidateTarget: "services/legacy/app/models/concerns/auditable.rb",
    }));
    expect(resolver.diagnostics).toContainEqual(expect.objectContaining({
      path: "app/models/concerns/auditable.rb", code: "unsupported_constant_mapping",
    }));
  });

  it.each(["broken.rb", "config/application.rb"])("contains a parse failure in %s to its owning application", path => {
    const resolver = fixture({
      ...nested("good/"), ...nested("bad/"), ["bad/" + path]: "class Broken <",
    }).resolve();
    expect(resolver.failures).toEqual([expect.objectContaining({path: "bad/" + path, stage: "ruby-file-parse"})]);
    expect(resolver.getDependencies("bad/app/controllers/users_controller.rb")).toEqual([]);
    expect(resolver.getDependencies("good/app/controllers/users_controller.rb")).toEqual([
      expect.objectContaining({target: "good/app/models/user.rb"}),
    ]);
    expect(resolver.sources.has("bad/" + path)).toBe(false);
    expect(resolver.contexts.find(c => c.root === "bad")?.blocked).toBe(true);
  });

  it("contains unsafe configuration and rebases diagnostic locations", () => {
    const resolver = fixture({
      ...nested("good/"), ...nested("bad/"),
      "bad/config/application.rb": "module Demo; class Application < Rails::Application; config.autoload_paths += dynamic_roots; end; end",
    }).resolve();
    expect(resolver.failures).toEqual([]);
    expect(resolver.getDependencies("bad/app/controllers/users_controller.rb")).toEqual([]);
    expect(resolver.getDependencies("good/app/controllers/users_controller.rb")).not.toEqual([]);
    expect(resolver.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({path: "bad/config/application.rb", code: "unsupported_autoload_config", line: 1}),
      expect.objectContaining({path: "bad/config/application.rb", code: "ruby-context-blocked"}),
    ]));
  });

  it("separates nested dummy applications from the host and its engines", () => {
    const resolver = fixture({
      ...app, ...nested("engines/shop/spec/dummy/"),
      "engines/shop/lib/shop/engine.rb": "module Shop; class Engine < Rails::Engine; end; end",
      "engines/shop/app/models/shop/item.rb": "module Shop; class Item; end; end",
      "app/services/check.rb": "class Check; Shop::Item.find; end",
    }).resolve();
    expect(resolver.getDependencies("app/controllers/users_controller.rb")).toEqual([
      expect.objectContaining({target: "app/models/user.rb"}),
    ]);
    expect(resolver.getDependencies("app/services/check.rb")).toEqual([
      expect.objectContaining({target: "engines/shop/app/models/shop/item.rb"}),
    ]);
    expect(resolver.getDependencies("engines/shop/spec/dummy/config/routes.rb")).toEqual([
      expect.objectContaining({target: "engines/shop/spec/dummy/app/controllers/users_controller.rb"}),
    ]);
  });

  it("recognizes a nested standalone engine without treating ordinary Ruby as Rails", () => {
    const resolver = fixture({
      ...nested("packages/shop/", {
        "lib/shop/engine.rb": "module Shop; class Engine < Rails::Engine; end; end",
        "app/models/shop/item.rb": "module Shop; class Item; end; end",
        "app/services/shop/check.rb": "module Shop; class Check; Item.find; end; end",
      }),
      "ordinary/config/application.rb": "# Rails::Application is only a comment",
      "ordinary/app/models/user.rb": "class User; end",
      "ordinary/main.rb": "User.find",
    }).resolve();
    expect(resolver.getDependencies("packages/shop/app/services/shop/check.rb")).toEqual([
      expect.objectContaining({target: "packages/shop/app/models/shop/item.rb"}),
    ]);
    expect(resolver.getDependencies("ordinary/main.rb")).toEqual([]);
  });

  it("rebases configured roots without changing their application-relative meaning", () => {
    const resolver = fixture(nested("service/master/", {
      "config/application.rb": "module Demo; class Application < Rails::Application; config.autoload_paths << Rails.root.join('extras'); end; end",
      "extras/widget.rb": "class Widget; end",
      "app/services/check.rb": "class Check; Widget.find; end",
    })).resolve();
    expect(resolver.getDependencies("service/master/app/services/check.rb")).toEqual([
      expect.objectContaining({target: "service/master/extras/widget.rb"}),
    ]);
    expect(resolver.diagnostics).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("does not read an application root symlink that escapes the selected workspace", () => {
    const outside = fixture(app);
    const inside = fixture(nested("good/"));
    symlinkSync(outside.root, join(inside.root, "escape"), "dir");
    inside.files.push(...outside.files.map(file => ({...file, path: "escape/" + file.path})));
    const resolver = inside.resolve();
    expect([...resolver.sources.keys()].some(path => path.startsWith("escape/"))).toBe(false);
    expect(resolver.failures).toHaveLength(outside.files.length);
    expect(resolver.failures.every(f => f.path?.startsWith("escape/") && f.message.includes("boundary"))).toBe(true);
    expect(resolver.getDependencies("good/app/controllers/users_controller.rb")).not.toEqual([]);
  });

  it.skipIf(process.platform === "win32")("rejects a file symlink into a sibling application's context", () => {
    const f = fixture({...nested("alpha/"), ...nested("beta/")});
    symlinkSync(join(f.root, "beta/app/models/user.rb"), join(f.root, "alpha/app/models/copy.rb"));
    f.files.push({path: "alpha/app/models/copy.rb", language: "ruby", fileCategory: "code"});
    const resolver = f.resolve();
    expect(resolver.failures).toEqual([expect.objectContaining({path: "alpha/app/models/copy.rb", stage: "ruby-file-read"})]);
    expect(resolver.sources.has("alpha/app/models/copy.rb")).toBe(false);
    expect(resolver.getDependencies("alpha/app/controllers/users_controller.rb")).toEqual([]);
    expect(resolver.getDependencies("beta/app/controllers/users_controller.rb")).not.toEqual([]);
  });
});

describe("literal Rails controller renders", () => {
  const controller = "app/controllers/admin/orders_controller.rb";
  const edit = "app/views/admin/orders/edit.html.erb";
  const base = "app/controllers/application_controller.rb";
  const controllerSource = (body: string, ancestor = "ApplicationController") =>
    `module Admin\n class OrdersController < ${ancestor}\n  def update\n${body}\n  end\n end\nend`;
  const project = {
    "config/application.rb": application,
    [base]: "class ApplicationController < ActionController::Base; end",
    [controller]: controllerSource("render :edit\nrender partial: 'shared/row'\nrender 'admin/orders/edit'"),
    [edit]: "<%= order.id %>",
    "app/views/shared/_row.html.haml": "%span= row",
  };
  const renders = (resolver: ReturnType<typeof createRubyWorkspaceDependencyResolver>, path = controller) =>
    resolver.getDependencies(path).filter(fact => fact.kind === "render");

  it("uses only the owning application's complete template inventory in selective and full queries", () => {
    const suite = fixture({ ...nested("alpha/", project), ...nested("beta/", project) });
    const selective = suite.resolve();
    const selected = renders(selective, "alpha/" + controller);
    expect(selected).toEqual([
      { target: "alpha/" + edit, type: "depends_on", kind: "render", reference: "admin/orders/edit", line: 6 },
      { target: "alpha/" + edit, type: "depends_on", kind: "render", reference: "edit", line: 4 },
      { target: "alpha/app/views/shared/_row.html.haml", type: "depends_on", kind: "render", reference: "shared/row", line: 5 },
    ]);
    const full = suite.resolve();
    for (const file of suite.files) full.getDependencies(file.path);
    expect(renders(full, "alpha/" + controller)).toEqual(selected);
    expect(renders(full, "beta/" + controller).every(fact => fact.target.startsWith("beta/"))).toBe(true);

    suite.files.splice(suite.files.findIndex(file => file.path === "alpha/" + edit), 1);
    expect(renders(suite.resolve(), "alpha/" + controller).map(fact => fact.reference)).toEqual(["shared/row"]);
  });

  it.each(["edit.en.html.erb", "edit.html+phone.haml", "edit+phone.haml", "edit.json.jbuilder", "edit.html.slim"])(
    "suppresses an ambiguous basename when %s also exists", sibling => {
      const r = fixture({ ...project, ["app/views/admin/orders/" + sibling]: "" }).resolve();
      expect(renders(r).map(fact => fact.reference)).toEqual(["shared/row"]);
    },
  );

  it("skips dynamic lookups, other receivers, implicit renders, non-template options, and alternate scopes", () => {
    const r = fixture({ ...project, [controller]: controllerSource([
      'render json: :edit', 'render file: "edit"', 'render inline: "edit"', 'render params[:template]',
      'render "edit", variants: :phone', 'render :edit, formats: [:json]', 'other.render :edit',
      'format.json { render :edit }', 'other.instance_eval { render :edit }', 'render',
      'render "#{name}/edit"', 'render "../orders/edit"', 'render "edit.html"',
      'render action: :edit', 'render template: "admin/orders/edit"',
      'render template: "edit"', 'render action: "admin/orders/edit"', 'render partial: :edit',
    ].join("\n")) }).resolve();
    expect(renders(r).map(fact => fact.line).sort((a, b) => a! - b!)).toEqual([17, 18]);
  });

  it.each(["class ApplicationController; end", "class ApplicationController < UnknownController; end",
    "class ApplicationController < ActionController::Base; prepend_view_path 'themes'; end",
    "class ApplicationController < ActionController::Base; def render(*args); end; end"])(
    "rejects an unsupported or customized controller ancestry", source => {
      const r = fixture({ ...project, [base]: source }).resolve();
      expect(renders(r)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")("rejects a view root or template symlink outside the application", () => {
    const suite = fixture({ ...nested("alpha/", project), ...nested("beta/", project) });
    const alpha = join(suite.root, "alpha");
    const beta = join(suite.root, "beta");
    rmSync(join(alpha, edit));
    symlinkSync(join(beta, edit), join(alpha, edit));
    expect(renders(suite.resolve(), "alpha/" + controller).map(fact => fact.reference)).toEqual(["shared/row"]);
    rmSync(join(alpha, "app/views"), { recursive: true });
    symlinkSync(join(beta, "app/views"), join(alpha, "app/views"), "dir");
    expect(renders(suite.resolve(), "alpha/" + controller)).toEqual([]);
  });

  it("requires a controller declaration matching the path and never guesses a superclass view directory", () => {
    const r = fixture({ ...project, [controller]: controllerSource("render :fallback\nrender :edit").replace("OrdersController", "OtherController"),
      "app/views/application/fallback.html.erb": "" }).resolve();
    expect(renders(r)).toEqual([]);
    const child = fixture({ ...project, [controller]: controllerSource("render :fallback"),
      "app/views/application/fallback.html.erb": "" }).resolve();
    expect(renders(child)).toEqual([]);
  });
});
