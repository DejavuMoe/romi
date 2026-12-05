# Third-party notices

romi is independently maintained by Dejavu Moe under the MIT license in [LICENSE](LICENSE).

## In the release binaries

The Hub binary statically links its Rust crates and DuckDB v2.0.1, built from source through the bundled
`duckdb`/`libduckdb-sys` 1.20001.0 crates together with DuckDB's own C/C++ third-party components, and it embeds
the built admin panel and status page with their JavaScript dependencies. The Agent binary links its own Rust crates.

[THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt) lists every one of these components with its version and
license, followed by the license texts. It is generated from the lockfiles by `scripts/third_party.py`, checked in CI,
and shipped in every release archive and in the Agent image under `/licenses/`.
License texts that the published packages do not carry themselves are kept in [licenses/](licenses/README.md).

The status page draws its globe and day map from land cells in `shared/land.ts`, rasterised from world-atlas 2.0.2
`land-110m.json` (ISC, Michael Bostock), which packages Natural Earth 1:110m land data (public domain).

The status page and admin panel render node country flags from `web/public/assets/flags/*.svg`, copied from
flag-icons 7.6.0 `flags/4x3/` (MIT, Panayiotis Lipiridis).

The interface uses system fonts only; no font files are distributed.

## In the repository only

- The MaxMind GeoIP2 Country test database (`GeoIP2-Country-Test.mmdb`, MIT) and its notice: `server/testdata/maxmind/`.
  It is used by tests and not shipped.

Exact dependency versions are in `server/Cargo.lock`, `agent/Cargo.lock` and `pnpm-lock.yaml`.
