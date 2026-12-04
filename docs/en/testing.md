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
Chart failure tests intercept only the specified requests, and all other requests still go to the real Hub. Agent reports and history calculation are covered by smoke and Rust tests respectively.
`make live-capacity` uses real sockets to check each kind of live-connection seat (values are in [Architecture](architecture.md)) and the reclaiming of seats after closing; CI runs the same script against the x86_64 GNU release binaries, so run it locally first when you change these limits.

The focus areas include sessions, anonymous isolation, save/refresh, error recovery, detail navigation, missing resource samples, copy, the default view and mobile navigation.
Desktop/mobile Chromium emulation is not the same as acceptance on real iOS/Safari, touch hardware or screen readers.
A real HTTPS reverse proxy and systemd are verified by Release Rehearsal, and the Agent's OpenRC installation is verified against the GNU Hub by the OpenRC job of CI, see [Release](release.md);
backup and restore are covered by Rust storage tests and E2E; there is no automated rehearsal of upgrades across versions.

Failure reports go in `playwright-report/` and `test-results/`, neither of which is committed. Screenshots and logs must not contain credentials, databases or browser authentication state.
