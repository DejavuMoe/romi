# 第三方许可原文

`scripts/third_party.py` 生成 `THIRD_PARTY_LICENSES.txt` 时，大多数许可原文直接取自 cargo registry 与 `node_modules` 中的包。
本目录只存放包本身没有附带、需要从上游取得的原文：

| 路径 | 来源 |
| --- | --- |
| `duckdb-v2.0.1/<组件>.txt` | [duckdb/duckdb](https://github.com/duckdb/duckdb/tree/v2.0.1/third_party) `v2.0.1` 标签下 `third_party/<组件>/` 的许可文件；`libduckdb-sys` 的 `bundled` + `parquet` 构建编入这些 C/C++ 组件（以 crate 内 `duckdb.tar.gz` 的 `manifest.json` 中 base、`core_functions` 与 `parquet` 引用的 `third_party` 目录为准），但发布的 crate 不含其许可 |
| `tailwindcss.txt` | [tailwindlabs/tailwindcss](https://github.com/tailwindlabs/tailwindcss) `v4.3.3` 的 `LICENSE`（MIT）；`styles/reset.css` 的元素重置改写自其 Preflight，项目不再依赖该包 |
| `world-atlas.txt` | [topojson/world-atlas](https://github.com/topojson/world-atlas) `v2.0.2` 的 `LICENSE`（ISC）；`shared/land.ts` 的陆地格点由其 `land-110m.json` 栅格化而来，底层数据为 Natural Earth 1:110m 陆地（公有领域） |
| `flag-icons.txt` | [lipis/flag-icons](https://github.com/lipis/flag-icons) `v7.6.0` 的 `LICENSE`（MIT）；`web/public/assets/flags/*.svg` 为其 `flags/4x3/` 下的两字母 ISO 3166-1 alpha-2 国家/地区旗帜图标，项目不依赖该 npm 包 |
| `packages/<包名>.txt` | 发布包未附许可文件时，取自该包上游仓库的许可文件（`duckdb`、`react-remove-scroll-bar`） |

升级 DuckDB 时按新版本另建 `duckdb-vX.Y.Z/`（版本取自 `server/src/db/schema.rs` 的 `ENGINE_VERSION`）；
依赖变化后运行 `python3 scripts/third_party.py generate`。`make check-licenses` 在两者不一致时失败。
