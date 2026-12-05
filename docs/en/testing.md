# Testing

Choose the checks below according to the scope of your change. Run the commands from the repository root; browser tests need Playwright Chromium.

## Linux checks

On Linux, install the locked dependencies and run the full check:

```sh
make setup && make check-linux
```

`make check-linux` includes both frontend builds, lint and unit tests, Rust fmt, Clippy and tests (run by `cargo nextest`, each test in its own process and in parallel, at the version pinned in `mise.toml`), offline checks of the installer and the rehearsal driver,
and version synchronization (including the section for the current version in the [Readiness status](../readiness.md)) and verification of the third-party license inventory.
After dependencies change, run `python3 scripts/third_party.py generate` to regenerate `THIRD_PARTY_LICENSES.txt`; otherwise `make check-licenses` fails.
Security advisories, licenses, banned crates (OpenSSL/native-tls) and sources of Rust dependencies are constrained by `deny.toml` in the repository root.
Check locally with `cargo deny --manifest-path server/Cargo.toml check` (likewise for `agent/`); the Dependencies workflow runs it on PRs and pushes to master that change the Rust dependencies or `deny.toml`, and on a daily schedule, and it is neither a required check nor a release gate.
It does not need Git metadata. `make check` also runs the release checks that modify a temporary Git repository (`make check-release-scripts`), which need a full Git checkout or a disposable CI environment.
`documentation_audit.py check` uses `git ls-files` to check the local links of `docs/`, the root README and its translations (`README.zh-CN.md`, `README.zh-TW.md`, `README.ja.md`), AGENTS, component READMEs, `THIRD_PARTY_NOTICES.md` and the design README,
and must also be run in a checkout that has Git metadata:

```sh
python3 scripts/release.py check
python3 scripts/test_release_matrix.py
python3 scripts/rehearse_release.py check
python3 scripts/package.py check
python3 scripts/documentation_audit.py check
```

For frontend-only changes, run `make frontend check-frontends`; for a local Rust change, run the corresponding Cargo tests and extend to integration checks according to the impact.
For documentation site changes, run `make check-docs`; it checks the generated pages, in-site links and anchors, the logo asset, Chinese search, mobile navigation, whether the page sets of all languages are consistent, and horizontal overflow of all pages in light and dark themes at 320/390/768/1360px.

## Browser and native processes

The first time on Linux, install the locked dependencies and the browser, then run:

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium
make e2e
make smoke
make live-capacity
```

`make e2e` builds the Hub and then starts a temporary service; if you already have the exact artifacts, use `ROMI_E2E_BIN_DIR=<directory> pnpm test:e2e`.
Building the Hub requires the generated frontend pages; before calling Cargo directly, run `make frontend`.
Each E2E test uses its own Hub, database and random loopback port; it does not use an existing instance or production credentials.
The tests therefore run in parallel: one worker per core locally, while CI gives each runner one worker and splits the suite into three shards; `ROMI_E2E_WORKERS` changes it to a count or a share of the cores (`6`, `75%`).
Chart failure tests intercept only the specified requests, and all other requests still go to the real Hub. Agent reports and history calculation are covered by smoke and Rust tests respectively.
`make live-capacity` uses real sockets to check each kind of live-connection seat (values are in [Architecture](architecture.md)) and the reclaiming of seats after closing; CI runs the same script against the x86_64 GNU release binaries, so run it locally first when you change these limits.

The focus areas include sessions, anonymous isolation, save/refresh, error recovery, detail navigation, missing resource samples, copy, the default view and mobile navigation.
`e2e/steady.spec.mjs` checks that pages hold still: it presses every option of every radio group and tab list, and the pressed control must stay where it was on every frame that follows; a page that loads must not shift without input (cumulative layout shift below 0.01). The measurements live in `scripts/steady.cjs`, which the prototype checks share.
Desktop/mobile Chromium emulation is not the same as acceptance on real iOS/Safari, touch hardware or screen readers.
A real HTTPS reverse proxy and systemd are verified by Release Rehearsal, and the Agent's OpenRC installation is verified against the GNU Hub by the OpenRC job of CI, see [Release](release.md);
backup and restore are covered by Rust storage tests and E2E; there is no automated rehearsal of upgrades across versions.

### Running a part

`make e2e` hands the content of `E2E` to Playwright, so one command builds and runs the selected tests:

```sh
make e2e E2E='e2e/admin.spec.mjs'    # one file
make e2e E2E='-g restore'            # tests whose title matches
make e2e E2E='--project desktop'     # the desktop viewport only
make e2e E2E='--last-failed'         # the tests that failed last time
```

A debug build of the Hub reads both sets of pages from disk at run time, and a release build embeds them in the binary. For a frontend-only change it is enough to regenerate the pages; an existing debug Hub does not need rebuilding: `make frontend && pnpm test:e2e <arguments>`.
Before committing, run the whole suite without `E2E`.

### When a test fails

Output to a terminal has one line per test; output that is redirected or read through a pipe has one character per test and ends with only the failed tests, each with its assertion, call site, that test's Hub log (credentials replaced) and attachment paths.
Under `test-results/` every failed test has a directory with the page snapshot `error-context.md` and the screenshot at the failure (flows that show a token take none); `test-results/.last-run.json` lists the failed tests, and `--last-failed` reruns from it.
`playwright-report/` is the HTML report of the same result. Neither directory is committed, and screenshots and logs must not contain credentials, databases or browser authentication state.

The prototype is checked apart from the product: `make check-prototype` checks the prototype in `designs/romi-next` in a browser, without a Hub; `ONLY=<check numbers>` and `MATCH=<states>` run a part of it. It likewise runs in parallel and lists every failure at once; the checks are described in `designs/romi-next/README.md`.
