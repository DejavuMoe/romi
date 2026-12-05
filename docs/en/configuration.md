# Configuration reference

This page lists every configurable item: installer options, startup arguments, environment variables, admin settings and fixed limits, and is the only place that gives their defaults and ranges. For the steps, see [Deployment and upgrade](deployment.md); for common adjustments such as the port and logging, see [Deployment · Common adjustments](deployment.md#common-adjustments).

## Where configuration lives

| Location | Content | How to change it |
| --- | --- | --- |
| Hub installer | Access address, listen port | Run the installer again |
| `/etc/romi/hub.env` | `ROMI_SITE` | Rewritten by the installer; do not edit by hand |
| `/etc/romi/agent.env` | The Agent's address, token, interval, interfaces | Run the Agent installer again |
| Admin panel **Settings**, **Alerts**, **Security** | Public page, history retention, alerts, account | Save in the panel; takes effect immediately |
| Admin panel **Nodes**, **Monitors** | Parameters of each node and probe task | Save in the panel; takes effect immediately |

Every install rewrites `hub.env` and the service files from the parameters of that install, so manual edits are not kept.

## Hub

### Installer `deploy/hub/install.sh`

| Option | Default | Description |
| --- | --- | --- |
| `--site URL` | Required | The address users open the panel at: `https://` plus a domain, optionally with a port; it cannot be an IP or localhost, and cannot have a path |
| `--port PORT` | `28080` | Loopback listen port; repeat it when upgrading, and update the reverse proxy to match |
| `--no-start` | Off | Install and switch the version without starting the service; a running Hub is stopped first |
| `--root-prefix DIR` | None | For tests: install into the given directory and write the service file, without creating accounts or starting anything |
| `--require-systemd` | Off | Fail when `systemctl` cannot be found, including in `--root-prefix` mode |

### Startup arguments `romi-hub`

A native install passes these arguments from the service file, so you normally do not need to set them yourself.

| Argument | Default | Description |
| --- | --- | --- |
| `--listen ADDR` | `127.0.0.1:28080` | Listen address; the startup log warns when a non-loopback address is used |
| `--db PATH` | `romi.db` (`/var/lib/romi/romi.duckdb` after installation) | Database file |
| `--site URL` | Taken from `ROMI_SITE` | Public address, used to generate install commands and to check the origin of requests |
| `--db-memory SIZE` | `512MB` | Memory budget of the DuckDB engine, not a process memory limit |
| `--db-threads N` | The smaller of the core count and 8 | DuckDB worker threads, 1–64 |
| `--db-temp DIR` | `<db>.tmp` (`/var/lib/romi/tmp` after installation) | DuckDB temporary directory, limited to 2GB |
| `--distribution-dir DIR` | None | Serves the Agent install script and binaries; when not configured, `/install.sh` returns 503 |
| `--bootstrap-password-file PATH` | None | Writes the first generated admin password to this file (0600) instead of printing it to the terminal |
| `--version` | | Prints the version and exits, without opening the database |

### Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `ROMI_SITE` | None | Same as `--site`; the argument takes precedence |
| `ROMI_LOG` | `romi_hub=info,tower_http=warn` | Log filter rules, in the form `module=level`, separated by commas |

## Agent

### Installer `/install.sh`

Downloaded from your Hub; the panel gives the complete command.

| Option | Default | Description |
| --- | --- | --- |
| `--server URL` | Required | The Hub's HTTPS address; `http://` is accepted only for loopback addresses |
| `--token-stdin` | Off | Read the node token from standard input; without it the token is entered interactively at the terminal |
| `--register-key KEY` | None | Exchange the short-lived key of the bulk registration window for a token |
| `--interval SECONDS` | `5` | Report interval, see [Report interval](#report-interval) |
| `--iface LIST` | Auto-detected | Interfaces counted for traffic, comma-separated; `-name` excludes an interface from the default set |
| `--init SYSTEM` | `auto` | `auto`, `systemd` or `openrc` |
| `--libc LIBC` | `auto` | `auto`, `gnu` or `musl`; automatic mode picks the GNU build only on glibc 2.36+ |
| `--no-start` | Off | Install and switch the version without starting or restarting the service; a running Agent stays on the old version |
| `--root-prefix DIR` | None | For tests: install into the given directory and write the service file, without creating accounts or starting anything |
| `--require-systemd` | Off | Fail when `systemctl` cannot be found |

### Startup arguments and environment variables `romi-agent`

A native install reads them from `/etc/romi/agent.env`, and Docker reads them from `agent.env` in the compose directory.

| Argument | Environment variable | Default | Description |
| --- | --- | --- | --- |
| `--server URL` | `ROMI_SERVER` | Required | Hub address |
| `--token TOKEN` | `ROMI_TOKEN` | Required | Node token |
| `--interval SECS` | `ROMI_INTERVAL` | `5` | Report interval, see [Report interval](#report-interval) |
| `--iface LIST` | `ROMI_IFACE` | Auto-detected | Traffic interfaces, written the same way as for the installer |
| `--insecure` | | Off | Allows plaintext `ws://` to a remote Hub, and the token is sent in plaintext; there is no option to turn off certificate verification |
| | `ROMI_HOST_ROOT` | None | Mount point of the host root directory, must be an absolute path; set to `/host` in Docker's `compose.yml` |
| `--version` | | | Prints the version and exits |

### Traffic interfaces {#traffic-interfaces}

By default the Agent selects interfaces automatically and avoids double-counting virtual interfaces such as bridges, bonds and tunnels. If the result is not what you expect, append `--iface` to the install command:

| Form | Effect |
| --- | --- |
| `--iface 'eth1'` | Count `eth1` only |
| `--iface 'eth0,eth1'` | Count only these two interfaces |
| `--iface '-eth1'` | Exclude `eth1` from the default set |
| `--iface ''` | Return to automatic detection |

The setting is stored as `ROMI_IFACE` in `agent.env` and is kept automatically on later upgrades that omit `--iface`. For Docker deployments, add the line `ROMI_IFACE=eth1` to `agent.env`.

### Report interval {#report-interval}

The report interval is an integer from 3 to 60 seconds, 5 by default. Set it with `--interval` at install time; for Docker deployments, change `ROMI_INTERVAL` in `agent.env` and recreate the container.

Running the installer again without `--interval` resets the interval to the default; a `ROMI_INTERVAL` written in the `agent.env` of an installed node (including the previous default of 3) stays in effect until the installer is run again. The page refreshes every 2 seconds; the longer the interval, the slower the live values update, while the history charts are unaffected.

## Admin settings

### Site and data

| Setting | Default | Range |
| --- | --- | --- |
| Public status page | Off | On / off |
| Public page default view | Cards | Cards / list |
| Online grace period | 5 minutes | 1–60 minutes |
| Minute history retention | 30 days | 1–3650 days; hourly history is fixed at 365 days |
| Periodic maintenance | Off | Off / 7 / 30 / 90 / 180 days |
| Country/region database URL | Empty | HTTPS direct link without credentials; file ≤ 32 MiB |

### Notifications

| Setting | Default | Range |
| --- | --- | --- |
| Offline alert wait | 3 minutes | 1–30 minutes |
| Traffic threshold | 80% | 0–100, 0 turns it off; one alert at the threshold and one at 100% |
| Expiry advance days | 7 days | 0–365, 0 turns it off |
| Admin sign-in alert | On | On / off |

For the trigger conditions, see [Alert rules](../domain.md#告警).

### Notification channels and templates {#notification-channels-and-templates}

| Channel | Fields | Default template |
| --- | --- | --- |
| Telegram | Bot token, Chat ID, message template | <code v-pre>{{title}}</code> newline <code v-pre>{{message}}</code> |
| Webhook | URL, headers, JSON body template | <code v-pre>{"event":"{{event}}","node":"{{node}}","title":"{{title}}","message":"{{message}}"}</code> |

A Webhook is sent as `POST` with `Content-Type` set to `application/json`. Headers go one per line, written as `Name: value`. The body template must still be valid JSON after substitution, and variable values are escaped automatically.

| Variable | Content |
| --- | --- |
| <code v-pre>{{event}}</code> | Event type: `offline`, `online`, `traffic`, `expiry`, `renew`, `login`, `test` |
| <code v-pre>{{node}}</code> | Name of the related node |
| <code v-pre>{{title}}</code> | Title |
| <code v-pre>{{message}}</code> | Body, which may have several lines |
| <code v-pre>{{site}}</code> | The site name; `romi` when it is not set |
| <code v-pre>{{time}}</code> | Event time (Hub local time) |

Saved tokens and URLs are not echoed back; leaving them empty keeps them, and saving an empty template restores the default.

### Account

| Setting | Default | Rule |
| --- | --- | --- |
| Username | `admin` | 1–64 letters, digits, `.`, `_`, `-` |
| Password | Randomly generated the first time | At least 12 bytes; changing it requires the current password |
| Sign-in sessions | | Valid for 14 days, and can be revoked one by one on the **Security** page |

### Nodes and monitors

| Setting | Default | Range |
| --- | --- | --- |
| Public status page | Public | Public / private |
| Display priority | 0 | 0–999999, higher first |
| Available bandwidth | 0 (not set) | 0–1000000 Mbps |
| Traffic reset day | | 1–31, falling to the end of the month in shorter months |
| Usage mode | Combined up and down | Combined up and down / upload / download / larger of the two |
| Billing cycle | | Monthly, quarterly, semiannual, yearly, biennial, triennial, once |
| TCP probe interval | | 5–3600 seconds |

### Country/region database {#country-region-database}

On the **Settings** page, save an HTTPS direct link to a Country-type MMDB file and update it; the download can be cancelled or retried. The download limit is 32 MiB with a 120-second total timeout; the file is fully validated and replaced atomically, and the old database is kept on failure. Lookups are entirely local. The file is not part of a backup; download it again after a restore.

## Fixed limits

These values are compiled into the program and cannot be configured. For the complete list see [Runtime architecture](../architecture.md).

| Item | Limit |
| --- | --- |
| Bulk registration window | 1 hour, at most 100 nodes |
| Probe tasks per node | 64 |
| Anonymous live connections | 64, 4 per source |
| Admin live connections | 32 |
| History query window | 7 days anonymous, 1 year admin |
| Restorable backup | ≤ 256 MiB after compression |
| Sign-in failure lockout | Locked for 15 minutes after 5 failures from the same source |

## Ports and paths

| Item | Value |
| --- | --- |
| Hub listen | `127.0.0.1:28080` |
| Admin panel | `/admin/` |
| Public status page | `/` |
| Health check | `GET /healthz` |
| Programs | `/opt/romi/hub/`, `/opt/romi/agent/` |
| Data | `/var/lib/romi/` |
| Configuration | `/etc/romi/` |

For the complete directory layout, see [Deployment · Filesystem layout](deployment.md#filesystem-layout).
