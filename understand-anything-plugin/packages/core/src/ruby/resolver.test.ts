import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TreeSitterPlugin } from "../plugins/tree-sitter-plugin.js";
import { builtinLanguageConfigs } from "../languages/index.js";
import { createRubyDependencyResolver, type RubyDependencyResolver } from "./resolver.js";
import { extractRailsRouteDependencies } from "./rails-routes.js";
import { RubyInflections } from "./inflections.js";

let plugin: TreeSitterPlugin;
const temporary: string[] = [];
beforeAll(async () => {
  plugin = new TreeSitterPlugin(builtinLanguageConfigs.filter(c => c.id === "ruby"));
  await plugin.init();
});
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, {recursive:true,force:true}); });

const application = "module Demo; class Application < Rails::Application; end; end";
const record = "class ApplicationRecord < ActiveRecord::Base; end";
function setup(files: Record<string,string>, rails = true) {
  const root = mkdtempSync(join(tmpdir(), "ua-ruby-resolver-"));
  temporary.push(root);
  const sources = {...(rails ? {"config/application.rb": application, "app/models/application_record.rb":record} : {}), ...files};
  for (const [path,source] of Object.entries(sources)) {
    mkdirSync(dirname(join(root,path)), {recursive:true}); writeFileSync(join(root,path),source);
  }
  const inventory = Object.keys(sources).map(path => ({path, language:"ruby", fileCategory:"code"}));
  return {root, inventory, resolver:createRubyDependencyResolver({projectRoot:root,files:inventory,plugin})};
}
function targets(resolver: RubyDependencyResolver, path: string, kind?: string) {
  return resolver.getDependencies(path).filter(f => !kind || f.kind === kind).map(f => f.target);
}

