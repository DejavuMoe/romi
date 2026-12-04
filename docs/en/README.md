# Documentation

For first use, install the Hub and Agent from the [Quick start](quick-start.md), then configure the public page, monitoring and notifications as described in [Daily use](guide.md).

## Usage and operations

| Document | Content |
| --- | --- |
| [Quick start](quick-start.md) | Install the Hub, sign in, connect the first host |
| [Daily use](guide.md) | View nodes, traffic and history, configure monitoring and notifications, open the status page |
| [Deployment and upgrade](deployment.md) | HTTPS proxy, system services, Agent Docker, upgrade and troubleshooting |
| [Advanced configuration](advanced.md) | Ports, logs, traffic interfaces, report interval, CDN and many nodes |
| [Configuration reference](configuration.md) | Installer options, startup arguments, environment variables, admin settings and fixed limits |
| [Feature scope](requirements.md) | Supported metrics, platforms and feature limits |
| [Nodes, traffic and alerts](domain.md) | Online status, billing cycle, cumulative amounts and alert rules |
| [Storage, backup and restore](storage.md) | History retention, database parameters, backup limits and restore flow |
| [Security](security-baseline.md) | Authentication, anonymous access, credentials and transport |

## Development and maintenance

| Document | Content |
| --- | --- |
| [Development guide](engineering.md) | Local environment, development servers and contribution conventions |
| [Testing](testing.md) | Choose checks by scope of change, run browser and integration tests |
| [Codebase guide](codebase-guide.md) | Modules, business flows, interfaces and database tables |
| [Runtime architecture](architecture.md) | Requests, connections, queues and concurrency limits |
| [UI capabilities](ui/capabilities.md) · [UI constraints](product/constraints.md) · [UI implementation](ui/implementation.md) | Page behavior, interaction rules and source locations |
| [Performance testing](bench.md) | Load generation, capacity measurement and controlled experiments |
| [Release](release.md) · [Local snapshot](local-release.md) | Build, verification and packaging |
| [Verification records](../readiness.md) | Checks run for specific versions and what they did not cover |
| [License and logo](legal.md) | MIT, third-party components and the romi logo |

This directory is the English version. The Simplified Chinese, Traditional Chinese and Japanese versions are in [`docs/`](../README.md), [`zh-TW/`](../zh-TW/README.md) and [`ja/`](../ja/README.md), and their pages correspond one to one with this directory; version records exist only in Simplified Chinese.

The parent directory is also the content source of the VitePress site. Run `pnpm docs:dev` at the repository root and open `http://127.0.0.1:4312/`; after making changes run `make check-docs`.
