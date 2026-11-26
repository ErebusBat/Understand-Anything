# Historical public Ruby parser corpora

Start with GitLab v11.0.0 for the legacy Rails workload. It pins MRI 2.4.4, in the same minor series as the local benchmark subject's Ruby 2.4.10. GitLab provides tagged application, migration, route, and spec sources across four Ruby minor versions. Logstash adds production JRuby code and a plugin DSL. The selection prioritizes the common legacy pins in local service checkouts. The local inventory also includes Ruby 1.9, 3.x, 4.x and JRuby 9.4, outside this run.

## Measured baseline

At Understand Anything commit `a803da3`, the core package was rebuilt and its `TreeSitterPlugin.analyzeFileStrict` entry point was run on each regular file ending in `.rb` in the GitHub tag archives, including specs and fixtures. Each file was read as UTF-8 and passed with its release-relative path. Success requires a clean syntax tree and completion of structural extraction. Dependency resolution and the accuracy of extracted symbols were outside this measurement.

| GitHub release | Runtime pin | Files tested | Succeeded | Failed | Runtime evidence |
| --- | --- | ---: | ---: | ---: | --- |
| GitLab v8.12.0 | MRI 2.3.1 | 2,604 | 2,602 | 2 | [.ruby-version](https://github.com/gitlabhq/gitlabhq/blob/v8.12.0/.ruby-version) |
| GitLab v11.0.0 | MRI 2.4.4 | 6,607 | 6,604 | 3 | [.ruby-version](https://github.com/gitlabhq/gitlabhq/blob/v11.0.0/.ruby-version) |
| GitLab v12.0.0 | MRI 2.6.3 | 8,618 | 8,615 | 3 | [.ruby-version](https://github.com/gitlabhq/gitlabhq/blob/v12.0.0/.ruby-version) |
| GitLab v15.8.0 | MRI 2.7.7 | 21,113 | 21,110 | 3 | [.ruby-version](https://github.com/gitlabhq/gitlabhq/blob/v15.8.0/.ruby-version) |
| Logstash v7.17.0 | JRuby 9.2.20.1 | 551 | 550 | 1 | [versions.yml](https://github.com/elastic/logstash/blob/v7.17.0/versions.yml#L15-L17) |

All GitLab failures occurred in migration generator templates. For example, the class name is an ERB substitution in a file with a Ruby extension. The Logstash failure was a documentation fixture with three nested declarations and a single closing `end`. These are useful expected failures for strict parsing. [GitLab template](https://github.com/gitlabhq/gitlabhq/blob/v11.0.0/generator_templates/active_record/migration/migration.rb) · [Logstash fixture](https://github.com/elastic/logstash/blob/v7.17.0/tools/logstash-docgen/spec/fixtures/plugins_source/new_style_header.rb)

For a semantic regression check on v11.0.0, the explicit route `GET /autocomplete/projects` should resolve to `AutocompleteController#projects`. Both endpoints are visible in the tagged source. [Route](https://github.com/gitlabhq/gitlabhq/blob/v11.0.0/config/routes.rb#L35) · [Controller action](https://github.com/gitlabhq/gitlabhq/blob/v11.0.0/app/controllers/autocomplete_controller.rb#L19)

## Download and benchmark a full checkout

From the Understand Anything root, run the following with a fresh destination. This runs the repository's deterministic benchmark across scan, imports, batching, and structural extraction. Its metrics have a wider scope than the strict Ruby counts above. [Benchmark instructions](../benchmarks/large-monorepo.md)

```sh
corpus_dir=$(mktemp -d)
git clone --depth 1 --branch v11.0.0 https://github.com/gitlabhq/gitlabhq.git "$corpus_dir/gitlab"
corepack pnpm --filter @understand-anything/core build
corepack pnpm benchmark:large-repo "$corpus_dir/gitlab" --label gitlab-v11.0.0 --output "$corpus_dir/gitlab-v11.0.0.json"
```
