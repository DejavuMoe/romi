# Deployment and upgrade

This page describes how to install the Hub and the Agent, where files live, the reverse proxy, upgrades, uninstallation and troubleshooting. For a first installation, start with the [Quick start](quick-start.md);
the full list of options is in the [Configuration reference](configuration.md), and adjustments beyond the default installation are in [Common adjustments](#common-adjustments).

## Supported environments

| Component | System | Delivery |
| --- | --- | --- |
| Hub | Linux with glibc 2.36 or later and systemd as init (such as Debian 12+); requires the system libstdc++ | Release package with the GNU build only; no Docker image |
| Agent | Linux with systemd (Debian and others) or OpenRC (Alpine) | GNU and static musl builds, plus a [Docker image](#agent-docker) |

- Systems such as Alpine (musl or OpenRC) cannot run the Hub; the installer exits with an error on hosts without systemd.
- The Hub and the Agent each run under their own non-root account. The Hub listens on loopback only, and external HTTPS is terminated by the reverse proxy.
- A native installation needs a shell, curl, sha256sum and the system account management tools.
- The Agent installer supports `--init auto|systemd|openrc`; for the platform matrix and artifacts, see [Release](../release.md).
- There is no installation path that runs `curl | sh` from the mutable master source.

## Install sources and verification

The Hub is installed from a release package, and the Agent is installed from your Hub. The two use different provenance checks.

### Install the Hub

1. Download the immutable release assets from the GitHub Release;
2. Verify the attestation and `SHA256SUMS` as described in [Release](../release.md);
3. Extract `romi-hub-vX.Y.Z-<target>.tar.gz` into an empty directory;
4. In the extracted directory, run the Hub installer shipped with romi, `deploy/hub/install.sh --site https://hub.example.com`; see the [Quick start](quick-start.md) for the command.

The installer downloads no source or binaries and does not verify the attestation or `SHA256SUMS` itself; it checks `release.json` (Hub component, public release, version and target) and runs `--version` on both binaries, and it rejects release candidates and local snapshots.
`--site` must be `https://` plus a domain (a port is allowed); it cannot be an IP or localhost, and it cannot contain a path, query or userinfo.
The Hub listens on `127.0.0.1:28080` by default; change it with `--port` (and update the Nginx `proxy_pass` to match).
`--no-start` does not start the Hub; on a system where it is already running, the installer still stops the Hub before switching `current`, and you must then run `systemctl start romi-hub` manually.

### Connect an Agent

Once the Hub is installed and the built-in Agent distribution is configured:

1. An admin creates a node in the panel or opens a short registration window;
2. The node downloads `/install.sh` from the **trusted HTTPS domain of the Hub**;
3. The installer fetches the exact version of the Agent from the same Hub;
4. It verifies the size and SHA-256 locally and self-checks with `romi-agent --version` on a temporary copy under `/opt/romi/agent/releases/`
   (it does not execute in `/tmp`, which is often mounted noexec); on failure it keeps the error output of the binary or shell and points out causes such as a glibc that is too old, noexec or permission denied, or a missing interpreter;
5. It installs a systemd or OpenRC service for the target system, and the Agent connects to the same Hub.

The authenticity boundary of this step is the **Hub's HTTPS certificate and domain**. The SHA-256 returned by the Hub proves that the transfer and the installed
artifact match, but it comes from the same Hub as the binary and is not an independent third-party signature.

## Filesystem layout {#filesystem-layout}

```text
/opt/romi/
    hub/                        # owned by the Hub installer
        releases/
            <version>/
                romi-hub
                romi-agent
                VERSION
                release.json
        current -> releases/<version>/
    agent/                      # owned by the Agent installer
        releases/
            <version>/
                romi-agent
                VERSION
                release.json
        current -> releases/<version>/
/var/lib/romi/
    romi.duckdb                 # romi.duckdb.wal and romi.duckdb.lock sit beside it, see Storage
    GeoLite2-Country.mmdb      # optional, downloaded in the background
    tmp/                        # 0700, the Hub's private DuckDB temporary directory
    bootstrap-password          # generated on first start, 0600
    distribution/
        <version>/
            romi-agent          # this host's target, 0640 root:romi
            distribution.json   # 0640 root:romi
            <target>/           # one directory (0750) for each other target, files 0640, all root:romi
                romi-agent
                distribution.json
/etc/romi/
    hub.env                     # ROMI_SITE, 0640 root:romi
    agent.env                   # the Agent's address, token and interval, 0600
/etc/systemd/system/romi-hub.service
```

Purpose of the directories:

- Binaries and version metadata live in `/opt/romi/<component>/releases/<version>/`, read-only and controlled by root;
- The Hub and the Agent each have their own `releases/` and `current`, so both can be installed on one machine and upgraded independently;
- DuckDB, the optional Country database, the temporary directory and the distribution cache live in `/var/lib/romi/`, **never inside `/opt` or a version directory**;
- Installing or upgrading does not move or overwrite the database;
- The distribution directory is controlled by root and is read-only for the Hub process;
- `/var/lib/romi` belongs to the Hub account. When the installer runs as root, it refuses a `tmp` or `distribution` in it that is a symlink or not a directory, and it does not follow links to change permissions or ownership; an existing `tmp` is left as it is;
- The Agent service account gets only the minimum permissions it needs to run.

## Service accounts and service files

The Hub uses the dedicated system account `romi`, with no interactive shell. The Agent uses the dedicated system account `romi-agent`,
also with no interactive shell. Neither gets any Linux capabilities.

The Hub's systemd unit comes from `deploy/hub/romi-hub.service.in` in the release archive.
The Agent always uses the unit and OpenRC script embedded in `install.sh` and never reads template files from the script's directory; `deploy/agent/romi-agent.service.in` is a review copy kept consistent with the embedded unit.
Under systemd, the installer first runs `systemd-analyze verify` (if available) on a temporary copy that points at the new version directory, and installs only after it passes.
Every install rewrites `hub.env` and the service files from the current parameters.

The Hub unit listens on `127.0.0.1:<--port>` (28080 by default) and requires:

- `EnvironmentFile=-/etc/romi/hub.env` (provides `ROMI_SITE`);
- `--bootstrap-password-file /var/lib/romi/bootstrap-password`;
- `--distribution-dir /var/lib/romi/distribution/<version>`;
- `ReadWritePaths=/var/lib/romi`;
- `LimitNOFILE=65536`: every online Agent holds one socket on the Hub,
  and the default of 1024 file descriptors runs out at about 900 Agents; an Agent holds only one connection and at most 64 probe connections, so it keeps the system default;
- `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, `NoNewPrivileges=yes`;
- empty `CapabilityBoundingSet=` / `AmbientCapabilities=`;
- `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK`: `AF_NETLINK` is the address family needed by
  `getifaddrs`, address discovery and some name resolution paths; it is not a relaxation to arbitrary network access.

The Agent unit uses `EnvironmentFile=/etc/romi/agent.env`, and `ExecStart` does **not** contain the server address
or the token; systemd reads the 0600 env file as root and injects `ROMI_SERVER`, `ROMI_TOKEN`,
`ROMI_INTERVAL` and the optional `ROMI_IFACE` into the non-root Agent process. The Agent unit deliberately keeps `/proc` fully visible,
does not set `ProtectProc=` / `ProcSubset=`, and uses `ProtectHome=read-only` rather than `yes`,
so that a separately mounted `/home` filesystem is not hidden, which would make the disk total wrong.

## First admin credential {#first-admin-credential}

When a natively installed Hub starts with a fresh database and `--bootstrap-password-file` configured, it:

- generates a high-entropy admin password;
- writes it atomically to the configured path with `O_EXCL` and 0600 permissions;
- never writes the password to stdout or the journal;
- logs only where the credential was written;
- never overwrites an existing credential file;
- deletes the file immediately after the admin successfully changes the password or username in the panel (the Hub process deletes it, not the installer, and no reinstall is needed). If only the username is changed, the password is still this bootstrap password, so note it down before the file is deleted.

The account for the first sign-in is `admin`; read the password with `sudo cat /var/lib/romi/bootstrap-password` (the file belongs to `romi` and has mode 0600).
When the database is fresh but the old credential file is still there, the Hub refuses to start; delete the leftover file before rebuilding the database.

Without this option (for development), the Hub prints a one-time password in the terminal; the native installer always configures this option.

## Health check

The Hub provides a lightweight unauthenticated endpoint:

```text
GET /healthz
```

- Healthy: `200 {"status":"ok"}`
- Storage closed or unavailable: `503 {"status":"unavailable"}`

It only runs one `SELECT 1` and confirms that the writer queue is still accepting work; it does not scan telemetry, read settings, or return
build or credential information. The installer does not treat the exit code of `systemctl start` as success; it polls this endpoint instead.

## Reverse proxy (Nginx) {#reverse-proxy}

The Hub listens only on the loopback address, so external access must go through a TLS reverse proxy. The Hub port must not be reachable from the internet directly; otherwise
clients can bypass the proxy and forge `X-Forwarded-Proto` and `Host`.

The core Nginx configuration:

```nginx
server {
    listen 443 ssl http2;
    server_name hub.example.com;

    ssl_certificate     /etc/letsencrypt/live/hub.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/hub.example.com/privkey.pem;

    # The browser uploads 4 MiB per chunk; the Hub's per-request limit is 8 MiB, so this leaves headroom.
    client_max_body_size 16m;

    location / {
        proxy_pass http://127.0.0.1:28080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
```

Requirements:

- `Host` must be kept (`proxy_set_header Host $host`); otherwise the Hub sees the proxy upstream address, and adding nodes, bulk registration and Agent registration are all refused (403);
- When `X-Forwarded-Proto` is passed, its first item must be `https`; when it is absent, the scheme of `--site` is used;
- `X-Forwarded-For` must be passed, and the proxy must append the client address it observed to the end or overwrite the whole header (in Nginx use `$proxy_add_x_forwarded_for` or `$remote_addr`; Caddy `reverse_proxy` does this by default): the Hub trusts it only when the peer is a loopback address, takes the last item of the last field line, and uses it for the per-source anonymous live-connection quota (IPv6 by /64) and for sign-in and registration rate limiting; forwarding a client-supplied header unchanged would let callers choose their own rate-limit identity; when it is missing, all visitors share the quota of 127.0.0.1;
- Every online Agent uses two connections in Nginx (client and upstream); the product of `worker_processes` and `worker_connections` must exceed twice the number of nodes plus browser connections,
  and with many nodes also raise `worker_rlimit_nofile` (the Debian default `worker_connections 768` is the limit per worker);
- WebSocket upgrades must be supported, with a sufficiently long idle timeout (`proxy_read_timeout 300s` is a conservative starting point);
- Uploading a backup requires allowing a single request body of at least 8 MiB;
- It covers `/api/`, `/install.sh`, `/agent/`, WebSocket and the regular pages, so no extra location allowlist is needed;
- Agents trust only the public Web PKI root certificates built into the binary (see [Security baseline](security-baseline.md)), so the Hub domain must use a certificate issued by a public CA.

When using Cloudflare or another CDN, keep TLS verification and `Host` semantics unchanged and restore the client address with the Nginx realip module (`set_real_ip_from`, `real_ip_header`); otherwise the last item of `X-Forwarded-For` is the CDN edge address. When the CDN connects to the origin over HTTP, `$scheme` is `http` and adding and installing nodes is refused. A CDN is not required.

## Agent install and update

Permanent-token mode (the default panel command; `--interval` takes the report interval saved in the panel):

```sh
tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT \
  && curl -fsSL 'https://hub.example.com/install.sh' -o "$tmp" \
  && sudo sh "$tmp" --server 'https://hub.example.com' --interval 5
```

The installer reads the token interactively and does not put it on the command line or in the shell history. To override the default traffic interface detection, append
`--iface 'eth1'` (count only the given interface) or `--iface '-eth0'` (exclude an interface from the default set). The policy is saved as
`ROMI_IFACE`; a later ordinary upgrade that omits `--iface` keeps it automatically, and only an explicit `--iface ''` restores the default detection.

The installer picks the Agent build by the host libc: with glibc 2.36 or later (the baseline of the GNU build, see [Release](../release.md)) it installs the GNU build;
with an older glibc, no detectable glibc, or an Alpine host, it installs the statically linked musl build and prints one line of explanation. The version is taken from `getconf GNU_LIBC_VERSION`,
or from `ldd --version` when that is unavailable. When `--libc gnu` or `--libc musl` is given explicitly, no detection is done.

After the installation completes:

- `/etc/romi/agent.env` is `0600`;
- `/opt/romi/agent/releases/<version>/romi-agent` is a versioned binary controlled by root;
- `/opt/romi/agent/current` is switched atomically to the new version, independently of the Hub's `current`;
- the service injects the token through `EnvironmentFile`;
- old version directories are kept.

After the service starts, the installer checks the Agent log to see whether it reached the Hub: it prints `is active and connected to <Hub>` when it did, and a warning with the reason the Agent logged (a refused token or an unreachable address, for example) when it did not within 15 seconds. The Agent keeps retrying and the installer still exits with 0.

Bulk registration window mode:

```sh
tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT \
  && curl -fsSL 'https://hub.example.com/install.sh' -o "$tmp" \
  && sudo sh "$tmp" --server 'https://hub.example.com' \
       --register-key '<short-lived-key>'
```

A registration key can be used by up to 100 nodes within the one-hour window, and each registration exchanges it for that node's own long-lived token. The short-lived key appears in automation commands and shell history; the long-lived token is written only to the
protected env file and is not printed. The installer sends the local hostname with the registration request, but the Hub does not use it for naming: new nodes are public by default,
and their name is a random `node-` followed by 6 lowercase letters or digits; the hostname is reported after the Agent connects and is shown only in the admin view.

The key is exchanged only after every installation step on the host has succeeded, so a failure on the way leaves no node without a token on the Hub. When `agent.env` already holds a token for the same Hub, running with `--register-key` again keeps the existing node: the key is not used and no node is added. To register the host as a new node, delete `/etc/romi/agent.env` first.

Updating is an explicit operational action: run the installer again and provide the node's permanent token again (interactively or with `--token-stdin`); the installer does not reuse the old token
in `agent.env`. If the token is lost, rotate it in the panel; the old connection is dropped. Without `--interval`, the report interval returns to the default of 5 seconds (for the range, see [Configuration reference · Report interval](configuration.md#report-interval)), while `--iface` is kept.
romi does not implement self-update, Hub-triggered remote update or remote command execution.

## Upgrade and backup {#upgrade-and-backup}

Before upgrading, make an application backup on the **Data** page of the panel, then run the installer from the **extracted directory of the new release**, repeating the `--port` used for the first install:

```sh
sudo sh deploy/hub/install.sh --site https://hub.example.com
```

The installer verifies the new release, installs the new version directory and distribution directory, rewrites `hub.env` and the service file (`--distribution-dir` points at the new version), stops the Hub, atomically switches `current`,
then starts it and polls `/healthz`. It does not roll back automatically if the start fails.

Pointing `current` back at the old version does not roll back: the old Hub refuses to start because the distribution directory version does not match its own, and the old Hub also refuses to open a database whose schema has already been migrated (see [Storage](storage.md)).
To go back to an old version, reinstall with the old release's installer and restore the application backup taken before the upgrade.

When upgrading from v0.2.0 to v0.3.0, the engine changes from DuckDB 1.5.5 to 2.0.1 and the schema migrates from 3 to 4. The new Hub opens and continues to use the existing database directly,
and neither the upgraded database nor a backup exported by v0.3.0 can be handed back to v0.2.0: schema 4 is rejected, and after restoring a backup or running maintenance compaction the file is still in DuckDB 2.0 format (see [Storage](storage.md#engine-upgrade-and-file-format)).
So before upgrading you **must** download a backup on the **Data** page of the panel and keep it off the Hub host; to go back, reinstall with the v0.2.0 installer and restore this pre-upgrade backup in v0.2.0.
Data written after the upgrade cannot be brought back to v0.2.0.

A Hub that was running on Alpine (musl build) or OpenRC cannot be upgraded in place: install the new version on a systemd host with glibc 2.36+, then restore the old Hub's application backup.

Backups must use romi's consistent backup interface (the **Data** page of the panel, or the API);
do not copy the running DuckDB files, the WAL or the spill directory directly; versioning of the release directories has nothing to do with database safety.

## Distribution state and config {#distribution-state-and-config}

The following are enabled only when the Hub was started with a valid `--distribution-dir`:

- `GET /install.sh`
- `GET /api/agent/distribution`
- `GET /agent/vX.Y.Z/<target>`

When it is not configured, these routes return 503; an unversioned `/agent/<target>` returns 404 when distribution is configured. At startup, the Hub validates the version, target, architecture, file name, size,
SHA-256 and the ELF architecture matching the target CPU (x86-64/aarch64) of the local distribution; if any item does not match, the Hub refuses to start rather than serve unverified files.
The Hub never contacts GitHub to obtain an Agent.

## Alpine / OpenRC {#alpine-openrc}

The Hub does not run on Alpine. After installing curl, ca-certificates and OpenRC on an Alpine host, use the Agent install steps generated in the panel;
the install script detects Alpine and the CPU automatically and installs the static musl build, and you can also add `--init openrc` explicitly.
The OpenRC service is managed by supervise-daemon and runs as the romi-agent account; the token is read literally from the
configuration file with mode 0600, is not executed as a shell script, and is not put on the process command line.
The log is `/var/log/romi-agent.log` with mode 0600; configure system log rotation for operations.
The service is added to the default runlevel, and `rc-service romi-agent restart/stop` manages its lifecycle.

## Agent Docker (Linux host) {#agent-docker}

The image is published on GHCR; one tag contains both x86_64 and ARM64, and you can verify its provenance before pulling:

```sh
gh attestation verify oci://ghcr.io/dejavumoe/romi-agent:X.Y.Z --repo DejavuMoe/romi
docker pull ghcr.io/dejavumoe/romi-agent:X.Y.Z
```

If GHCR is unreachable, download `romi-agent-vX.Y.Z-docker-<arch>.tar.gz` (`<arch>` is `x86_64` or `aarch64`) from the release assets and verify it,
import it with `docker load --input <archive>`, then run `docker tag romi-agent:X.Y.Z ghcr.io/dejavumoe/romi-agent:X.Y.Z`.

`compose.yml` comes from `deploy/agent/compose.yml` in the source at the matching release tag. Put it in a dedicated directory and create `agent.env` (mode 0600) in the same directory:

```dotenv
ROMI_SERVER=https://hub.example.com
ROMI_TOKEN=<node-token>
ROMI_INTERVAL=5
```

Run `docker compose up -d`. `image:` is pinned to a version tag and does not follow `latest`;
to upgrade, change it to the new version, pull, and recreate the container.

Host network/PID/UTS and `/:/host:ro` are used to read the real metrics of the host. The container runs as UID 65534 with a read-only root filesystem,
all capabilities removed, no-new-privileges on, a default memory limit of 64 MiB and a PID limit of 32;
it needs neither privileged mode nor the Docker socket. Once these host views are removed, the collected data no longer represents the complete host metrics.
On Docker Desktop, the host view is its Linux VM, which does not represent the physical Windows/macOS host.
Mounts added to or removed from the host after the container starts do not appear in the container's `/host`, so the disk total is then inaccurate; run `docker compose restart` after a mount change.

## Uninstall

romi provides no uninstall script. The following commands run as root and remove what the installers created, item by item; when a machine has both the Hub and the Agent,
the shared `/opt/romi` and `/etc/romi` are removed only when the last component is uninstalled.

### Uninstall the Agent

First delete the node in the panel: the Hub drops its connection and deletes the node record (the token becomes invalid) together with the node's metrics, traffic and probe history.
The Agent stores no data on the node and has no data directory.

systemd:

```sh
systemctl disable --now romi-agent.service
rm -f /etc/systemd/system/romi-agent.service
systemctl daemon-reload
```

OpenRC:

```sh
rc-service romi-agent stop
rc-update del romi-agent default
rm -f /etc/init.d/romi-agent /var/log/romi-agent.log
```

Then remove the files and the account:

```sh
rm -rf /opt/romi/agent            # all version directories and current
rm -f /etc/romi/agent.env         # address, token and interval
userdel romi-agent                # Alpine: deluser romi-agent
getent group romi-agent >/dev/null && groupdel romi-agent   # Alpine: delgroup romi-agent
```

The account's home directory `/var/lib/romi-agent` is only a registered value; the installer does not create it. For a Docker deployment, just run `docker compose down` in the compose directory,
then delete that directory (including `agent.env`) and the image.

### Uninstall the Hub

`/var/lib/romi` holds the database (`romi.duckdb` and its `.wal` and `.lock`), the optional Country database, the DuckDB temporary directory `tmp/`,
the Agent distribution cache `distribution/`, and the `bootstrap-password` if it has not been deleted yet. To keep the history, first download an application backup on the **Data** page of the panel;
keeping the database itself is only possible by copying the whole directory after the Hub has been stopped.

```sh
systemctl disable --now romi-hub.service
rm -f /etc/systemd/system/romi-hub.service
systemctl daemon-reload
rm -rf /opt/romi/hub              # all version directories (including the bundled romi-agent) and current
rm -f /etc/romi/hub.env
rm -rf /var/lib/romi              # data: skip this line and the two below to keep it
userdel romi
getent group romi >/dev/null && groupdel romi
```

When you keep `/var/lib/romi`, also keep the `romi` account and group: the database and other files belong to that account, and a reinstall only changes the directory itself and the newly created `tmp` back to `romi`;
it does not change the ownership of existing files, so with a newly created account of the same name the Hub may be unable to open the database.
Also delete the site configuration in the reverse proxy that points at the Hub.

### Shared directories

After both components are uninstalled, remove the shared directories:

```sh
rmdir /opt/romi
rm -rf /etc/romi
```

If you uninstall only the Hub and keep the Agent, `/etc/romi` is still `root:romi`, 0750 as set by the Hub installer, and you can run `chown root:root /etc/romi`;
the Agent reads `agent.env` as root and does not depend on that group.

## Common adjustments {#common-adjustments}

### Change the Hub port

The Hub listens on `127.0.0.1:28080` by default. To use another port, run the installer again and point the reverse proxy upstream at the same port:

```sh
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com --port 28090
```

Pass the same `--port` on every later upgrade; otherwise it reverts to 28080.

### Adjust the log level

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

### Install the Agent unattended

The command shown in the panel asks for the token in the terminal. For scripted deployments there are two approaches:

- **Bulk registration**: open the one-hour registration window on the **Nodes** page; every host runs the same command with `--register-key` and gets its own token.
- **Token from standard input**: the token stays out of the command line and the shell history.

  ```sh
  printf '%s\n' "$ROMI_TOKEN" | sudo sh "$tmp" --server 'https://hub.example.com' --token-stdin
  ```

### Install the Hub and an Agent on the same host

The Hub and the Agent have separate version directories and services, so they can be installed on the same host and upgraded independently. After the Hub is installed, add a node in the panel and run the install command as for any ordinary node.

### Use Docker when GHCR is unreachable

Download `romi-agent-vX.Y.Z-docker-<arch>.tar.gz` from the release assets, verify it, and import the image:

```sh
docker load --input romi-agent-vX.Y.Z-docker-x86_64.tar.gz
docker tag romi-agent:X.Y.Z ghcr.io/dejavumoe/romi-agent:X.Y.Z
```

Then use `compose.yml` as usual, see [Agent Docker](#agent-docker).

### Connect many nodes

- **Reverse proxy connections**: each online Agent uses two Nginx connections; for how to adjust this, see [Reverse proxy](#reverse-proxy).
- **Hub file descriptors**: the service file already sets `LimitNOFILE=65536`; no adjustment is needed.
- **Memory**: start with 1 GiB and adjust to the history size and measurements. Memory use rises temporarily during database maintenance and when deleting nodes, see [Storage · Maintenance](storage.md#maintenance).

The native installer has no `--db-memory` or `--db-threads`, and a hand-edited service file or `hub.env` is overwritten on the next install; for the engine defaults, see [Storage · Files and startup](storage.md#files-and-startup).
For connection and concurrency limits, see [Architecture](../architecture.md); for how capacity is measured, see [Capacity benchmarks](../bench.md).

## Troubleshooting {#troubleshooting}

First tell apart the three connections, Hub service, reverse proxy and Agent, then read the corresponding logs.

| Symptom | What to check |
| --- | --- |
| The domain returns 502 | On the Hub host, request `curl -fsS http://127.0.0.1:28080/healthz`; with a custom port, change the command and the proxy configuration to match |
| The panel opens but nodes cannot be added | Check that the browser address is the HTTPS domain, and that the proxy keeps `Host` and passes `X-Forwarded-Proto` |
| The install command does not work or returns 503 | Check `--distribution-dir` in the Hub start arguments; the distribution files must match the Hub version |
| The Agent never connects | Check the network from the node to the Hub, DNS resolution, the public CA certificate, the token and the WebSocket proxy configuration |
| WebSocket disconnects often | Check the proxy's upgrade headers and read timeout, and confirm that the Hub or Agent service is not restarting repeatedly |
| A restore is rejected | Check the backup format, version, size and disk space according to the error; for limits see [Storage](storage.md#backup-format-and-limits) |

On systemd deployments you can view recent service logs:

```sh
sudo journalctl -u romi-hub -n 100 --no-pager
sudo journalctl -u romi-agent -n 100 --no-pager
```

For an Agent on OpenRC, check the service with `rc-service romi-agent status`; for the log location see [Alpine / OpenRC](#alpine-openrc). Before reporting a problem, remove tokens, registration keys and other credentials from the logs.
