# Daily use

After the [Quick start](quick-start.md), manage nodes through `/admin/`. The public status page is at `/` and is off by default.

## View nodes and traffic {#nodes-and-traffic}

The **Nodes** page of the admin panel lists the nodes you have created. You can search by name, region, system, IP or connection ID, and filter by online, reconnecting, offline or pending. A new node shows system information and resource usage after the Agent's first report.

- **Edit**: change the name, visibility, display priority, available bandwidth and traffic quota. The higher the priority, the earlier the node is listed.
- **Billing and traffic**: record the price, currency, billing cycle and expiry date. Billing is for record keeping and is not connected to any payment platform.
- **Install**: get the install command for the node. The permanent token is shown only when the node is created or reissued; if it is lost, reissue it and reinstall the Agent.
- **Bulk registration**: generate one temporary install command for several hosts. Registered nodes are public by default and get a random name (such as `node-k3x9qa`) rather than the hostname; you can rename them later in **Edit**. After the window closes, registered nodes keep using their own permanent tokens.

Cumulative traffic, traffic in the current period and the instantaneous rate mean different things. Usage in the current period is calculated from upload, download, the sum of both, or the larger of the two, as set on the node; the reset day and the expiry date are also independent of each other. For the calculation, see [Nodes, traffic and alerts](../domain.md).

### Online status

| Status | Meaning |
| --- | --- |
| Online | The Agent is connected to the Hub |
| Reconnecting | The connection dropped but is still within the online grace period |
| Offline | Disconnected for longer than the online grace period |
| Pending | The node has not reported any data yet |

The online grace period and the wait before an offline alert are two separate settings. A node showing offline in the page does not mean an alert has been delivered.

The badge at the top of the page says how fresh the data is: "Live" means a push arrives every 2 seconds; "Refreshing every 5 s" means the live connection is unavailable and the page is polling instead; "Data late" means pushes are arriving late; "Disconnected" means no update is arriving and the page is reconnecting.

### View history

Click a node name to open its details, switch to the resources, monitors or traffic tab, and choose a time range. A gap in the history means there are no samples; do not read it as zero usage or zero latency. For retention and query ranges, see [Storage](storage.md#two-tier-history).

## Configure monitoring and notifications {#monitoring-and-notifications}

1. In **Monitors**, create a TCP task: enter a name, `host:port` and an interval, and choose the nodes that run the probe. For IPv6 targets, use `[address]:port`.
2. View latency and packet loss on the monitors tab of the node details. Probes are sent from the selected Agents, not from the browser or the Hub; the target must be reachable from those hosts.
3. In **Alerts**, configure Telegram or a Webhook, save, and send a test message. If there are unsaved changes, save before testing.
4. Choose the nodes that need offline alerts, and configure the wait time, traffic thresholds and expiry reminders.

TCP probes do not check HTTP status codes or page content. The current alerts cover node offline and recovery, traffic, expiry and admin sign-in; there is no TCP latency threshold alert.

Saved channel credentials are not echoed back; leaving the field empty keeps them, and the clear action removes them. Saving an empty template restores the default template. For when each kind of alert fires, see [Alert rules](../domain.md#告警).

## Open the status page {#status-page}

1. In **Nodes**, check the "Public status page" option of each node. New nodes are public by default.
2. In **Settings**, turn on the public page and choose the default card or list view.
3. Check what is shown using a browser that is not signed in. A signed-in admin sees private nodes, so it is not suitable for verifying the anonymous view.

Visitors can view the status and history of public nodes, and can temporarily switch between card and list view, between Chinese and English, and between light and dark themes. A visitor's view switch does not overwrite the defaults saved by the admin.

Anonymous responses do not include IPs, hostnames, notes, node tokens or probe targets. Node names, regions, billing information and resource data may still be public; before publishing, check that they are suitable to show.

The globe marks nodes by country or region, and the flow lines represent upload and download rates. The markers and flow lines are illustrative; they do not show the exact location of a server or its real network peers.

## Backup and maintenance

Download a backup on the **Data** page and keep one before every upgrade. A backup contains the admin configuration and credential digests, so store it in a restricted directory; do not copy the running DuckDB files as a backup.

A restore replaces the current data, and the account and password are replaced with those in the backup, so you must first enter the current password. After a restore, old sign-in sessions are invalidated, the current operator gets a new session, and Agents reconnect. Check the file and version before running it; for the limits, see [Backup format and limits](storage.md#backup-format-and-limits).

History is cleaned up automatically according to the retention period. Manual maintenance and periodic maintenance tidy up database space and do not reset cumulative traffic; periodic maintenance is off by default.

## Account and sessions

On the **Security** page, change the account name or password; the current password is required. After the change, this device stays signed in and other devices must sign in again. You can revoke other devices individually in the session list.

For connection or installation problems, first read [Deployment and upgrade](deployment.md#troubleshooting). When reporting a problem, include the version, deployment method, steps to reproduce and the error message with credentials removed; report security vulnerabilities privately under the [security policy](https://github.com/DejavuMoe/romi/blob/master/SECURITY.md).
