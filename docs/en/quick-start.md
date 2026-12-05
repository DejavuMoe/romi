# Quick start

This page installs the Hub from a release package and then connects the first Linux host. For upgrading an existing instance and other installation methods, see [Deployment and upgrade](deployment.md).

## Prerequisites

- An x86_64 or ARM64 Linux host for the Hub, using systemd, with glibc 2.36 or later (for example Debian 12+ or Ubuntu 24.04+). Start with at least 1 GiB of RAM.
  The Hub cannot run on Alpine or other musl or OpenRC systems; a monitored Alpine host only runs the Agent.
- A domain that resolves to that host, and a certificate from a public CA (for example Let's Encrypt). Agents trust public CAs only, and the panel only allows adding nodes under an HTTPS domain.
- A reverse proxy; the examples below use Nginx. The Hub listens on loopback only; do not expose its port directly to the internet.
- `curl` and `sha256sum`; to verify provenance you also need the [GitHub CLI](https://cli.github.com/).

## 1. Download and verify

Pick a version and CPU on [Releases](https://github.com/DejavuMoe/romi/releases). The Hub ships only as a GNU archive. The example uses x86_64; replace `vX.Y.Z` with the actual version:

```sh
gh release download vX.Y.Z --repo DejavuMoe/romi \
  --pattern 'romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz' \
  --pattern 'SHA256SUMS-x86_64-unknown-linux-gnu'
gh attestation verify romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz --repo DejavuMoe/romi
sha256sum --check --ignore-missing SHA256SUMS-x86_64-unknown-linux-gnu
```

On ARM64, use `aarch64-unknown-linux-gnu`.

## 2. Install the Hub

```sh
mkdir romi-hub
tar -xzf romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz -C romi-hub
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
```

`--site` is the address users open to reach the panel: `https://` plus a domain. It cannot be an IP or localhost, and it cannot contain a path. The installer creates the `romi` service account, installs the systemd service, and finishes only after `/healthz` reports healthy.

## 3. Configure the HTTPS reverse proxy

Proxy port 443 of the domain to `127.0.0.1:28080`, keep `Host`, pass `X-Forwarded-Proto` and `X-Forwarded-For`, and allow WebSocket upgrades and request bodies of at least 8 MiB.
For the complete Nginx configuration and requirements, see [Deployment · Reverse proxy](deployment.md#reverse-proxy).

## 4. Sign in

Open `https://hub.example.com/admin/`. The username is `admin`; read the first password on the Hub host:

```sh
sudo cat /var/lib/romi/bootstrap-password
```

After signing in, change the password on the **Security** page; the Hub then deletes this file.

## 5. Connect the first host

On the **Nodes** page, choose **Add node**. After the node is created, an install dialog shows the install command and the node token, which is displayed only once.
Run the command on the host you want to monitor and enter the token when prompted; a few seconds later the node shows as online.

To connect several hosts at once, use **Bulk registration** to open a one-hour registration window; every host runs the same command and gets its own token.

## Next steps

Set up monitoring, alerts and visibility as described in the [Guide](guide.md):

- The public status page is off by default. Turn it on in **Settings** and choose the default card or list view.
- In **Alerts**, configure Telegram or a Webhook and turn on offline alerts per node.
- Download a backup in **Data**; take one before every upgrade as well, see [Deployment · Upgrade and backup](deployment.md#upgrade-and-backup).
- To change the port, select the traffic interfaces, adjust the report interval or add a CDN, see [Common adjustments](deployment.md#common-adjustments); all options are in the [Configuration reference](configuration.md).
- If something goes wrong, start with [Deployment](deployment.md), then report it in [Issues](https://github.com/DejavuMoe/romi/issues); for security problems see the [security policy](https://github.com/DejavuMoe/romi/blob/master/SECURITY.md).
