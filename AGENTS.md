# romi contributor contract

Read `docs/README.md`, then the requirement, module and test the change touches. Read only what it needs.

## Authority and boundaries

- Production code and tests define behavior. UI tokens and contracts live in `styles/theme.css`, `scripts/check_css_scale.mjs` and the E2E suite.
- romi owns its requirements and release process; other projects are references, never baselines or gates.
- Keep the Linux probe boundary, DuckDB, rustls with no OpenSSL (`deny.toml`), authentication, the anonymous projection, input limits, data integrity and required third-party notices.
- Never put prompts, task transcripts, temporary plans or invented verification results into product code or project documentation.

## Work

- Edit and run Git in the Windows checkout. `origin` (`ssh://git@ssh.via.moe/dejavu/romi.git`) is the only remote; Forgejo mirrors to GitHub, so never add or manage a GitHub remote.
- Linux work: `linux-task.ps1 -Mode build -Project <repo> -Command '<command>'`. Never copy `.git` into WSL, never edit only the build mirror, never run two build jobs for this project at once.
- Start from an acceptance check; reuse existing code and dependencies and prefer one small complete change over new layers.
- Product UI: edit production code directly with Vite HMR, verify with `make frontend check-frontends check-css-scale` and the affected `make e2e-fast E2E='<spec>'`, and attach before/after screenshots to the PR.
- Docs: one fact, one owning document, found through `docs/README.md`; delete stale text instead of adding another status narrative. zh-CN is authoritative; `en`, `zh-TW` and `ja` are operator translations synced in batch at release, except install, security and data-loss fixes, which update immediately.

## Verify

| Surface | Check |
| --- | --- |
| Frontend and shared | `make frontend check-frontends check-css-scale` |
| Hub server | `make check-server` |
| Agent | `make check-agent` |
| Broad Linux gate | `make check-linux` |
| Release scripts | `make check-release-scripts` |
| Dependencies and licenses | `cargo deny --manifest-path server/Cargo.toml check` (and `agent/`), `make check-licenses` |
| Browser | `make e2e-fast E2E='<spec>'` against a fresh Hub |

## Deliver

- Conventional Commits; report the checks you ran, the limits that remain and the exact branch and commit.
- Git-mutating release fixtures run on Windows or disposable CI, never in the WSL build mirror.
- History replacement, remote mutation and publishing require explicit authorization and `docs/release.md`.

See `docs/engineering.md` for guidelines and `docs/testing.md` for commands.
