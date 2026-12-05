# 性能测试

下面的工具用于测量上报、历史查询与维护开销。使用 ext4、固定输入和 release 二进制，每次只改变一个因素。
100/500 节点是预设测试规模，实际容量取决于硬件、历史量和查询负载。

| 工具 | 用途 |
| --- | --- |
| `scripts/bench.py` | 实时上报、group commit、CPU/RSS 和 API 时延；默认 20 个节点 |
| `scripts/bench_analytics.py` | 确定性历史、真实 HTTP 查询、读写并发、备份/恢复与维护；默认 100 个节点 |
| `scripts/check_live_capacity.py` | 真实套接字检查实时连接席位与关闭后回收 |
| `scripts/test_bench_transport.py` | 测量工具自身的传输测试，`make check-bench` 运行 |
| `server/src/bin/romi-bench.rs` | bench feature 下的数据生成与 SQL profile，不进入发行二进制 |

```sh
make bench            # 先构建 release，再对 target/release 运行 scripts/bench.py
make bench-fixture
python3 scripts/bench.py --help
python3 scripts/bench_analytics.py --help
```

`make bench` 依赖 `make release`，只构建 release 二进制，不需要 Git 元数据，可以在不含 `.git` 的构建镜像中运行。

运行前固定节点数、历史时长、上报/探测间隔、查询窗口、随机种子、插入顺序、并发与存储位置。
基线和变体至少重复三次；保存原始数据，报告中位数、离散程度、失败和超时，不挑选最好的一次。
结果包含源码/二进制摘要、工具链、硬件、文件系统、输入规模、正确性、错误数、延时与资源使用。
影响精度、样本覆盖或恢复时，先证明正确性再比较性能；不同源提交或输入不混为同一组结果。

`bench.py` 与 `bench_analytics.py` 默认把临时数据库放在系统临时目录；测量时用 `TMPDIR`（`bench_analytics.py` 另有 `--work-dir`、`--db`）指向 ext4 路径（如 `.local/` 或构建镜像）。
