# Advanced configuration

This page covers common adjustments beyond the default installation, organized by task. The accepted values of every option are in the [Configuration reference](configuration.md).

## Change the Hub port

The Hub listens on `127.0.0.1:28080` by default. To use another port, run the installer again and point the reverse proxy upstream at the same port:

```sh
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com --port 28090
```

Pass the same `--port` on every later upgrade; otherwise it reverts to 28080.

## Adjust the log level

Logging is controlled by the environment variable `ROMI_LOG`, which defaults to `romi_hub=info,tower_http=warn`. The installer rewrites `hub.env` and the service file, so keep this setting in a systemd drop-in:

```sh
sudo systemctl edit romi-hub
```

Save the following content, then run `sudo systemctl restart romi-hub`:

```ini
[Service]
Environment=ROMI_LOG=romi_hub=debug,tower_http=info
```

When you are done troubleshooting, remove this block and restart to return to the default level.

## Choose the traffic interfaces

By default the Agent selects interfaces automatically and avoids double-counting virtual interfaces such as bridges, bonds and tunnels. If the result is not what you expect, append `--iface` to the install command:

| Form | Effect |
| --- | --- |
| `--iface 'eth1'` | Count `eth1` only |
| `--iface 'eth0,eth1'` | Count only these two interfaces |
| `--iface '-docker0'` | Exclude `docker0` from the default set |
| `--iface ''` | Return to automatic detection |

The setting is stored as `ROMI_IFACE` in `agent.env` and is kept automatically on later upgrades that omit `--iface`. For Docker deployments, add the line `ROMI_IFACE=eth1` to `agent.env`.

## Adjust the report interval

The report interval is an integer from 3 to 60 seconds, 5 by default. Set it with `--interval` at install time; for Docker deployments, change `ROMI_INTERVAL` in `agent.env` and recreate the container.

Running the installer again without `--interval` resets the interval to 5 seconds. The page refreshes every 2 seconds; the longer the interval, the slower the live values update, while the history charts are unaffected.

## Install the Agent unattended

The command shown in the panel asks for the token in the terminal. For scripted deployments there are two approaches:

- **Bulk registration**: open the one-hour registration window on the **Nodes** page; every host runs the same command with `--register-key` and gets its own token.
- **Token from standard input**: the token stays out of the command line and the shell history.

  ```sh
  printf '%s' "$ROMI_TOKEN" | sudo sh "$tmp" --server 'https://hub.example.com' --token-stdin
  ```

## Connect many nodes

- **Reverse proxy connections**: every online Agent uses two connections in Nginx. The product of `worker_processes` and `worker_connections` must exceed twice the number of nodes plus browser connections; also raise `worker_rlimit_nofile`.
- **Hub file descriptors**: the service file already sets `LimitNOFILE=65536`; no adjustment is needed.
- **Memory**: start with 1 GiB and adjust to the history size and measurements. Memory use rises temporarily during database maintenance and when deleting nodes, see [Storage · Maintenance](storage.md#maintenance).
- **History size**: shortening the minute-history retention reduces the database and backups, see below.

For how capacity is measured, see [Benchmarks](bench.md).

## Use a CDN

A CDN is not required. When using Cloudflare or another CDN, the following must hold:

1. The CDN connects to the origin over HTTPS and keeps `Host` unchanged. With HTTP origin requests, adding and installing nodes is refused.
2. WebSocket is enabled.
3. Restore the visitor address in Nginx with the realip module (`set_real_ip_from`, `real_ip_header`); otherwise all visitors share the rate-limit quota of the CDN edge address.

For details, see [Deployment · Reverse proxy](deployment.md#reverse-proxy).

## Show the country or region of nodes

On the **Settings** page, enter an HTTPS direct link to a Country-type MMDB file and update. The file must not exceed 32 MiB; it is validated and queried locally after download, and the old file is kept if the update fails. This file is not part of backups; download it again after a restore.

## History retention and database maintenance

| Goal | How |
| --- | --- |
| Keep detail longer or shorter | Change the minute-history retention days on the **Settings** page (1–3650, default 30) |
| Reclaim disk space | Run maintenance once on the **Data** page |
| Automatic periodic maintenance | On the **Data** page, set periodic maintenance to 7, 30, 90 or 180 days; it is off by default |

Hourly history is always kept for 365 days. Neither cleanup nor maintenance resets cumulative traffic. A backup that is larger than 256 MiB after compression cannot be restored on the same version; shorten the retention or run maintenance first, see [Storage · Backup format and limits](storage.md#backup-format-and-limits).

## Install the Hub and an Agent on the same host

The Hub and the Agent have separate version directories and services, so they can be installed on the same host and upgraded independently. After the Hub is installed, add a node in the panel and run the install command as for any ordinary node.

## Use Docker when GHCR is unreachable

Download `romi-agent-vX.Y.Z-docker-<arch>.tar.gz` from the release assets, verify it, and import the image:

```sh
docker load --input romi-agent-vX.Y.Z-docker-x86_64.tar.gz
docker tag romi-agent:X.Y.Z ghcr.io/dejavumoe/romi-agent:X.Y.Z
```

Then use `compose.yml` as usual, see [Deployment · Agent Docker](deployment.md#agent-docker).

## Database memory and threads

DuckDB uses a 512MB memory budget and at most 8 threads by default. The native installer has no option to change them, and edits made directly to the service file are overwritten on the next install. For the defaults and behavior, see [Storage · Files and startup](storage.md#files-and-startup).