describe("bounded Rails dependency resolver", () => {
  it("detects actual Rails declarations; ordinary Ruby never gets autoload roots", () => {
    const {resolver} = setup({"app/models/user.rb":"class User; end", "main.rb":"User.find; Rails.to_s"},false);
    expect(resolver.isRails).toBe(false);
    expect(resolver.getDependencies("main.rb")).toEqual([]);
    expect(resolver.diagnostics).toEqual([]);
  });

  it("resolves Rake consumers without using their declarations or failures as autoload evidence", () => {
    const {resolver} = setup({
      "app/models/user.rb": "class User; end",
      "config/initializers/probe.rake": "class TaskOnly < Rails::Engine; end; task(:probe) { User.find }",
      "app/models/user.rake": "class User; end",
      "lib/tasks/incomplete.rake": "class",
    });
    expect(resolver.inferenceBlocked).toBe(false);
    expect(resolver.failures).toEqual([expect.objectContaining({path: "lib/tasks/incomplete.rake", stage: "ruby-file-parse"})]);
    expect(resolver.resolveConstant("TaskOnly")).toBeNull();
    expect(targets(resolver, "config/initializers/probe.rake")).toEqual(["app/models/user.rb"]);
    expect(resolver.getDependencies("lib/tasks/incomplete.rake")).toEqual([]);
  });

  it("keeps test and task constant shadows local to their own source", () => {
    const {resolver} = setup({
      "app/models/user.rb": "class User; end",
      "app/services/auth/token.rb": "module Auth; class Token; end; end",
      "spec/helper.rb": `class Fixture
        User = Object
        User.new
        ::User.new
      end
      Auth = Object
      Auth::Token.new`,
      "lib/tasks/snapshot.rake": "class Disposable < External; User.new; ::User.new; end",
      "spec/auth.rb": "module Auth; class Probe; Token.new; end; end",
      "probe.rb": "User.new; Auth::Token.new",
    });
    for (const file of ["spec/helper.rb", "lib/tasks/snapshot.rake"]) {
      expect(resolver.getDependencies(file)).toEqual([expect.objectContaining({reference: "::User", target: "app/models/user.rb"})]);
    }
    expect(targets(resolver, "probe.rb")).toEqual(["app/models/user.rb", "app/services/auth/token.rb"]);
    expect(targets(resolver, "spec/auth.rb")).toEqual(["app/services/auth/token.rb"]);
  });

  it("links literal mounts between local Grape APIs in routing scopes", () => {
    const {resolver, root, inventory} = setup({
      "app/api/v1/root.rb": `module V1
        class Root < Grape::API
          group "shops" do
            resource :orders do
              mount V1::Orders
              mount ::V1::Absolute => "/v2"
              mount V1::NotAnApi
              mount ::V1::Absolute => computed_path
            end
          end
          def helper; mount V1::Orders; end
          helpers { mount V1::Orders }
          helpers V1::Formatting, ::V1::NotAnApi
        end
      end`,
      "app/api/v1/orders.rb": "module V1; class Orders < Grape::API; end; end",
      "app/api/v1/formatting.rb": "module V1::Formatting; end",
      "app/api/v1/absolute.rb": "class V1::Absolute < ::Grape::API; end",
      "app/api/v1/not_an_api.rb": "class V1::NotAnApi; end",
      "app/api/other.rb": "class Other; mount ::V1::Orders; end",
    });
    const routes = (r: RubyDependencyResolver) => r.getDependencies("app/api/v1/root.rb").filter(f => f.kind === "route");
    expect(routes(resolver)).toEqual([
      {target: "app/api/v1/absolute.rb", type: "routes", kind: "route", reference: "mount ::V1::Absolute", line: 6},
      {target: "app/api/v1/orders.rb", type: "routes", kind: "route", reference: "mount V1::Orders", line: 5, resolution: "inferred"},
    ]);
    expect(targets(resolver, "app/api/other.rb", "route")).toEqual([]);
    expect(resolver.diagnostics.some(d => d.path === "app/api/v1/root.rb" && d.line === 5)).toBe(false);
    const strict = createRubyDependencyResolver({projectRoot:root, files:inventory, plugin, mixinResolution:"strict"});
    expect(routes(strict)).toEqual([routes(resolver)[0]]);
    expect(targets(resolver, "app/api/v1/root.rb", "grape_helper")).toEqual(["app/api/v1/formatting.rb"]);
    expect(targets(strict, "app/api/v1/root.rb", "grape_helper")).toEqual([]);
  });

  it("corroborates absolute Grape mounts with differently cased acronym declarations", () => {
    const source = "lib/api/api.rb", target = "lib/api/votes.rb";
    const routes = "Rails.application.routes.draw { mount API::API => '/' }";
    const files = {
      "config/application.rb": "class Application < Rails::Application; config.eager_load_paths << 'lib'; end",
      [source]: "module API; class API < Grape::API; mount ::API::Votes; end; end",
      [target]: "module API; class Votes < Grape::API; end; end",
      "config/routes.rb": routes,
    };
    const {resolver, root, inventory} = setup(files);
    expect(resolver.getDependencies(source)).toContainEqual({target, type: "routes", kind: "route",
      reference: "mount ::API::Votes", line: 1, resolution: "inferred"});
    expect(extractRailsRouteDependencies({path: "config/routes.rb", source: routes, plugin, resolver}).dependencies)
      .toContainEqual(expect.objectContaining({target: source, kind: "route", resolution: "inferred"}));
    expect(resolver.resolveConstant("::API::Votes")).toBeNull();
    const strict = createRubyDependencyResolver({projectRoot: root, files: inventory, plugin, mixinResolution: "strict"});
    expect(targets(strict, source, "route")).toEqual([]);
    const conflicts: Record<string, string>[] = [
      {"app/models/api/votes.rb": "module Api; class Votes; end; end"},
      {"config/initializers/alias.rb": "API = Other"},
      {"config/initializers/duplicate.rb": "module API; class Votes < Grape::API; end; end"},
      {"lib/api/votes.rb": "class API::Votes < Other; end"},
      {"lib/api/api.rb": "module API; class API < Grape::API; mount API::Votes; end; end"},
    ];
    for (const additions of conflicts) expect(targets(setup({...files, ...additions}).resolver, source, "route")).toEqual([]);
  });

  it("uses public module functions as evidence at Ruby receiver calls", () => {
    const {resolver} = setup({
      "app/services/formatter.rb": `module Formatter
        def format; end
        module_function :format
        module_function
        def parse; end
        def hidden; end
        private_class_method :hidden
        public
        def instance_only; end
      end`,
      "app/services/consumer.rb": `class Consumer < External
        Formatter.format
        Formatter.parse
        Formatter.hidden
        Formatter.instance_only
      end`,
    });
    const facts = resolver.getDependencies("app/services/consumer.rb");
    expect(facts.map(f => f.reference)).toEqual(["Formatter.format", "Formatter.parse"]);
    expect(facts.every(f => f.resolution === "inferred")).toBe(true);
  });

  it("finds conventional models/controllers, nested concerns, superclass and distinct include/extend", () => {
    const {resolver} = setup({
      "app/controllers/application_controller.rb":"class ApplicationController < ActionController::Base; end",
      "app/controllers/users_controller.rb":"class UsersController < ApplicationController; include Trackable; extend Helper; def show; User.find(1); end; end",
      "app/models/user.rb":"class User < ApplicationRecord; end",
      "app/models/concerns/trackable.rb":"module Trackable; include Auditable; end",
      "app/models/concerns/auditable.rb":"module Auditable; end",
      "app/controllers/concerns/helper.rb":"module Helper; end",
      "lib/hidden.rb":"class Hidden; end",
      "app/services/check.rb":"class Check; Hidden.run; Concerns::Trackable.run; end",
    });
    expect(resolver.failures).toEqual([]);
    expect(resolver.getDependencies("app/controllers/users_controller.rb")).toEqual(expect.arrayContaining([
      expect.objectContaining({target:"app/controllers/application_controller.rb",type:"inherits",kind:"superclass"}),
      expect.objectContaining({target:"app/models/user.rb",type:"depends_on",kind:"constant"}),
      expect.objectContaining({target:"app/models/concerns/trackable.rb",type:"depends_on",kind:"include"}),
      expect.objectContaining({target:"app/controllers/concerns/helper.rb",type:"depends_on",kind:"extend"}),
    ]));
    expect(targets(resolver,"app/models/concerns/trackable.rb","include")).toEqual(["app/models/concerns/auditable.rb"]);
    expect(targets(resolver,"app/services/check.rb")).toEqual([]);
  });

  it("resolves declared concerns through either classic autoload root", () => {
    const {resolver} = setup({
      "Gemfile": "gem 'rails', '~> 4.2.10'",
      "config/application.rb": "class Application < Rails::Application; config.autoload_paths << 'app/models/concerns'; end",
      "app/models/item.rb": `class Item < ApplicationRecord
        include Concerns::Item::LabelIndex
        include Concerns::Annotating
        extend Trackable
      end`,
      "app/models/concerns/item/label_index.rb": "module Concerns::Item::LabelIndex; end",
      "app/models/concerns/annotating.rb": "module Concerns; module Annotating; end; end",
      "app/models/concerns/trackable.rb": "module Trackable; end; module Unrelated; end",
    });
    expect(targets(resolver, "app/models/item.rb", "include")).toEqual([
      "app/models/concerns/annotating.rb", "app/models/concerns/item/label_index.rb",
    ]);
    expect(targets(resolver, "app/models/item.rb", "extend")).toEqual(["app/models/concerns/trackable.rb"]);
    for (const name of ["Item::LabelIndex", "Annotating", "Concerns::Trackable", "Unrelated"]) {
      expect(resolver.resolveConstant(name)).toBeNull();
    }
    expect(resolver.diagnostics).toEqual([]);
  });

  it("indexes declared acronym spellings by their classic Rails require paths", () => {
    const files = {
      "app/api/svg_stamp.rb": "class SVGStamp; end",
      "app/services/qr/badge.rb": "module QR; class Badge; end; end",
      "app/services/api/restful_client.rb": "module API; class RESTfulClient; end; end",
      "config/initializers/inflections.rb": "ActiveSupport::Inflector.inflections(:en) { |i| i.acronym 'RESTful' }",
    };
    const classic = setup({...files, Gemfile: "gem 'rails', '~> 4.2'"}).resolver;
    expect(classic.resolveConstant("SVGStamp")).toBe("app/api/svg_stamp.rb");
    expect(classic.resolveConstant("QR::Badge")).toBe("app/services/qr/badge.rb");
    expect(classic.resolveConstant("API::RESTfulClient")).toBe("app/services/api/restful_client.rb");
    expect(classic.resolveConstant("SvgStamp")).toBeNull();
    expect(setup(files).resolver.resolveConstant("QR::Badge")).toBeNull();
    const collision = setup({...files, Gemfile: "gem 'rails', '5.2'", "app/models/svg_stamp.rb": "class SvgStamp; end"}).resolver;
    expect(collision.resolveConstant("SVGStamp")).toBeNull();
  });

  it.each([
    ["", true],
    ["config.load_defaults '5.2'", true],
    ["config.load_defaults 6.0", false],
    ["config.autoloader = :zeitwerk", false],
    ["config.load_defaults '6.1'; config.autoloader = :classic", true],
    ["config.autoloader = :zeitwerk; config.load_defaults 5.2", false],
  ])("uses Rails 6 loader configuration for acronym declarations: %s", (settings, classic) => {
    const {resolver} = setup({
      Gemfile: "gem 'rails', '~> 6.1.0'",
      "config/application.rb": `class App < Rails::Application; ${settings}; end`,
      "app/services/pdf_cache.rb": "class PDFCache; end",
    });
    expect(resolver.inferenceBlocked).toBe(false);
    expect(resolver.resolveConstant("PDFCache")).toBe(classic ? "app/services/pdf_cache.rb" : null);
  });

  it.each(["config.load_defaults ENV['VERSION']", "config.autoloader = :zeitwerk if enabled?"])(
    "retains uncertainty when Rails 6 mode depends on runtime configuration: %s", settings => {
      const {resolver} = setup({
        Gemfile: "gem 'rails', '~> 6.0.3'",
        "config/application.rb": `class App < Rails::Application; ${settings}; end`,
      });
      expect(resolver.inferenceBlocked).toBe(true);
    },
  );

  it("uses overlapping configured classic roots and preserves competing paths", () => {
    const {resolver} = setup({
      "Gemfile": "gem 'rails', '5.2.8'",
      "config/application.rb": "class Application < Rails::Application; config.autoload_paths += ['lib', 'lib/toolbox']; end",
      "lib/toolbox/event.rb": "module Toolbox; class Event; end; end",
      "lib/toolbox/job.rb": "class Job; end",
      "lib/toolbox/legacy.rb": "module Toolbox::Legacy; end",
      "app/services/toolbox/legacy.rb": "module Unrelated; end",
      "probe.rake": "Toolbox::Event.new; Job.new; Toolbox::Legacy.run",
    });
    expect(targets(resolver, "probe.rake")).toEqual(["lib/toolbox/event.rb", "lib/toolbox/job.rb"]);
    expect(resolver.resolveConstant("Event")).toBeNull();
    expect(resolver.resolveConstant("Toolbox::Job")).toBeNull();
    expect(resolver.diagnostics).toContainEqual(expect.objectContaining({
      code: "ambiguous_autoload_root", message: expect.stringContaining("Toolbox::Legacy"),
    }));
  });

  it("resolves an explicitly required module only for a later mixin in that consumer", () => {
    const target = "app/mailers/concerns/legacy.rb";
    const {resolver} = setup({
      "Gemfile": "gem 'rails', '~> 4.2.10'",
      [target]: "module MailDelivery; end",
      "app/mailers/daily.rb": "require_relative 'concerns/legacy'; class Daily; include MailDelivery; end",
      "app/mailers/nested/weekly.rb": "require_relative '../concerns/legacy.rb'\nmodule Nested; class Weekly; extend ::MailDelivery; end; end",
      "app/mailers/before.rb": "class Before; include MailDelivery; end; require_relative 'concerns/legacy'",
      "app/mailers/other.rb": "class Other; include MailDelivery; end",
      "app/mailers/dynamic.rb": "require_relative 'concerns/legacy' if enabled?; class Dynamic; include MailDelivery; end",
      "app/mailers/shadow.rb": "require_relative 'concerns/legacy'; class Shadow; MailDelivery = Object; include MailDelivery; end",
      "app/mailers/external.rb": "require_relative 'concerns/legacy'; class External < UnknownBase; include MailDelivery; end",
      "lib/private/provider.rb": "module AnotherMixin; end",
      "lib/consumer.rb": "require_relative 'private/provider'; class Consumer; include AnotherMixin; end",
    });
    expect(targets(resolver, "app/mailers/daily.rb", "include")).toEqual([target]);
    expect(targets(resolver, "app/mailers/nested/weekly.rb", "extend")).toEqual([target]);
    expect(targets(resolver, "lib/consumer.rb", "include")).toEqual(["lib/private/provider.rb"]);
    for (const name of ["before", "other", "dynamic", "shadow", "external"]) {
      expect(targets(resolver, `app/mailers/${name}.rb`, "include")).toEqual([]);
    }
    expect(resolver.resolveConstant("MailDelivery")).toBeNull();
    expect(resolver.diagnostics).toContainEqual(expect.objectContaining({path: target, code: "unsupported_constant_mapping"}));
  });

  it("rejects a required mixin with conflicting or conditional providers", () => {
    const {resolver} = setup({
      "lib/addon.rb": "module Addon; end",
      "lib/other.rb": "module Addon; end",
      "lib/conditional.rb": "module Sometimes; end if enabled?",
      "lib/conflict.rb": "require_relative 'addon'; require_relative 'other'; class Conflict; include Addon; end",
      "lib/probe.rb": "require_relative 'conditional'; class Probe; extend Sometimes; end",
    });
    expect(targets(resolver, "lib/conflict.rb", "include")).toEqual([]);
    expect(targets(resolver, "lib/probe.rb", "extend")).toEqual([]);
  });

  it("keeps canonical and lexical mixins when explicit loads also declare unrelated constants", () => {
    const {resolver} = setup({
      "app/models/addon.rb": "module Addon; end; module Addon; def run; end; end",
      "lib/helpers.rb": "module Helper; end",
      "lib/other_addon.rb": "module Addon; end",
      "app/models/host/addon.rb": "module Host::Addon; end",
      "app/models/probe.rb": "require_relative 'addon'; require_relative '../../lib/helpers'; class Probe; include Addon; end",
      "app/models/host.rb": "require_relative 'addon'; require_relative '../../lib/other_addon'; class Host; include Addon; end",
      "lib/shadows.rb": "module WithShadow::Addon; end",
      "app/models/with_shadow.rb": "require_relative 'addon'; require_relative '../../lib/shadows'; class WithShadow; include Addon; end",
    });
    expect(targets(resolver, "app/models/probe.rb", "include")).toEqual(["app/models/addon.rb"]);
    expect(targets(resolver, "app/models/host.rb", "include")).toEqual(["app/models/host/addon.rb"]);
    expect(targets(resolver, "app/models/with_shadow.rb", "include")).toEqual([]);
  });

  it.each([
    ["3.2.22", false, false], ["4.2.10", true, false], ["5.2.8", true, true],
  ] as const)("uses the conventional concerns directories for Rails %s", (version, modelRoot, jobRoot) => {
    const {resolver} = setup({
      Gemfile: `gem 'rails', '~> ${version}'`,
      "config/application.rb": "class Application < Rails::Application; config.autoload_paths << 'app/services/concerns'; end",
      "app/models/concerns/auditable.rb": "module Auditable; end",
      "app/jobs/concerns/retryable.rb": "module Retryable; end",
      "app/jobs/concerns/traceable.rb": "module Concerns::Traceable; end",
      "app/services/concerns/observable.rb": "module Observable; end",
    });
    expect(resolver.resolveConstant("Auditable")).toBe(modelRoot ? "app/models/concerns/auditable.rb" : null);
    expect(resolver.resolveConstant("Retryable")).toBe(jobRoot ? "app/jobs/concerns/retryable.rb" : null);
    expect(resolver.resolveConstant("Concerns::Traceable")).toBe("app/jobs/concerns/traceable.rb");
    expect(resolver.resolveConstant("Observable")).toBe("app/services/concerns/observable.rb");
  });

  it("distinguishes an inferred classic concern from its exact absolute spelling and honors strict mode", () => {
    const {resolver, root, inventory} = setup({
      "Gemfile": "gem 'rails', '~> 4.2.10'",
      "config/initializers/external.rb": "module ActiveRecord; class Base; include External::Mixin; end; end",
      "app/models/concerns/item/label_index.rb": "module Concerns::Item::LabelIndex; end",
      "app/models/item.rb": `class Item < ActiveRecord::Base
        include Concerns::Item::LabelIndex
        include ::Concerns::Item::LabelIndex
      end`,
    });
    const path = "app/models/item.rb";
    const name = "Concerns::Item::LabelIndex";
    const target = "app/models/concerns/item/label_index.rb";
    const exact = {kind: "include", type: "depends_on", reference: "::" + name, line: 3, target};
    expect(resolver.getDependencies(path)).toEqual([exact, {
      kind: "include", type: "depends_on", reference: name, line: 2, target, resolution: "inferred",
    }]);
    expect(resolver.diagnostics.some(d => d.path === path)).toBe(false);
    expect(resolver.resolveConstant(name, {path, nesting: ["Item"]})).toBeNull();
    const strict = createRubyDependencyResolver({projectRoot: root, files: inventory, plugin, mixinResolution: "strict"});
    expect(strict.getDependencies(path)).toEqual([exact]);
    expect(strict.diagnostics).toContainEqual(expect.objectContaining({
      code: "unsupported_ancestor_lookup", path: "app/models/item.rb", line: 2,
      candidateTarget: "app/models/concerns/item/label_index.rb",
    }));
  });

  it("uses an explicit ActiveSupport concern declaration as evidence for a bare mixin", () => {
    const {resolver, root, inventory} = setup({
      "app/concerns/resettable.rb": "module Resettable; extend ::ActiveSupport::Concern; end",
      "app/models/report.rb": "class Report < External; include Resettable; end",
      "app/models/nested.rb": "class Nested < External; Resettable = Other; include Resettable; end",
      "app/models/auth.rb": "class Auth < Devise::Base; include Resettable; end",
    });
    expect(resolver.getDependencies("app/models/report.rb")).toContainEqual({
      type: "depends_on", kind: "include", reference: "Resettable", target: "app/concerns/resettable.rb", line: 1, resolution: "inferred",
    });
    for (const path of ["app/models/nested.rb", "app/models/auth.rb"]) expect(targets(resolver, path, "include")).toEqual([]);
    const strict = createRubyDependencyResolver({projectRoot:root, files:inventory, plugin, mixinResolution:"strict"});
    expect(targets(strict, "app/models/report.rb", "include")).toEqual([]);
  });

  it("recognizes controller concerns when an initializer reopens the framework module", () => {
    const target = "app/controllers/concerns/accepts_invites.rb";
    const controller = "app/controllers/confirmations_controller.rb";
    const files = {
      [target]: "module AcceptsInvites; extend ActiveSupport::Concern; end",
      [controller]: "class ConfirmationsController < Devise::ConfirmationsController; include AcceptsInvites; end",
      "config/initializers/concern.rb": "module ActiveSupport; module Concern; prepend Features; end; end",
    };
    const {resolver, inventory, root} = setup(files);
    expect(resolver.getDependencies(controller)).toContainEqual(expect.objectContaining({target, kind: "include", resolution: "inferred"}));
    const strict = createRubyDependencyResolver({projectRoot: root, files: inventory, plugin, mixinResolution: "strict"});
    expect(targets(strict, controller, "include")).toEqual([]);
    const conflicts: Record<string, string>[] = [
      {"app/services/active_support/concern.rb": "module ActiveSupport::Concern; end"},
      {"config/initializers/shadow.rb": "module Devise; class ConfirmationsController; AcceptsInvites = Other; end; end"},
      {"app/controllers/confirmations_controller.rb": "class ConfirmationsController < Devise::ConfirmationsController; include arbitrary; include AcceptsInvites; end"},
    ];
    for (const additions of conflicts) expect(targets(setup({...files, ...additions}).resolver, controller, "include")).toEqual([]);
  });

  it("only infers unique, qualified mixin modules without a known lexical or inherited shadow", () => {
    const {resolver} = setup({
      "app/models/features/tracking.rb": "module Features::Tracking; end",
      "app/models/features/colliding.rb": "module Features::Colliding; end",
      "app/services/features/colliding.rb": "module Features::Colliding; end",
      "app/models/features/widget.rb": "class Features::Widget; end",
      "app/models/simple.rb": "module Simple; end",
      "app/models/shadow.rb": "module Shadow; module Features; end; end",
      "app/models/probe.rb": `class Probe < External
        extend Features::Tracking
        Features::Tracking.inspect
        extend Features::Colliding
        extend Features::Widget
        extend Simple
        extend Features::Alias
      end`,
      "app/models/inherited.rb": `class Inherited
        include External
        include Shadow
        extend Features::Tracking
      end`,
      "app/models/lexical.rb": `class Lexical < External
        module Features; end
        extend Features::Tracking
      end`,
      "config/initializers/alias.rb": "module Features; Alias = Tracking; end",
      "app/models/features/alias.rb": "module Features::Alias; end",
    });
    expect(resolver.getDependencies("app/models/probe.rb")).toEqual([
      expect.objectContaining({kind: "extend", reference: "Features::Tracking", line: 2, resolution: "inferred"}),
    ]);
    for (const file of ["inherited", "lexical"]) {
      expect(targets(resolver, `app/models/${file}.rb`, "extend")).toEqual([]);
    }
    expect(resolver.diagnostics.filter(d => d.candidateTarget)).toEqual([]);
  });

  it("keeps dynamic and external Devise ancestry strict while following proven lexical and absolute references", () => {
    const target = "app/models/features/tracking.rb";
    const {resolver} = setup({
      [target]: "module Features::Tracking; end",
      "config/initializers/devise.rb": "module Devise; class CallbacksController; end; end",
      "app/controllers/base_controller.rb": "class BaseController < ::Devise::CallbacksController; end",
      "app/controllers/callbacks_controller.rb": `class CallbacksController < BaseController
        include MyGem::Behavior
        include Features::Tracking
        include ::Features::Tracking
      end`,
      "app/models/dynamic.rb": "class Dynamic; include configurable_module; include Features::Tracking; end",
      "app/models/admin/features/tracking.rb": "module Admin; module Features; module Tracking; end; end; end",
      "app/controllers/admin/known_controller.rb": "module Admin; class KnownController < Devise::Other; include Features::Tracking; end; end",
    });
    expect(resolver.getDependencies("app/controllers/callbacks_controller.rb").filter(f => f.kind === "include")).toEqual([
      {kind: "include", type: "depends_on", target, reference: "::Features::Tracking", line: 4},
    ]);
    expect(resolver.getDependencies("app/models/dynamic.rb")).toEqual([]);
    expect(resolver.getDependencies("app/controllers/admin/known_controller.rb")).toEqual([
      {kind: "include", type: "depends_on", target: "app/models/admin/features/tracking.rb", reference: "Features::Tracking", line: 1},
    ]);
    expect(resolver.diagnostics.filter(d => d.candidateTarget).map(d => [d.path, d.line, d.candidateTarget])).toEqual([
      ["app/controllers/callbacks_controller.rb", 3, target], ["app/models/dynamic.rb", 1, target],
    ]);
  });

  it("inspects preceding explicit loads for shadows before inferring a qualified mixin", () => {
    const target = "app/models/features/tracking.rb";
    const {resolver} = setup({
      [target]: "module Features::Tracking; end",
      "lib/shadow.rb": "class Host; Features = Other; end",
      "lib/replacement.rb": "module Features; Tracking = Other; end",
      "app/models/host.rb": "require_relative '../../lib/shadow'; class Host < External; include Features::Tracking; end",
      "app/models/replaced.rb": "require_relative '../../lib/replacement'; class Replaced < External; include Features::Tracking; end",
      "app/models/plain.rb": "class Plain < External; include Features::Tracking; end",
    });
    expect(resolver.getDependencies("app/models/host.rb")).toEqual([]);
    expect(resolver.getDependencies("app/models/replaced.rb")).toEqual([]);
    expect(resolver.getDependencies("app/models/plain.rb")).toEqual([
      expect.objectContaining({kind: "include", target, resolution: "inferred"}),
    ]);
    expect(resolver.diagnostics.filter(d => d.candidateTarget)).toEqual([]);
  });

  it.each([
    "", "gem 'rails', '~> 7.0'", "gem 'rails', '>= 4.2'", "gem 'rails', rails_version",
    "gem 'rails', '~> 4.2' if enabled?", "gem 'rails', '5'\ngem 'rails', '7' if enabled?",
  ])("requires an unconditional classic Rails requirement for alternate roots: %s", manifest => {
    const {resolver} = setup({
      "Gemfile": manifest,
      "app/models/concerns/trackable.rb": "module Concerns::Trackable; end",
      "probe.rb": "Concerns::Trackable.run",
    });
    expect(targets(resolver, "probe.rb")).toEqual([]);
    expect(resolver.diagnostics).toContainEqual(expect.objectContaining({code: "unsupported_constant_mapping"}));
  });

  it("preserves lexical nesting rather than splitting a compact namespace", () => {
    const {resolver} = setup({
      "app/models/admin/user.rb":"module Admin; class User < ApplicationRecord; end; end",
      "app/services/admin/nested.rb":"module Admin; class Nested; User.find; end; end",
      "app/services/admin/compact.rb":"class Admin::Compact; User.find; end",
      "app/services/top.rb":"class Top; User.find; end",
    });
    expect(targets(resolver,"app/services/admin/nested.rb")).toEqual(["app/models/admin/user.rb"]);
    expect(targets(resolver,"app/services/admin/compact.rb")).toEqual([]);
    expect(targets(resolver,"app/services/top.rb")).toEqual([]);
  });

  it("does not independently autoload unrelated classes beside a matching declaration", () => {
    const {resolver} = setup({
      "app/services/provider.rb":"class Provider; class Item; end; end; class Extra; end",
      "app/services/probe.rb":"class Probe; Provider::Item.new; Extra.new; end",
    });
    expect(resolver.resolveConstant("Extra")).toBeNull();
    expect(resolver.resolveConstant("Provider::Item")).toBe("app/services/provider.rb");
    expect(resolver.getDependencies("app/services/probe.rb")).toEqual([
      expect.objectContaining({target:"app/services/provider.rb",reference:"Provider::Item"}),
    ]);
  });

  it("distinguishes relative and leading :: references and stops at a shadowing namespace", () => {
    const {resolver} = setup({
      "app/models/admin/user.rb":"module Admin; class User < ApplicationRecord; end; end",
      "app/models/other/admin/user.rb":"module Other; module Admin; class User < ApplicationRecord; end; end; end",
      "app/services/other/probe.rb":"module Other; class Probe; Admin::User.find; ::Admin::User.find; end; end",
      "app/services/outer/admin.rb":"module Outer; module Admin; end; end",
      "app/services/outer/probe.rb":"module Outer; class Probe; Admin::User.find; end; end",
    });
    expect(targets(resolver,"app/services/other/probe.rb")).toEqual(["app/models/admin/user.rb","app/models/other/admin/user.rb"]);
    expect(targets(resolver,"app/services/outer/probe.rb")).toEqual([]);
  });

  it("rejects collisions, reopened classes, aliases, and local constant shadowing", () => {
    const {resolver} = setup({
      "app/models/user.rb":"class User < ApplicationRecord; end",
      "app/services/user.rb":"class User; end",
      "app/models/person.rb":"class Person < ApplicationRecord; end",
      "app/services/reopen.rb":"class Person; end",
      "app/models/thing.rb":"class Thing < ApplicationRecord; end",
      "app/services/alias.rb":"Thing = Object",
      "app/models/item.rb":"class Item < ApplicationRecord; end",
      "app/services/probe.rb":"class Probe; Item = 123; User.find; Person.find; Thing.find; Item.find; end",
    });
    expect(targets(resolver,"app/services/probe.rb")).toEqual([]);
    expect(resolver.diagnostics.map(d=>d.code)).toContain("ambiguous_constant");
    expect(resolver.diagnostics.map(d=>d.code)).toContain("unsupported_constant_assignment");
  });

  it("retains a model's identity when a child file opens it only as a namespace", () => {
    const {resolver} = setup({
      "app/models/user.rb": "class User; end",
      "app/models/account.rb": "class Account < ApplicationRecord; belongs_to :user; end",
      "app/models/account/entry.rb": "class Account; class Entry; end; end",
      "probe.rb": "Account.all; Account::Entry.new",
    });
    expect(targets(resolver, "probe.rb")).toEqual(["app/models/account.rb", "app/models/account/entry.rb"]);
    expect(targets(resolver, "app/models/account.rb", "association")).toEqual(["app/models/user.rb"]);
  });

  it("keeps active, conditional, or incompatible class reopenings ambiguous", () => {
    for (const source of [
      "class Account; include External; class Entry; end; end",
      "class Account; class Entry; end; end if enabled?",
      "class Account < Something; class Entry; end; end",
    ]) {
      const {resolver} = setup({
        "app/models/account.rb": "class Account; end",
        "app/models/account/entry.rb": source,
      });
      expect(resolver.resolveConstant("Account::Entry")).toBeNull();
    }
  });

  it("does not fabricate mappings for mismatched filenames or dynamic declarations", () => {
    const {resolver} = setup({
      "app/models/html_parser.rb":"class HTMLParser; end",
      "app/models/user.rb":"if enabled?; class User; end; end",
      "app/services/probe.rb":"class Probe; HTMLParser.run; HtmlParser.run; User.find; end",
    });
    expect(targets(resolver,"app/services/probe.rb")).toEqual([]);
    expect(resolver.diagnostics.map(d=>d.code)).toContain("unsupported_constant_mapping");
    expect(resolver.diagnostics.map(d=>d.code)).toContain("unsupported_conditional_declaration");
  });

  it("resolves namespaced literal reads but does not infer namespaces, aliases or conditional values from them", () => {
    const {resolver} = setup({
      "app/services/settings.rb": `module Settings
        FEATURE = 'enabled'.freeze
        OPTIONS = {cache: true}
        ALIAS = User
        MAYBE = 1 if enabled?
        REPLACED = 1
      end`,
      "config/initializers/values.rb": "module Settings; REPLACED = 2; end",
      "probe.rb": "Settings::FEATURE; Settings::OPTIONS; Settings::FEATURE::Child; Settings::ALIAS; Settings::MAYBE; Settings::REPLACED",
    });
    expect(resolver.getDependencies("probe.rb").map(f => f.reference)).toEqual(["Settings::FEATURE", "Settings::OPTIONS"]);
    expect(resolver.resolveConstant("Settings::FEATURE")).toBeNull();
  });

  it("tracks literal serializer options and custom validators in their Ruby scope", () => {
    const {resolver} = setup({
      "app/serializers/admin/item_serializer.rb": "class Admin::ItemSerializer < ActiveModel::Serializer; end",
      "app/serializers/catalog_serializer.rb": "class CatalogSerializer < ActiveModel::Serializer; has_many :items, serializer: Admin::ItemSerializer; end",
      "app/serializers/shadowed.rb": "class Shadowed < ActiveModel::Serializer; Admin = other; has_many :items, serializer: Admin::ItemSerializer; end",
      "app/validators/label_code_validator.rb": "class LabelCodeValidator < ActiveModel::EachValidator; end",
      "app/validators/other_validator.rb": "class OtherValidator; end",
      "app/models/item.rb": "class Item < ActiveRecord::Base; validates :code, label_code: true, other: true, presence: true; end",
    });
    expect(resolver.getDependencies("app/serializers/catalog_serializer.rb")).toContainEqual(
      expect.objectContaining({kind: "serializer", target: "app/serializers/admin/item_serializer.rb", resolution: "inferred"}));
    expect(targets(resolver, "app/serializers/shadowed.rb", "serializer")).toEqual([]);
    expect(targets(resolver, "app/models/item.rb", "validator")).toEqual(["app/validators/label_code_validator.rb"]);
  });

  it("resolves the file that assigns values in loaded Rails initializers", () => {
    const {resolver} = setup({
      "config/initializers/gateway.rb": "module Gateway; PLACEHOLDER = 'proxy'.freeze; TOKEN = ENV['TOKEN']; end",
      "config/initializers/default.rb": "DEFAULT_PORT = 80",
      "config/examples/config/initializers/sample.rb": "SAMPLE_KEY = 1",
      "probe.rb": "Gateway::PLACEHOLDER; DEFAULT_PORT; Gateway::TOKEN; SAMPLE_KEY",
    });
    expect(resolver.getDependencies("probe.rb").map(f => [f.reference, f.target])).toEqual([
      ["DEFAULT_PORT", "config/initializers/default.rb"],
      ["Gateway::PLACEHOLDER", "config/initializers/gateway.rb"],
      ["Gateway::TOKEN", "config/initializers/gateway.rb"],
    ]);
  });

  it("locates unique schema and type assignments without evaluating their builders", () => {
    const {resolver} = setup({
      "app/graphql/graph/schema.rb": "module Graph; Schema = GraphQL::Schema.define { query Types::Root }; end",
      "app/graphql/graph/types/root.rb": "module Graph; Types::Root = GraphQL::ObjectType.define {}; end",
      "app/graphql/graph/other.rb": "module Graph; Wrong::Name = build; end",
      "app/graphql/graph/conflict.rb": "module Graph; Conflict = build; end",
      "config/initializers/conflict.rb": "module Graph; Conflict = replacement; end",
      "probe.rb": "Graph::Schema.execute; Graph::Types::Root; Graph::Wrong::Name; Graph::Conflict; Graph::Schema::Child",
    });
    expect(targets(resolver, "probe.rb")).toEqual(["app/graphql/graph/schema.rb", "app/graphql/graph/types/root.rb"]);
    expect(targets(resolver, "app/graphql/graph/schema.rb")).toEqual(["app/graphql/graph/types/root.rb"]);
    expect(resolver.resolveConstant("Graph::Schema")).toBeNull();
  });

  it("extracts constant reads from initializers without turning assigned aliases into autoload targets", () => {
    const {resolver} = setup({
      "app/models/user.rb": "class User; end",
      "app/services/team/helper.rb": "module Team; class Helper; end; end",
      "app/services/team/probe.rb": `module Team; class Probe
        ALIAS = ::User
        DEFAULTS ||= [Helper.new, "User"]
        ALIAS.new
      end; end`,
      "other.rb": "Team::Probe::ALIAS.new",
    });
    expect(resolver.getDependencies("app/services/team/probe.rb")).toEqual([
      expect.objectContaining({target: "app/models/user.rb", reference: "::User", line: 2}),
      expect.objectContaining({target: "app/services/team/helper.rb", reference: "Helper", line: 3}),
    ]);
    expect(resolver.getDependencies("other.rb")).toEqual([]);
  });

  it("uses literal configured roots, Rails.root.join, %w, arrays and lib ignore lists", () => {
    const {resolver} = setup({
      "config/application.rb":`module Demo; class Application < Rails::Application
        config.autoload_paths << Rails.root.join("extras", "services")
        config.autoload_paths += %w(other)
        config.autoload_once_paths += ["once"]
        config.autoload_lib(ignore: %w(tasks assets))
      end; end`,
      "extras/services/extra.rb":"class Extra; end",
      "other/other.rb":"class Other; end",
      "once/once.rb":"class Once; end",
      "lib/visible.rb":"class Visible; end",
      "lib/tasks/hidden.rb":"module Tasks; class Hidden; end; end",
      "app/services/probe.rb":"class Probe; Extra.run; Other.run; Once.run; Visible.run; Tasks::Hidden.run; end",
    });
    expect(resolver.diagnostics).toEqual([]);
    expect(targets(resolver,"app/services/probe.rb")).toEqual(["extras/services/extra.rb","lib/visible.rb","once/once.rb","other/other.rb"]);
  });

  it("resolves literal application-root interpolation in arrays and %W paths", () => {
    const {resolver} = setup({
      "config/application.rb": 'module Demo; class Application < Rails::Application\n' +
        'config.autoload_paths += %W(#{config.root}/extras #{Rails.root}/other)\n' +
        'config.autoload_paths << "#{Rails.root}/once"\nend; end',
      "extras/extra.rb": "class Extra; end",
      "other/other.rb": "class Other; end",
      "once/once.rb": "class Once; end",
      "app/services/probe.rb": "class Probe; Extra.run; Other.run; Once.run; end",
    });
    expect(resolver.diagnostics).toEqual([]);
    expect(targets(resolver, "app/services/probe.rb")).toEqual(["extras/extra.rb", "once/once.rb", "other/other.rb"]);
  });

  it.each([
    'config.autoload_paths << "#{Rails.root}/#{ENV[\'DIR\']}"',
    'config.autoload_paths << "prefix/#{config.root}/lib"',
    'config.autoload_paths << "#{config.root}/../external"',
    'config.autoload_paths << "#{custom.root}/lib"',
  ])("rejects dynamic or unsafe interpolated roots: %s", expression => {
    const {resolver} = setup({
      "config/application.rb": `module Demo; class Application < Rails::Application; ${expression}; end; end`,
      "app/models/user.rb": "class User; end", "probe.rb": "User.find",
    });
    expect(resolver.configuration.unsafe).toBe(true);
    expect(resolver.getDependencies("probe.rb")).toEqual([]);
  });

  it("resolves static root-join maps and immutable local Pathnames", () => {
    const {resolver} = setup({
      "config/application.rb": `module Demo; class Application < Rails::Application
        config.autoload_paths += ['extras', 'services'].map(&Rails.root.method(:join))
        lib = root.join('lib')
        config.autoload_paths << lib
        config.eager_load_paths << lib
      end; end`,
      "extras/extra.rb":"class Extra; end", "services/service.rb":"class Service; end",
      "lib/helper.rb":"class Helper; end", "probe.rb":"Extra.run; Service.run; Helper.run",
    });
    expect(resolver.configuration.unsafe).toBe(false);
    expect(targets(resolver, "probe.rb")).toEqual(["extras/extra.rb", "lib/helper.rb", "services/service.rb"]);
  });

  it.each([
    "lib = root.join('lib'); lib = ENV['LIB']; config.autoload_paths << lib",
    "lib = root.join('lib'); lib.replace(ENV['LIB']); config.autoload_paths << lib",
    "lib = root.join('lib') if enabled?; config.autoload_paths << lib",
    "config.autoload_paths += ['lib'].map(&custom.method(:join))",
  ])("rejects dynamic maps and mutable local paths: %s", expression => {
    const {resolver} = setup({"config/application.rb": `module Demo; class Application < Rails::Application; ${expression}; end; end`});
    expect(resolver.configuration.unsafe).toBe(true);
  });

  it("links a classic eager directory to unique visible Ruby features even without a matching constant", () => {
    const f = setup({
      Gemfile: "gem 'rails', '~> 5.2'",
      "config/application.rb": `class Application < Rails::Application
        config.autoload_paths << "on_demand"
        config.eager_load_paths.push("extensions")
      end`,
      "extensions/scripts/register.rb": "register_callbacks",
      "extensions/mixed_case.rb": "class MIXEDCase; end",
      "extensions/conflict.rb": "class Conflict; end",
      "on_demand/conflict.rb": "class Conflict; end",
      "extensions/.hidden/lost.rb": "class Lost; end",
      "extensions/.hidden.rb": "class Hidden; end",
      "extensions/tasks.rake": "task :daily",
      "extensions_extra/substring.rb": "class Substring; end",
      "on_demand/only.rb": "class Only; end",
    });
    symlinkSync(join(f.root, "on_demand"), join(f.root, "extensions", "linked"));
    const files = [...f.inventory, {path: "extensions/linked/only.rb", language: "ruby", fileCategory: "code"}];
    const resolver = createRubyDependencyResolver({projectRoot: f.root, files, plugin});
    const facts = resolver.getDependencies("config/application.rb").filter(f => f.kind === "rails_eager_load");
    expect(facts.map(f => f.target)).toEqual(["extensions/mixed_case.rb", "extensions/scripts/register.rb"]);
    expect(facts[0]).toMatchObject({line: 3, type: "depends_on", resolution: "inferred",
      reference: "config.eager_load_paths (extensions)"});
  });

  it.each([
    ["gem 'rails', '~> 7.0'", ""],
    ["gem 'rails', '~> 6.0.3'", "config.load_defaults 6.0"],
    ["", ""],
  ])("requires evidence for classic eager loading", (gemfile, defaults) => {
    const {resolver} = setup({
      Gemfile: gemfile,
      "config/application.rb": `class Application < Rails::Application; ${defaults}; config.eager_load_paths << 'extensions'; end`,
      "extensions/register.rb": "register_callbacks",
    });
    expect(resolver.getDependencies("config/application.rb").filter(f => f.kind === "rails_eager_load")).toEqual([]);
  });

  const mirror = `copies = config.eager_load_paths.each_with_object([]) do |original, result|
    copy = config.root.join('extensions', Pathname.new(original).relative_path_from(config.root))
    result << copy.to_s if copy.exist?
  end
  config.eager_load_paths.push(*copies)`;

  it.each([false, true])("resolves existing mirrored eager roots (overlay present: %s)", present => {
    const {resolver} = setup({
      "config/application.rb": `class Application < Rails::Application
        config.eager_load_paths << 'lib'
        config.autoload_paths << 'extras'
        ${mirror}
        config.paths['app/views'].unshift "#{config.root}/extensions/app/views"
        config.paths['lib/tasks'].unshift "#{config.root}/extensions/lib/tasks"
      end`,
      "app/models/item.rb": "class Item; end",
      "lib/tool.rb": "class Tool; end",
      "extras/helper.rb": "class Helper; end",
      ...(present ? {
        "extensions/app/models/item.rb": "class Item; end",
        "extensions/app/models/addition.rb": "class Addition; end",
        "extensions/lib/probe.rb": "class Probe; end",
        "extensions/extras/spare.rb": "class Spare; end",
        "extensions/app/views/sample.html.erb": "",
      } : {}),
    });
    expect(resolver.inferenceBlocked).toBe(false);
    expect(resolver.configuration.customViews).toBe(present);
    expect(resolver.resolveConstant("Item")).toBe(present ? null : "app/models/item.rb");
    expect(resolver.resolveConstant("Addition")).toBe(present ? "extensions/app/models/addition.rb" : null);
    expect(resolver.resolveConstant("Probe")).toBe(present ? "extensions/lib/probe.rb" : null);
    expect(resolver.resolveConstant("Tool")).toBe("lib/tool.rb");
    expect(resolver.resolveConstant("Spare")).toBeNull();
  });

  const optionalMirror = mirror.replace(" if copy.exist?", "").replace("config.eager_load_paths.push",
    'copies << "#{config.root}/optional/jobs"\nconfig.eager_load_paths.push');
  const optionalBranch = `if Distribution.enabled?
    ${optionalMirror}
    config.paths['lib/tasks'].unshift "#{config.root}/optional/tasks"
    config.paths['app/views'].unshift "#{config.root}/optional/views"
  end`;

  it("preserves constant lookup when either branch yields the same existing directories", () => {
    const {resolver} = setup({
      "config/application.rb": `class Application < Rails::Application
        ${optionalBranch}
        config.autoload_paths = config.eager_load_paths.dup
      end`,
      "app/models/item.rb": "class Item; end",
    });
    expect(resolver.inferenceBlocked).toBe(false);
    expect(resolver.resolveConstant("Item")).toBe("app/models/item.rb");
  });

  it.each(["extensions/app/models/item.rb", "optional/jobs/worker.rb", "optional/views/item.html.erb"])(
    "retains conditional directory uncertainty when %s exists", path => {
      const {resolver} = setup({
        "config/application.rb": `class Application < Rails::Application; ${optionalBranch}; end`,
        [path]: "",
      });
      expect(resolver.inferenceBlocked).toBe(true);
    });

  it.each([
    optionalBranch.replace("/optional/jobs", "/../outside"),
    optionalBranch.replace('copies << "#{config.root}/optional/jobs"', "mutate(copies)"),
    optionalBranch.replace("Distribution.enabled?", "config.eager_load_paths.clear"),
    optionalBranch.replace("optional/views", "optional/views/#{name}"),
    optionalBranch.replace(/end$/, "else; config.autoload_paths.clear; end"),
    optionalBranch + "\n" + mirror,
  ])("keeps unknown branch effects blocked", expression => {
    const {resolver} = setup({"config/application.rb": `class Application < Rails::Application; ${expression}; end`});
    expect(resolver.inferenceBlocked).toBe(true);
  });

  it.each([
    mirror.replace("extensions", "../external"),
    mirror.replace("copy.exist?", "original.exist?"),
    mirror.replace("result <<", "change(result); result <<"),
    mirror.replace("*copies", "*other"),
    mirror.replace("config.eager_load_paths.push", "copies.clear; config.eager_load_paths.push"),
  ])("retains uncertainty for unsupported eager-root projections", expression => {
    const {resolver} = setup({"config/application.rb": `class Application < Rails::Application; ${expression}; end`});
    expect(resolver.inferenceBlocked).toBe(true);
  });

  it("resolves controller routes with legacy Rails eager roots and generator inputs", () => {
    const routes = "Rails.application.routes.draw { get '/autocomplete/projects' => 'autocomplete#projects' }";
    const {resolver} = setup({
      "config/application.rb": `class Application < Rails::Application
        config.eager_load_paths.push(*%W[#{config.root}/lib #{config.root}/app/models/hooks])
        config.autoload_paths = config.eager_load_paths.dup
        config.generators.templates.push("#{config.root}/generator_templates")
      end`,
      "config/initializers/migrations.rb": `Rails.application.config.paths['db'].each do |path|
        Rails.application.config.paths['db/migrate'] << Rails.root.join(path, 'post_migrate').to_s
      end`,
      "config/initializers/inflections.rb": "ActiveSupport::Inflector.inflections { |i| i.uncountable %w(award_emoji project_statistics) }",
      "generator_templates/migration.rb": "class <%= migration_class_name %>; end",
      "app/models/hooks/local_hook.rb": "class LocalHook; end",
      "lib/reporter.rb": "class Reporter; end",
      "app/controllers/autocomplete_controller.rb": "class AutocompleteController; def projects; end; end",
      "config/routes.rb": routes,
    });
    expect(resolver.inferenceBlocked).toBe(false);
    expect(resolver.failures).toEqual([expect.objectContaining({path: "generator_templates/migration.rb", stage: "ruby-file-parse"})]);
    expect(resolver.resolveConstant("LocalHook")).toBe("app/models/hooks/local_hook.rb");
    expect(resolver.resolveConstant("Reporter")).toBe("lib/reporter.rb");
    expect(resolver.pluralize("award_emoji")).toBe("award_emoji");
    expect(resolver.pluralize("emoji")).toBe("emojis");
    expect(resolver.configuration.inflections.singularize("project_statistics")).toBe("project_statistics");
    expect(extractRailsRouteDependencies({path: "config/routes.rb", source: routes, resolver, plugin}).dependencies)
      .toEqual([expect.objectContaining({kind: "route", target: "app/controllers/autocomplete_controller.rb", reference: "autocomplete#projects"})]);
  });

  it.each([
    ["generator_templates", "class Broken"],
    ["lib", "class <%= name %>; end"],
    ["config/initializers", "class <%= name %>; end"],
    ["app/models", "class <%= name %>; end"],
  ])("retains index failures for %s containing %s", (dir, source) => {
    const {resolver} = setup({
      "config/application.rb": `class Application < Rails::Application
        config.generators.templates.push("#{config.root}/generator_templates", "#{config.root}/config", "#{config.root}/app/models")
      end`,
      [dir + "/broken.rb"]: source,
    });
    expect(resolver.inferenceBlocked).toBe(true);
  });

  it("keeps parse failures in ERB-looking files in non-Rails repositories", () => {
    expect(setup({"template.rb": "class <%= name %>; end"}, false).resolver.inferenceBlocked).toBe(true);
  });

  it("allows read-only logging paths without allowing path mutations", () => {
    const {resolver} = setup({
      "config/application.rb": `module Demo; class Application < Rails::Application
        log_sink = config.paths['log'].to_a.first
        config.logger = Logger.new(config.paths['log'].first)
      end; end`,
      "app/models/user.rb":"class User; end", "probe.rb":"User.find",
    });
    expect(resolver.configuration.unsafe).toBe(false);
    expect(targets(resolver, "probe.rb")).toEqual(["app/models/user.rb"]);
  });

  it("keeps file-only Rails path globs separate from literal autoload path entries", () => {
    const {resolver} = setup({
      "config/application.rb": 'module Demo; class Application < Rails::Application\n' +
        'config.paths.add "app/api", :glob => "**/*.rb"\n' +
        'config.autoload_paths += ["#{Rails.root}/app/api/*"]\nend; end',
      "app/api/nested/item.rb":"module Nested; class Item; end; end",
      "probe.rb":"Nested::Item.new; Item.new",
    });
    expect(resolver.configuration.unsafe).toBe(false);
    expect(resolver.resolveConstant("Item")).toBeNull();
    expect(targets(resolver, "probe.rb")).toEqual(["app/api/nested/item.rb"]);
    expect(resolver.diagnostics.map(d => d.code)).toContain("inactive_autoload_root");
  });

  it("resolves engine __FILE__ and root against the engine, Rails.root against the host", () => {
    const {resolver} = setup({
      "engines/blog/lib/blog/engine.rb": `module Blog; class Engine < ::Rails::Engine
        config.autoload_paths << File.expand_path('..', __FILE__)
        config.autoload_paths << root.join('extras')
        config.autoload_paths << Rails.root.join('host')
      end; end`,
      "engines/blog/lib/blog/helper.rb":"class Helper; end",
      "engines/blog/extras/extra.rb":"class Extra; end", "host/host.rb":"class Host; end",
      "probe.rb":"Helper.run; Extra.run; Host.run",
    });
    expect(resolver.configuration.unsafe).toBe(false);
    expect(targets(resolver, "probe.rb")).toEqual(["engines/blog/extras/extra.rb", "engines/blog/lib/blog/helper.rb", "host/host.rb"]);
  });

  it("diagnoses a missing external expanded root without reading external source", () => {
    const {resolver} = setup({
      "engines/blog/lib/blog/engine.rb": `class Engine < Rails::Engine
        config.autoload_paths << File.expand_path('../ua-nonexistent-external-root', Rails.root)
      end`,
      "app/models/user.rb":"class User; end", "probe.rb":"User.find",
    });
    expect(resolver.configuration.unsafe).toBe(false);
    expect(targets(resolver, "probe.rb")).toEqual(["app/models/user.rb"]);
    expect(resolver.diagnostics.map(d => d.code)).toContain("inactive_autoload_root");
  });

  it("blocks existing external expanded roots", () => {
    const external = mkdtempSync(join(tmpdir(), "ua-external-root-")); temporary.push(external);
    const {resolver} = setup({
      "engines/blog/lib/blog/engine.rb": `class Engine < Rails::Engine
        config.autoload_paths << File.expand_path('../${external.split('/').pop()}', Rails.root)
      end`,
      "app/models/user.rb":"class User; end", "probe.rb":"User.find",
    });
    expect(resolver.configuration.unsafe).toBe(true);
    expect(targets(resolver, "probe.rb")).toEqual([]);
  });

  it("blocks autoload-root symlinks that escape the selected project", () => {
    const external = mkdtempSync(join(tmpdir(), "ua-external-root-")); temporary.push(external);
    const f = setup({"config/application.rb":"class Application < Rails::Application; config.autoload_paths << 'extras'; end"});
    symlinkSync(external, join(f.root, "extras"));
    const resolver = createRubyDependencyResolver({projectRoot:f.root, files:f.inventory, plugin});
    expect(resolver.configuration.unsafe).toBe(true);
    expect(resolver.diagnostics.map(d => d.code)).toContain("unsupported_root_path");
  });

  it("does not substitute a standalone engine root for an unknown Rails application root", () => {
    const {resolver} = setup({
      "lib/blog/engine.rb":"module Blog; class Engine < Rails::Engine; config.autoload_paths << Rails.root.join('lib'); end; end",
      "lib/helper.rb":"class Helper; end", "probe.rb":"Helper.run",
    }, false);
    expect(resolver.configuration.unsafe).toBe(true);
    expect(targets(resolver, "probe.rb")).toEqual([]);
  });

  it.each([
    "config.autoload_paths += Dir.glob('lib/*')",
    "config.eager_load_paths.push(*dynamic_paths)",
    "config.eager_load_paths.push('lib') if enabled?",
    "config.autoload_paths << 'lib'; config.autoload_paths = config.eager_load_paths.dup",
    "Rails.application.config.paths['db'].each { config.eager_load_paths.push(ENV['DIR']) }",
    "Rails.application.config.paths['db/migrate'] << config.autoload_paths.clear",
    "Rails.application.config.paths['db/migrate'].eager_load!",

    "config.autoload_paths = []",
    "config.autoload_paths.delete('app/models')",
    "config.autoload_paths << '../external'",
    "config.autoload_paths << '/external'",
    "config.autoload_paths << Rails.root.join(ENV['CODE'])",
    "config.autoload_paths << \"#{ENV['CODE']}\"",
    "config.autoload_paths << 'lib' if enabled?",
    "config.paths['app/models'] = []",
    "config.autoloader = :classic",
    "Rails.autoloaders.main.ignore(Rails.root.join('app/models/user.rb'))",
  ])("suppresses inferred facts for unsupported root config: %s", expression => {
    const {resolver} = setup({
      "config/application.rb":`module Demo; class Application < Rails::Application; ${expression}; end; end`,
      "app/models/user.rb":"class User < ApplicationRecord; end",
      "app/services/probe.rb":"class Probe; User.find; end",
    });
    expect(resolver.failures).toEqual([]);
    expect(resolver.diagnostics.length).toBeGreaterThan(0);
    expect(targets(resolver,"app/services/probe.rb")).toEqual([]);
  });

  it("supports acronym, basename override, irregular and uncountable literals", () => {
    const {resolver} = setup({
      "config/initializers/inflections.rb":`ActiveSupport::Inflector.inflections(:en) do |inflect|
        inflect.acronym 'HTML'
        inflect.irregular 'human', 'humanses'
        inflect.uncountable %w(fish)
      end
      Rails.autoloaders.main.inflector.inflect('api_client' => 'APIClient')`,
      "app/models/html_parser.rb":"class HTMLParser < ApplicationRecord; end",
      "app/services/api_client.rb":"class APIClient; end",
      "app/models/human.rb":"class Human < ApplicationRecord; end",
      "app/models/fish.rb":"class Fish < ApplicationRecord; end",
      "app/models/person.rb":"class Person < ApplicationRecord; end",
      "app/models/group.rb":"class Group < ApplicationRecord; has_many :humanses; has_many :fish; has_many :people; HTMLParser.run; APIClient.run; end",
    });
    expect(resolver.diagnostics).toEqual([]);
    expect(targets(resolver,"app/models/group.rb","association")).toEqual(["app/models/fish.rb","app/models/human.rb","app/models/person.rb"]);
    expect(targets(resolver,"app/models/group.rb","constant")).toEqual(["app/models/html_parser.rb","app/services/api_client.rb"]);
  });

  it.each([
    "ActiveSupport::Inflector.inflections(:en) { |i| i.singular(/foos/, 'foo') }",
    "ActiveSupport::Inflector.inflections(:en) { |i| i.acronym ENV['NAME'] }",
    "Rails.autoloaders.main.inflector = MyInflector.new",
  ])("diagnoses unsupported inflections: %s", source => {
    const {resolver} = setup({"config/initializers/inflections.rb":source,"app/models/user.rb":"class User; end","probe.rb":"User.find"});
    expect(resolver.diagnostics.length).toBeGreaterThan(0);
    expect(resolver.getDependencies("probe.rb")).toEqual([]);
    expect(resolver.camelize("user")).toBeNull();
    expect(resolver.pluralize("user")).toBeNull();
  });

  it("resolves literal AR associations with compute_type and collection-only singularization", () => {
    const {resolver} = setup({
      "app/models/person.rb":"class Person < ApplicationRecord; end",
      "app/models/people.rb":"class People < ApplicationRecord; end",
      "app/models/admin/person.rb":"module Admin; class Person < ApplicationRecord; end; end",
      "app/models/admin/group.rb":`class Admin::Group < ApplicationRecord
        has_many :people
        belongs_to :people
        belongs_to :owner, class_name: '::Person'
        has_one :boss, class_name: 'Person'
        has_and_belongs_to_many :friends, class_name: '::Person'
        has_many :pictures, class_name: '::Person', as: :imageable
      end`,
    });
    const facts = resolver.getDependencies("app/models/admin/group.rb").filter(f=>f.kind === "association");
    expect(facts).toHaveLength(6);
    expect(facts).toEqual(expect.arrayContaining([
      expect.objectContaining({target:"app/models/admin/person.rb",reference:"has_many :people => Person"}),
      expect.objectContaining({target:"app/models/people.rb",reference:"belongs_to :people => People"}),
      expect.objectContaining({target:"app/models/person.rb",reference:"belongs_to :owner, class_name: '::Person' => ::Person"}),
    ]));
  });

  describe("two-hop through associations", () => {
    const consumer = "app/models/admin/team.rb";
    const join = "app/models/admin/membership.rb";
    const target = "app/models/person.rb";
    const files = {
      [consumer]: `module Admin; class Team < ApplicationRecord
        has_many :links, class_name: "Membership"
        has_many :people, through: :links
        has_many :admins, through: :links, source: :person
      end; end`,
      [join]: `module Admin; class Membership < ApplicationRecord; belongs_to :person, class_name: "::Person"; end; end`,
      [target]: "class Person < ApplicationRecord; end",
    };
    const resolveThrough = (sources: Record<string, string>) => setup(sources).resolver.getDependencies(consumer)
      .filter(f => f.kind === "association" && f.reference?.includes("through:"));

    it("follows explicit and inferred source names in namespace-aware local direct reflections", () => {
      const facts = resolveThrough(files);
      expect(facts).toHaveLength(2);
      expect(facts.map(f => [f.target, f.line, f.resolution])).toEqual([[target, 4, "inferred"], [target, 3, "inferred"]]);
    });

    it("uses an explicit source even when the through name cannot be singularized", () => {
      const source = files[consumer].replace("has_many :people, through: :links", "has_many :menus, through: :links, source: :person");
      expect(resolveThrough({...files, [consumer]: source})).toHaveLength(2);
      expect(resolveThrough({...files, [consumer]: source.replace("menus, through: :links, source: :person", "menus, through: :links")})).toHaveLength(1);
    });

    it("follows class name expressions on the join and source reflections", () => {
      expect(resolveThrough({...files,
        [consumer]: files[consumer].replace('"Membership"', "Membership.name"),
        [join]: files[join].replace('"::Person"', "::Person.to_s"),
      })).toHaveLength(2);
    });

    it.each([
      ["polymorphic source", "belongs_to :person, polymorphic: true"],
      ["ambiguous source names", "belongs_to :person; has_many :people"],
      ["unsupported override", "belongs_to :person; belongs_to :person, **dynamic"],
      ["nested source", "has_one :person, through: :other"],
      ["missing source", "belongs_to :someone_else"],
    ])("rejects a %s", (_, declaration) => {
      const unqualified = files[consumer].replace('has_many :admins, through: :links, source: :person', '');
      expect(resolveThrough({...files, [consumer]: unqualified,
        [join]: `module Admin; class Membership < ApplicationRecord; ${declaration}; end; end`,
      })).toEqual([]);
    });

    it("rejects local ancestor overrides, wrong class_name, namespace disagreements and recursive chains", () => {
      expect(resolveThrough({...files, "app/models/base.rb": "class Base < ApplicationRecord; belongs_to :person; end",
        [join]: files[join].replace("< ApplicationRecord", "< Base"),
      })).toEqual([]);
      expect(resolveThrough({...files, [consumer]: files[consumer].replaceAll("through: :links", "through: :links, class_name: 'Membership'")})).toEqual([]);
      expect(resolveThrough({...files, [consumer]: files[consumer].replace("class_name: \"Membership\"", "through: :people")})).toEqual([]);
      expect(resolveThrough({...files, "app/models/admin/person.rb": "module Admin; class Person < ApplicationRecord; end; end",
        [join]: files[join].replace("::Person", "Person"), [consumer]: files[consumer].replace("module Admin; class Team", "class Admin::Team")
          .replace("end; end", "end").replaceAll("through: :links", "through: :links, class_name: '::Person'"),
      })).toEqual([]);
    });
  });

  it("evaluates literal class name receivers lexically before computing the association type", () => {
    const {resolver} = setup({
      "app/models/person.rb": "class Person < ApplicationRecord; end",
      "app/models/admin/person.rb": "module Admin; class Person < ApplicationRecord; end; end",
      "app/models/renamed.rb": "class Renamed < ApplicationRecord; def self.name; 'Person'; end; end",
      "app/models/renamed_child.rb": "class RenamedChild < Renamed; end",
      "app/models/admin/team.rb": `module Admin; class Team < ApplicationRecord
        belongs_to :leader, :class_name => Person.name
        belongs_to :assistant, class_name: ::Person.to_s
        belongs_to :unknown, class_name: provider.name
        belongs_to :dynamic, class_name: Person.name(1)
        belongs_to :renamed, class_name: Renamed.name
        belongs_to :overridden, class_name: Person.name, **opts
        belongs_to :renamed_child, class_name: RenamedChild.name
      end; end`,
    });
    const facts = resolver.getDependencies("app/models/admin/team.rb").filter(f => f.kind === "association");
    expect(facts.map(f => [f.line, f.target, f.resolution]).sort()).toEqual([
      [2, "app/models/admin/person.rb", "inferred"],
      [3, "app/models/admin/person.rb", "inferred"],
    ]);
  });

  it("keeps model and lexical dependencies on an association with a literal scope lambda", () => {
    const {resolver} = setup({
      "app/models/person.rb": "class Person < ApplicationRecord; end",
      "app/services/rules.rb": "class Rules; end",
      "app/models/group.rb": `class Group < ApplicationRecord
        has_many :active_people, -> (group) { where(role: Rules.for(group)) }, class_name: "Person"
        belongs_to :person, -> { active }
        belongs_to :other, -> { active }, polymorphic: true
      end`,
    });
    expect(targets(resolver, "app/models/group.rb", "association")).toEqual(["app/models/person.rb", "app/models/person.rb"]);
    expect(targets(resolver, "app/models/group.rb", "constant")).toContain("app/services/rules.rb");
  });

  it("rejects polymorphic, through, dynamic options/scopes and arbitrary DSL methods", () => {
    const {resolver} = setup({
      "app/models/person.rb":"class Person < ApplicationRecord; end",
      "app/models/group.rb":`class Group < ApplicationRecord
        belongs_to :person, polymorphic: true
        has_many :people, through: :links, class_name: 'Person'
        has_many :people, class_name: target_name
        has_many :people, computed_scope
        has_many :people, **options
        has_many dynamic_name
        has_many :people if enabled?
        def foo; has_many :people; end
      end`,
      "app/services/builder.rb":"class Builder; has_many :people; end",
      "app/models/plain.rb":"class Plain; has_many :people; end",
      "app/models/concerns/groupable.rb":"module Groupable; extend ActiveSupport::Concern; included do; has_many :people; end; end",
    });
    expect(targets(resolver,"app/models/group.rb","association")).toEqual([]);
    expect(targets(resolver,"app/services/builder.rb","association")).toEqual([]);
    expect(targets(resolver,"app/models/plain.rb","association")).toEqual([]);
    expect(targets(resolver,"app/models/concerns/groupable.rb","association")).toEqual(["app/models/person.rb"]);
    expect(resolver.diagnostics.map(d=>d.code)).toContain("unsupported_association");
    expect(resolver.diagnostics.map(d=>d.code)).toContain("unsupported_association_context");
  });

  it("infers a model class_name receiver across unknown ancestors only when local shadows are absent", () => {
    const {resolver, root, inventory} = setup({
      "app/models/person.rb": "class Person < ApplicationRecord; end",
      "app/models/report.rb": "class Report < ApplicationRecord; include External; belongs_to :owner, class_name: Person.to_s; end",
      "app/models/shadow.rb": "module Shadow; Person = Other; end",
      "app/models/shadowed.rb": "class Shadowed < ApplicationRecord; include External; include Shadow; belongs_to :owner, class_name: Person.to_s; end",
      "app/models/session.rb": "class Session < ApplicationRecord; include Devise::Models; belongs_to :owner, class_name: Person.name; end",
      "app/models/plain.rb": "class Plain; end",
      "app/models/book.rb": "class Book < ApplicationRecord; include External; belongs_to :owner, class_name: Plain.name; end",
    });
    expect(targets(resolver, "app/models/report.rb", "association")).toEqual(["app/models/person.rb"]);
    for (const name of ["shadowed", "session", "book"]) {
      expect(targets(resolver, `app/models/${name}.rb`, "association")).toEqual([]);
    }
    const strict = createRubyDependencyResolver({projectRoot: root, files: inventory, plugin, mixinResolution: "strict"});
    expect(targets(strict, "app/models/report.rb", "association")).toEqual([]);
  });

  it("does not invent bare references from dynamic namespace receivers or capitalized methods", () => {
    const {resolver} = setup({"app/models/user.rb":"class User; end", "probe.rb":"context::User.find; context.User; :User; 'User'; # User\n"});
    expect(targets(resolver,"probe.rb")).toEqual([]);
    expect(resolver.diagnostics.map(d=>d.code)).toContain("unsupported_constant_expression");
  });

  describe("ordinary calls on local singleton-method providers", () => {
    const target = "app/services/billing/ledger.rb";
    const provider = `module Billing
      class Ledger
        def self.reconcile!; end
        def stale; end
        if feature?; def self.optional; end; end
        class << self
          def total; end
          private
          def hidden; end
        end
        def self.secret; end
        private_class_method :secret
      end
    end`;
    const path = "app/services/reporter.rb";
    it("records the selector only on inferred reads and retains strict and absolute lookup", () => {
      const {root, inventory, resolver} = setup({[target]: provider,
        [path]: `class Reporter < External
          Billing::Ledger.reconcile!
          Billing::Ledger.total
          ::Billing::Ledger.reconcile!
          Billing::Ledger.hidden
          Billing::Ledger.secret
          Billing::Ledger.optional
          Billing::Ledger.stale
          Billing::Ledger
          Other.total
        end`,
      });
      const exact = {target, type: "depends_on", kind: "constant", line: 4, reference: "::Billing::Ledger"};
      expect(resolver.getDependencies(path)).toEqual([exact,
        {target, type: "depends_on", kind: "constant", line: 2, reference: "Billing::Ledger.reconcile!", resolution: "inferred"},
        {target, type: "depends_on", kind: "constant", line: 3, reference: "Billing::Ledger.total", resolution: "inferred"}]);
      const strict = createRubyDependencyResolver({projectRoot: root, files: inventory, plugin, mixinResolution: "strict"});
      expect(strict.getDependencies(path)).toEqual([exact]);
    });

    it("rejects competing bindings, literal load shadows, inherited shadows, dynamic ancestry and Devise", () => {
      for (const [base, body, files] of [
        ["External", "Billing = Shadow", {}],
        ["External", "include Shadow", {"app/models/shadow.rb": "module Shadow; module Billing; end; end"}],
        ["External", "include chosen_mixin", {}],
        ["Devise::Base", "", {}],
        ["External", "", {"app/models/billing/ledger.rb": provider}],
        ["External", "", {"spec/shadow.rb": "class Reporter; module Billing; end; end"}],
        ["External", "", {"lib/patch.rb": "class Reporter; module Billing; end; end"}],
      ] as const) {
        const load = Object.hasOwn(files, "spec/shadow.rb") ? "require_relative '../../spec/shadow'\n"
          : Object.hasOwn(files, "lib/patch.rb") ? "require 'patch'\n" : "";
        const {resolver} = setup({[target]: provider, ...files,
          [path]: `${load}class Reporter < ${base}; ${body}; Billing::Ledger.total; end`});
        expect(resolver.getDependencies(path).filter(f => f.target === target)).toEqual([]);
      }
    });

    it("corroborates constructors and standard query calls on known local classes", () => {
      const {resolver, inventory, root} = setup({
        "app/services/invoice.rb": "class Invoice; def initialize(total); end; end",
        "app/services/hidden.rb": "class Hidden; def initialize; end; private_class_method :new; end",
        "app/services/only.rb": "class Only; include Singleton; def initialize; end; end",
        "app/models/person.rb": "class Person < ApplicationRecord; private_class_method :find; end",
        "app/models/plain.rb": "class Plain; end",
        "app/models/concerns/trackable.rb": "module Trackable; end",
        [path]: `class Reporter < External
          Invoice.new(10)
          Person.where(active: true)
          Person.create!
          Person.new
          Person.find(1)
          Person.find_by_unverified_attribute(42)
          Plain.new
          Plain.where(active: true)
          Trackable.new
          Hidden.new
          Only.new
        end`,
      });
      const inferred = resolver.getDependencies(path);
      expect(inferred.map(f => f.reference).sort()).toEqual(["Invoice.new", "Person.create!", "Person.new", "Person.where"]);
      expect(inferred.every(f => f.resolution === "inferred")).toBe(true);
      const strict = createRubyDependencyResolver({projectRoot: root, files: inventory, plugin, mixinResolution: "strict"});
      expect(strict.getDependencies(path)).toEqual([]);
    });
  });

  it("reports unknown ancestor lookup instead of fabricating a top-level fallback", () => {
    const {resolver} = setup({"app/models/user.rb":"class User; end","app/services/probe.rb":"class Probe < UnknownExternal; User.find; ::User.find; end"});
    expect(resolver.getDependencies("app/services/probe.rb")).toEqual([expect.objectContaining({reference:"::User",target:"app/models/user.rb"})]);
    expect(resolver.diagnostics.map(d=>d.code)).toContain("unsupported_ancestor_lookup");
  });

  it("checks only matching constants in known ancestors before top-level fallback", () => {
    const {resolver} = setup({
      "app/services/base.rb": "class Base; module Local; end; end",
      "app/services/probe.rb": "class Probe < Base; User.find; Local::User.find; end",
      "app/models/user.rb": "class User; end",
      "app/models/local/user.rb": "module Local; class User; end; end",
    });
    expect(targets(resolver, "app/services/probe.rb", "constant")).toEqual(["app/models/user.rb"]);
    expect(resolver.diagnostics.filter(d => d.code === "unsupported_ancestor_lookup").map(d => d.message))
      .toEqual(["Ancestor constant lookup for Local::User in Probe is unresolved"]);
  });

  it("keeps engine conventional roots and collisions, including concerns", () => {
    const {resolver} = setup({
      "engines/blog/lib/blog/engine.rb":"module Blog; class Engine < Rails::Engine; isolate_namespace Blog; end; end",
      "engines/blog/app/models/blog/post.rb":"module Blog; class Post < ApplicationRecord; end; end",
      "engines/blog/app/models/concerns/taggable.rb":"module Taggable; end",
      "app/services/probe.rb":"class Probe; Blog::Post.find; Taggable.run; end",
    });
    expect(targets(resolver,"app/services/probe.rb")).toEqual(["engines/blog/app/models/blog/post.rb","engines/blog/app/models/concerns/taggable.rb"].sort());
    expect(resolver.configuration.roots).toContainEqual(expect.objectContaining({path:"engines/blog/app/models",provenance:"engines/blog/lib/blog/engine.rb"}));
  });

  it("does not treat repeated namespace modules in engine library files as conflicting identities", () => {
    const {resolver} = setup({
      "engines/blog/lib/blog/engine.rb": "module Blog; class Engine < Rails::Engine; config.autoload_paths << File.expand_path('..', __FILE__); end; end",
      "engines/blog/lib/blog/helper.rb": "module Blog; class Helper; end; end",
      "engines/blog/lib/blog/version.rb": "module Blog; VERSION = '1'; end",
      "engines/blog/app/models/blog/post.rb": "module Blog; class Post; end; end",
      "probe.rb": "Blog::Post.new; Blog::Helper.run; Blog::VERSION",
    });
    expect(resolver.configuration.unsafe).toBe(false);
    expect(targets(resolver, "probe.rb")).toEqual(["engines/blog/app/models/blog/post.rb"]);
    expect(resolver.diagnostics.some(d => d.code === "ambiguous_constant" && d.message.startsWith("Multiple declarations of Blog:"))).toBe(false);
  });

  it.each(["class Blog; end", "Blog = Object", "Blog = Object if enabled?"])("keeps conflicting namespace declarations blocked: %s", source => {
    const {resolver} = setup({
      "app/models/blog.rb":"module Blog; end",
      "app/models/reopen.rb":source,
      "app/models/blog/post.rb":"module Blog; class Post; end; end",
      "probe.rb":"Blog::Post.new",
    });
    expect(targets(resolver, "probe.rb")).toEqual([]);
  });

  it("keeps read/parse failures separate from unsupported diagnostics and suppresses incomplete facts", () => {
    const {resolver} = setup({"app/models/user.rb":"class User; end","app/models/broken.rb":"class Broken <","probe.rb":"User.find"});
    expect(resolver.failures).toEqual([expect.objectContaining({path:"app/models/broken.rb",stage:"ruby-file-parse"})]);
    expect(resolver.diagnostics).toEqual([]);
    expect(resolver.getDependencies("probe.rb")).toEqual([]);
  });

  it("rejects escaping symlinks and traversal inventory paths", () => {
    const {root,inventory} = setup({"app/models/user.rb":"class User; end","probe.rb":"User.find"});
    const outside = mkdtempSync(join(tmpdir(),"ua-ruby-outside-")); temporary.push(outside);
    writeFileSync(join(outside,"evil.rb"),"class Evil; end");
    symlinkSync(join(outside,"evil.rb"),join(root,"app/models/evil.rb"));
    const resolver = createRubyDependencyResolver({projectRoot:root,files:[...inventory,{path:"app/models/evil.rb"},{path:"../escape.rb"}],plugin});
    expect(resolver.failures).toHaveLength(2);
    expect(resolver.sources.has("app/models/evil.rb")).toBe(false);
    expect(resolver.getDependencies("probe.rb")).toEqual([]);
  });

  it("is deterministic for inventory order and repeated resolution", () => {
    const {root,inventory,resolver} = setup({"app/models/user.rb":"class User; end","probe.rb":"User.find; ::User.find"});
    const reverse = createRubyDependencyResolver({projectRoot:root,files:[...inventory].reverse(),plugin});
    expect(reverse.getDependencies("probe.rb")).toEqual(resolver.getDependencies("probe.rb"));
    expect(reverse.diagnostics).toEqual(resolver.diagnostics);
    expect(resolver.getDependencies("probe.rb")).toEqual(resolver.getDependencies("probe.rb"));
  });

  it.each([
    "Rails.autoloaders.main.ignore(Rails.root.join('app', 'models', 'user.rb'))",
    "ActiveSupport::Inflector.inflections(:en) { |i| i.irregular 'human', 'people' }",
  ])("diagnoses engine loader/inflection configuration with unknown host context: %s", source => {
    const {resolver} = setup({
      "engines/blog/lib/blog/engine.rb":"module Blog; class Engine < Rails::Engine; end; end",
      "engines/blog/config/initializers/loader.rb":source,
      "app/models/user.rb":"class User < ApplicationRecord; end",
      "probe.rb":"User.find",
    });
    expect(resolver.failures).toEqual([]);
    expect(resolver.diagnostics).toContainEqual(expect.objectContaining({path:"engines/blog/config/initializers/loader.rb",code:expect.stringMatching(/^unsupported_/)}));
    expect(targets(resolver,"probe.rb")).toEqual([]);
  });

  it("indexes known local engine initializer shadowing", () => {
    const {resolver} = setup({
      "engines/blog/lib/blog/engine.rb":"module Blog; class Engine < Rails::Engine; end; end",
      "engines/blog/config/initializers/shadow.rb":"User = Struct.new(:id)",
      "app/models/user.rb":"class User < ApplicationRecord; end",
      "probe.rb":"User.find",
    });
    expect(targets(resolver,"probe.rb")).toEqual([]);
    expect(resolver.diagnostics).toContainEqual(expect.objectContaining({path:"engines/blog/config/initializers/shadow.rb",code:"unsupported_constant_assignment"}));
  });

  it("keeps model associations across conditional reopenings of an established framework module", () => {
    const {resolver} = setup({
      "config/initializers/adapter.rb": `module ActiveRecord; class Base; end; end
        if enabled?
          module ActiveRecord; class Optional; end; end
        end`,
      "app/models/user.rb": "class User < ActiveRecord::Base; end",
      "app/models/account.rb": "class Account < ActiveRecord::Base; belongs_to :user; end",
    });
    expect(targets(resolver, "app/models/account.rb", "association")).toEqual(["app/models/user.rb"]);
    expect(resolver.diagnostics.filter(d => d.code === "unsupported_conditional_declaration").map(d => d.message))
      .toEqual(["Constant ActiveRecord::Optional may shadow or replace a declaration"]);
  });

  it("honors initializer constant shadowing on a framework ancestor before allowlisting it", () => {
    const {resolver} = setup({
      "config/initializers/shadow.rb":"class ActiveRecord::Base; User = Struct.new(:id); end",
      "app/models/user.rb":"class User < ApplicationRecord; end",
      "app/models/report.rb":"class Report < ApplicationRecord; User.find; ::User.find; end",
    });
    expect(resolver.getDependencies("app/models/report.rb").filter(f=>f.kind === "constant")).toEqual([expect.objectContaining({reference:"::User",target:"app/models/user.rb"})]);
    expect(resolver.diagnostics.map(d=>d.code)).toContain("unsupported_ancestor_lookup");
  });

  it("keeps Active Record model identity across guarded and unconditional initializer patches", () => {
    const files = {
      "config/initializers/uuid.rb": "unless enabled?; class ActiveRecord::Base; def self.by_uuid; end; end; end",
      "config/initializers/extensions.rb": "class ActiveRecord::Base; User = OtherUser; end",
      "app/models/user.rb": "class User < ApplicationRecord; end",
      "app/models/report.rb": "class Report < ApplicationRecord; belongs_to :user; User.find; end",
    };
    const {resolver} = setup(files);
    expect(targets(resolver, "app/models/report.rb", "association")).toEqual(["app/models/user.rb"]);
    expect(targets(resolver, "app/models/report.rb", "constant")).toEqual([]);
    expect(resolver.resolveConstant("ActiveRecord::Base")).toBeNull();
    for (const replacement of ["ActiveRecord::Base = OtherBase", "class ActiveRecord::Base < OtherBase; end"]) {
      const conflicting = setup({...files, "config/initializers/replacement.rb": replacement}).resolver;
      expect(targets(conflicting, "app/models/report.rb", "association")).toEqual([]);
    }
  });

  it("does not mistake a lexically shadowed ActiveRecord namespace for the framework", () => {
    const {resolver} = setup({
      "app/models/admin/active_record/base.rb":"module Admin; module ActiveRecord; class Base; def self.belongs_to(*args); end; end; end; end",
      "app/models/admin/report.rb":"module Admin; class Report < ActiveRecord::Base; belongs_to :user; end; end",
      "app/models/admin/real_report.rb":"module Admin; class RealReport < ::ActiveRecord::Base; belongs_to :user; end; end",
      "app/models/user.rb":"class User < ApplicationRecord; end",
    });
    expect(targets(resolver,"app/models/admin/report.rb","association")).toEqual([]);
    expect(targets(resolver,"app/models/admin/real_report.rb","association")).toEqual(["app/models/user.rb"]);
  });

  it("prioritizes custom irregular rules over defaults and earlier overlapping rules", () => {
    const {resolver} = setup({
      "config/initializers/inflections.rb":`ActiveSupport::Inflector.inflections(:en) do |i|
        i.irregular 'human', 'people'
        i.irregular 'person', 'humans'
      end`,
      "app/models/person.rb":"class Person < ApplicationRecord; end",
      "app/models/human.rb":"class Human < ApplicationRecord; end",
      "app/models/group.rb":"class Group < ApplicationRecord; has_many :people; has_many :humans; end",
    });
    expect(resolver.getDependencies("app/models/group.rb").filter(f=>f.kind === "association")).toEqual([
      expect.objectContaining({target:"app/models/human.rb",reference:"has_many :people => Human"}),
      expect.objectContaining({target:"app/models/person.rb",reference:"has_many :humans => Person"}),
    ]);
    const inflections = new RubyInflections();
    inflections.addIrregular("human","people");
    inflections.addIrregular("human","humans");
    expect(inflections.singularize("people")).toBe("human");
    expect(inflections.pluralize("human")).toBe("humans");
    inflections.addIrregular("person","people");
    expect(inflections.singularize("people")).toBe("person");
  });

  it.each(["while", "until"])("rejects %s modifier declarations and root config", modifier => {
    const declared = setup({"app/models/user.rb":`class User < ApplicationRecord; end ${modifier} enabled?`,"probe.rb":"User.find"}).resolver;
    expect(targets(declared,"probe.rb")).toEqual([]);
    expect(declared.diagnostics.map(d=>d.code)).toContain("unsupported_conditional_declaration");
    const configured = setup({
      "config/application.rb":`module Demo; class Application < Rails::Application; config.autoload_paths << 'lib' ${modifier} false; end; end`,
      "lib/user.rb":"class User; end", "probe.rb":"User.find",
    }).resolver;
    expect(targets(configured,"probe.rb")).toEqual([]);
    expect(configured.diagnostics.map(d=>d.code)).toContain("unsupported_autoload_config");
  });

  it("does not confuse harmless load-path exposure with root changes", () => {
    const {resolver} = setup({
      "config/application.rb":"module Demo; class Application < Rails::Application; config.add_autoload_paths_to_load_path = false; end; end",
      "app/models/user.rb":"class User < ApplicationRecord; end", "probe.rb":"User.find",
    });
    expect(targets(resolver,"probe.rb")).toEqual(["app/models/user.rb"]);
    expect(resolver.diagnostics).toEqual([]);
  });
});

describe("RubyInflections", () => {
  it.each(["user_", "user/", "user__group", "user//group"])("rejects malformed singular/plural input %s", value => {
    expect(new RubyInflections().pluralize(value)).toBeNull();
    expect(new RubyInflections().singularize(value)).toBeNull();
  });
  it.each(["foo__bar","foo_","foo::_Bar","_foo","foo//bar"])("rejects malformed camelize input %s without throwing",value=>{
    expect(new RubyInflections().camelize(value)).toBeNull();
  });
  it("separates singular and plural mappings",()=>{
    const inflections = new RubyInflections();
    expect(inflections.singularize("people")).toBe("person");
    expect(inflections.singularize("statuses")).toBe("status");
    expect(inflections.singularize("news")).toBe("news");
    expect(inflections.pluralize("geocoder")).toBe("geocoders");
    expect(inflections.pluralize("person")).toBe("people");
  });
});
