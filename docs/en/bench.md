# Performance testing

The tools below measure the cost of reporting, history queries and maintenance. Use ext4, fixed inputs and release binaries, and change only one factor at a time.
100/500 nodes are preset test sizes; actual capacity depends on hardware, history volume and query load.

| Tool | Purpose |
| --- | --- |
| `scripts/bench.py` | Live reporting, group commit, CPU/RSS and API latency; 20 nodes by default |
| `scripts/bench_analytics.py` | Deterministic history, real HTTP queries, read/write concurrency, backup/restore and maintenance; 100 nodes by default |
| `scripts/design_ablation.py` | Single-factor Hub ablation: 100/500 nodes, 3 repetitions each, run on ext4 only; needs a Hub built with `--features bench`, and the switches are `ROMI_BENCH_BATCH_OPS`, `ROMI_BENCH_PUSH_MS`, `ROMI_BENCH_NO_SNAPSHOT_CACHE` |
| `scripts/design_baseline.py` | Runs the same set of end-to-end load checks against a verified baseline release |
| `scripts/rollup_ablation.py` | Query comparison of minute detail versus hourly rollups, using the production schema/SQL; needs Python duckdb 2.0.1 of the same version as the engine |
| `scripts/check_live_capacity.py` | Real-socket check of live connection seats and their reclaiming after closing |
| `scripts/ci_ablation.py` | Measures the full CI gate and diagnostic ablations on a fresh runner |
| `scripts/frontend_ablation.mjs` | Differential check of the current formatting functions against the local baseline version |
| `server/src/bin/romi-bench.rs` | Data generation and SQL profiles under the bench feature; not part of the release binaries |
| `scripts/documentation_audit.py` | Documentation size and duplication, local links; confirms that production source is unchanged during documentation ablation. It does not measure runtime performance, and does not verify semantic consistency between the documentation and the source |

```sh
make bench            # build release first, then run scripts/bench.py against target/release
make bench-fixture
python3 scripts/bench.py --help
python3 scripts/bench_analytics.py --help
```

`make bench` depends on `make release`, which runs `scripts/package.py record` and records the source state with `git ls-files`; it must therefore run in a checkout with Git metadata, and a build mirror without `.git` fails at this step.

Before running, fix the node count, history duration, report/probe intervals, query windows, random seed, insertion order, concurrency and storage location.
Repeat the baseline and each variant at least three times; keep the raw data and report the median, dispersion, failures and timeouts, without picking the best run.
Results include the source/binary digests, toolchain, hardware, file system, input size, correctness, error count, latency and resource usage.
When precision, sample coverage or restore is affected, prove correctness before comparing performance; do not mix results from different source commits or inputs into one group.

`bench.py` and `bench_analytics.py` put their temporary databases in the system temp directory by default; when measuring, point `TMPDIR` (`bench_analytics.py` also has `--work-dir` and `--db`) at an ext4 path (such as `.local/` or a build mirror).
