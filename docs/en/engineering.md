# Development guide

romi's Hub and Agent use Rust, and the admin panel and public page use React. Read the [Codebase guide](codebase-guide.md) first to locate modules; for check commands see [Testing](testing.md).

## Prepare the environment

A Linux build needs a C/C++ compiler, and DuckDB is compiled statically from source. Node.js, pnpm and Python versions are in `mise.toml`, and the Rust version is in `rust-toolchain.toml`.

After installing the corresponding toolchains, run in the repository root:

```sh
make setup
make check-linux
```

`make setup` installs the locked frontend dependencies and fetches the Rust dependencies. The first DuckDB build takes a long time; later builds can reuse the artifacts.

## Run locally

Start the Hub, the admin panel and the public page in three separate terminals:

```sh
make dev-server  # Hub: http://127.0.0.1:9911
make dev-admin   # Admin panel: http://127.0.0.1:5173/admin/
make dev-web     # Public page: http://127.0.0.1:5174
```

The development Hub prints the initial administrator password on first start. Both frontend dev servers proxy API requests to the Hub.
Creating nodes and registering distribution still need an HTTPS domain entry; for the full installation flow see [Deployment](deployment.md); browser tests use separate instances.

When you only change documentation, run `pnpm docs:dev` and preview at `http://127.0.0.1:4312/`.

## Change and check

| Change | Check |
| --- | --- |
| Documentation text | Verify facts against the source and run `python3 scripts/documentation_audit.py check` |
| Documentation site | `make check-docs`, which checks the build, navigation, search and responsive layout |
| Frontend or shared modules | `make frontend check-frontends`, then the affected E2E |
| Hub or Agent | The corresponding Cargo tests, fmt and Clippy; use `make check-linux` for the full check |
| Storage | Cover transactions, precision, concurrency, restore failure and migration scenarios |
| Installation or packaging | Self-tests of the relevant scripts; system services are verified in a disposable rehearsal environment |

The product UI is specified by the approved prototype in `designs/romi-next/`; the prototype, the approval and the implementation are committed separately. The workflow tool is in `.agents/skills/prototype-first-ui/`; mock data and the prototype runtime do not enter production code. VitePress documentation pages are edited, built and verified directly.

Documentation is maintained by topic, and the in-repository index is `docs/README.md`. A fact is explained in detail in only one document, and other pages link to it.

The Simplified Chinese pages at the site root are the authoritative source; the English, 繁體中文 and 日本語 translations use the same relative paths under `docs/en/`, `docs/zh-TW/` and `docs/ja/`. When you change a page, update the other three translations at the same time; linked headings in the translations use the same explicit English anchors as the Chinese page. Documents recorded per version (`release-v*.md`, `readiness.md`) exist only in Simplified Chinese.

## Submit changes

For larger changes, open an Issue first to discuss the scope. Commits use `type(scope): subject`, for example `fix(agent): handle missing network counters`. Each commit focuses on one problem and states the relevant verification and what is not covered.

The default branch is `master`. A PR description should state the behavior before and after the change and how to reproduce or verify it; screenshots, logs and test data must not contain credentials.
Before releasing a version, check the candidate and the artifacts according to the [release process](release.md).
