.DEFAULT_GOAL := help
# Kept when already set, so checkouts that build the same dependencies can
# share one directory instead of compiling DuckDB once each. Builds in a shared
# directory wait for each other, and target/debug/romi-hub there is whichever
# checkout built last: run the browser tests with ROMI_E2E_BIN_DIR or build first.
export CARGO_TARGET_DIR ?= $(CURDIR)/target
.PHONY: help setup frontend frontend-force build build-server release-binaries release release-candidate systemd-rehearsal
.PHONY: check check-linux check-server check-agent check-scripts check-css-scale check-bench check-licenses check-frontends check-docs check-format check-clippy check-rust-tests check-release-scripts
.PHONY: check-frontend-shared check-frontend-admin check-frontend-web force-assets smoke e2e e2e-fast live-capacity bench bench-fixture dev dev-server dev-admin dev-web

frontend_inputs := VERSION package.json pnpm-lock.yaml pnpm-workspace.yaml mise.toml $(shell find shared styles -print)
e2e_bin_dir = "$${ROMI_E2E_BIN_DIR:-$(CARGO_TARGET_DIR)/debug}"

help:
	@echo 'make setup       Install locked frontend dependencies and fetch Rust dependencies'
	@echo 'make frontend    Build changed frontend assets in parallel (frontend-force rebuilds both)'
	@echo 'make build       Build both frontends, server and agent (debug)'
	@echo 'make build-server  Build frontend assets and the debug Hub'
	@echo 'make check       Lint, typecheck/build frontends and run existing tests'
	@echo 'make check-linux Run runtime checks without Git metadata or Git-mutating release fixtures'
	@echo 'make check-server / check-agent  Format, lint and test one Rust component'
	@echo 'make check-scripts / check-css-scale / check-bench  Run script, CSS or benchmark checks'
	@echo 'make check-licenses / check-frontends  Check third-party notices or frontend lint and tests'
	@echo 'make check-format / check-clippy / check-rust-tests  Run one Rust check across both components'
	@echo 'make check-release-scripts  Run release tooling and rehearsal fixtures in a Git checkout'
	@echo 'make check-docs  Build and exercise the VitePress documentation site'
	@echo 'make smoke       Build release binaries and verify server + agent over loopback'
	@echo 'make e2e         Build the Hub and run desktop/mobile browser tests'
	@echo 'make e2e-fast    Refresh frontend assets and use an existing debug Hub'
	@echo "                 E2E='<Playwright arguments>' runs a part of them"
	@echo 'make live-capacity  Build and check the live viewer limits over real sockets'
	@echo 'make bench       Run the storage benchmark against target/release (see scripts/bench.py)'
	@echo 'make bench-fixture  Build the benchmark-only large-history fixture/profiler'
	@echo 'make dev         Run the Hub and both HMR servers together'
	@echo 'make dev-server  Run server on 127.0.0.1:9911, data under .local/'
	@echo 'make dev-admin   Run admin HMR on 127.0.0.1:5173/admin/'
	@echo 'make dev-web     Run public web HMR on 127.0.0.1:5174/'
	@echo 'make release / release-binaries  Build local release binaries'
	@echo 'make release-candidate Build/verify a release-shaped candidate for x86_64-unknown-linux-gnu'
	@echo 'make systemd-rehearsal Run the real systemd rehearsal from dist/release (requires root; 127.0.0.1:28080 free)'
	@echo ''
	@echo 'The Hub links DuckDB from source, so a C/C++ toolchain (cc and c++) is'
	@echo 'required; nothing else is. Agent builds need neither. Public release'
	@echo 'packaging refuses a dirty tree; see docs/release.md.'

setup:
	pnpm install --frozen-lockfile
	cargo fetch --locked --manifest-path server/Cargo.toml
	cargo fetch --locked --manifest-path agent/Cargo.toml

frontend:
	$(MAKE) $(if $(filter -j%,$(MAKEFLAGS)),,-j2) --output-sync=target admin/dist/.built server/target/theme/.built

frontend-force:
	rm -f admin/dist/.built web/dist/.built server/target/theme/.built
	$(MAKE) frontend

admin/dist/.built: $(frontend_inputs) admin admin/index.html admin/package.json $(wildcard admin/vite.config.* admin/tsconfig*) $(shell find admin/src admin/public -print)
	pnpm --dir admin run build
	touch $@

web/dist/.built: $(frontend_inputs) web web/index.html web/package.json $(wildcard web/vite.config.* web/tsconfig*) $(shell find web/src web/public -print)
	pnpm --dir web run build
	touch $@

server/target/theme/.built: web/dist/.built
	rm -rf server/target/theme
	mkdir -p server/target/theme
	cp -R web/dist server/target/theme/dist
	rm -f server/target/theme/dist/.built
	touch $@

# An interrupted build or manual cleanup can leave a stamp without its entry page.
admin/dist/.built: $(if $(wildcard admin/dist/index.html),,force-assets)
web/dist/.built: $(if $(wildcard web/dist/index.html),,force-assets)
server/target/theme/.built: $(if $(wildcard server/target/theme/dist/index.html),,force-assets)

build: build-server
	cargo build --locked --manifest-path agent/Cargo.toml

build-server: frontend
	cargo build --locked --manifest-path server/Cargo.toml --bin romi-hub

release-binaries: frontend
	cargo build --locked --release --manifest-path server/Cargo.toml
	cargo build --locked --release --manifest-path agent/Cargo.toml

release: release-binaries

# A public-release-shaped candidate: exact VERSION, exact HEAD commit, clean
# worktree, but no Git tag is created and nothing is published. The release
# workflow's manual dry run uses scripts/release_matrix.py prepare instead.
release-candidate: release
	python3 scripts/release.py package --candidate

# Manual-only, destructive, real systemd rehearsal. Run only on a disposable
# host with no existing /opt/romi, /var/lib/romi or /etc/romi state.
systemd-rehearsal:
	@test "$$(id -u)" = 0 || { echo 'systemd-rehearsal must run as root on a disposable host' >&2; exit 2; }
	python3 scripts/systemd_rehearsal.py

check: check-linux
	$(MAKE) check-release-scripts

check-release-scripts:
	python3 scripts/test_release_tools.py
	python3 scripts/release.py check
	python3 scripts/test_systemd_rehearsal.py

# Build mirrors contain no .git. Release self-tests also mutate temporary Git
# repositories, so keep them in check (CI), outside the Windows-owned WSL path.
check-linux: frontend
	$(MAKE) $(if $(filter -j%,$(MAKEFLAGS)),,-j4) --output-sync=target check-scripts check-licenses check-frontends check-format
	$(MAKE) check-clippy
	$(MAKE) check-rust-tests

check-scripts: check-css-scale
	python3 scripts/version.py check
	python3 scripts/test_installers.py

check-css-scale:
	node scripts/check_css_scale.mjs

check-bench:
	python3 scripts/test_bench_transport.py

# Needs locked dependencies installed (make setup): it reads crate sources and
# node_modules to regenerate the notices every release archive carries.
check-licenses:
	python3 scripts/third_party.py check

check-frontends:
	$(MAKE) $(if $(filter -j%,$(MAKEFLAGS)),,-j3) --output-sync=target check-frontend-shared check-frontend-admin check-frontend-web

check-frontend-shared:
	node shared/contract.test.ts
	node shared/i18n.test.ts
	./admin/node_modules/.bin/oxlint shared
	./admin/node_modules/.bin/oxlint e2e playwright.config.mjs

check-frontend-admin:
	pnpm --dir admin run lint
	pnpm --dir admin test

check-frontend-web:
	pnpm --dir web run lint
	pnpm --dir web test

check-docs:
	pnpm docs:build
	pnpm docs:test

check-format:
	cargo fmt --manifest-path server/Cargo.toml --all --check
	cargo fmt --manifest-path agent/Cargo.toml --all --check

check-clippy:
	cargo clippy --locked --manifest-path server/Cargo.toml --all-targets -- -D warnings
	cargo clippy --locked --manifest-path agent/Cargo.toml --all-targets -- -D warnings

# Hub tests share process-global fault-injection hooks; nextest gives every
# test its own process, so they run in parallel without seeing each other.
check-rust-tests:
	cargo nextest run --locked --manifest-path server/Cargo.toml
	cargo nextest run --locked --manifest-path agent/Cargo.toml

check-server: frontend
check-server check-agent: check-%:
	cargo fmt --manifest-path $*/Cargo.toml --all --check
	cargo clippy --locked --manifest-path $*/Cargo.toml --all-targets -- -D warnings
	cargo nextest run --locked --manifest-path $*/Cargo.toml

# Release binaries, as CI uses: a debug Agent is larger than the Hub accepts
# for distribution (16 MiB), so a debug smoke run would stop at Hub startup.
smoke: release-binaries
	python3 scripts/smoke.py --release

# E2E carries Playwright arguments, so one command builds and runs a part of
# the suite: make e2e E2E='e2e/admin.spec.mjs --project desktop -g backup'
e2e: frontend build-server
	ROMI_E2E_BIN_DIR=$(e2e_bin_dir) pnpm test:e2e $(E2E)

e2e-fast: frontend
	@test -x $(e2e_bin_dir)/romi-hub || { echo 'Hub binary missing: run make build-server first' >&2; exit 2; }
	ROMI_E2E_BIN_DIR=$(e2e_bin_dir) pnpm test:e2e $(E2E)

# The viewer limits CI checks against its packaged binaries; run here against
# the debug build so a change to them is caught before a push.
live-capacity: build
	python3 scripts/check_live_capacity.py --bin-dir target/debug

# Release binaries: a debug build leaves the Hub's own code unoptimized, and the
# numbers would say nothing about a deployed hub.
bench: release
	python3 scripts/bench.py --bin-dir target/release

# Benchmark-only fixture generator/profiler. Feature-gated so it never enters
# make release or the shipped binary; scripts/bench_analytics.py
# invokes it and drives the real HTTP endpoints.
bench-fixture:
	cargo build --locked --release --features bench --bin romi-bench --manifest-path server/Cargo.toml

dev:
	@bash -c 'set -m; \
		trap '\''kill -- "$${groups[@]}" 2>/dev/null; wait'\'' EXIT; \
		trap "exit 130" INT; trap "exit 143" TERM; \
		$(MAKE) dev-server & groups+=(-$$!); \
		$(MAKE) dev-admin & groups+=(-$$!); \
		$(MAKE) dev-web & groups+=(-$$!); \
		wait -n'

dev-server: frontend
	mkdir -p .local
	cargo run --locked --manifest-path server/Cargo.toml -- --listen 127.0.0.1:9911 --db .local/romi.db

dev-admin:
	pnpm --dir admin run dev --host 127.0.0.1 --port 5173 --strictPort

dev-web:
	pnpm --dir web run dev --host 127.0.0.1 --port 5174 --strictPort
