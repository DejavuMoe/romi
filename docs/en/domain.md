# Nodes, traffic and alerts

This page explains how romi determines online status, calculates traffic and billing cycles, handles renewals and sends alerts. For the steps, see [Daily use](guide.md); for the value ranges, see the [Configuration reference](configuration.md).

## Nodes

### Online status

Status is determined by the Hub's sessions and the last report time.

| Status | Condition |
| --- | --- |
| Online | There is an active Agent session |
| Reconnecting | Disconnected for no longer than the online grace period `online_grace_minutes` (default 5, configurable from 1 to 60 minutes) |
| Offline | Disconnected for longer than the online grace period |
| Pending | Has never reported |

Reconnecting nodes are not counted in the live online count.

### Identity and visibility

- The IDs of nodes and probe tasks only move forward and are not issued again after deletion, see [Storage](storage.md#identity-and-relational-integrity).
- The numeric id is public and is used in `/node/{id}`; the admin panel shows it as `node-{id}`. Neither is a credential.
- New nodes are public by default; the site public page is off by default. When the public page is off, anonymous access goes to the sign-in path, and the permission is decided on the Hub rather than relying on hidden buttons.
- IP, hostname and notes are returned only in the admin state.

### Tokens

- A permanent token is given in plaintext only when it is created or rotated, and the database stores a digest.
- Rotating or deleting retires the old connection, and the old connection cannot keep writing after the operation completes.

### Bulk registration

- The registration window exchanges a short-lived key for a permanent token; the window is 1 hour and allows at most 100 nodes, and the key and the node count are checked in the same transaction as the insert, so a key that passed the check can no longer create a node once the window is closed or replaced.
- Reopening the window replaces the key with a new one, and exchanges are refused after it closes.
- Registered nodes are public by default, and the name is a random `node-` followed by 6 lowercase letters or digits (avoiding existing node names), not the hostname. The hostname is reported by the Agent after it connects and is shown only in the admin state.
- The admin window list shows the nodes added since it was opened. The Hub returns the largest ID that existed when the window started and returns the database creation time only in the admin node snapshot; the two are used to exclude nodes that already existed in the same second the window was opened.

For the rules on sign-in, credential changes and session invalidation, see [Security boundaries](security-baseline.md).

### Ordering, bandwidth and quota

| Item | Rule |
| --- | --- |
| Display priority | An integer from 0 to 999999, higher first; equal values keep the sort/id order, and sorting is done in the browser |
| Bulk order endpoint | Writes the order of all nodes and rewrites the priority to node count minus position, overriding manually set values |
| Available bandwidth | Mbps entered by hand, range 0–1000000, 0 means not set; 1000 Mbps = 1 Gbps when displayed |
| Traffic quota | GB/TB input is converted by 1024, and the selected unit is saved |
| Byte labels | Collected byte amounts use GiB/TiB; the GB in traffic alert messages is likewise base 1024 |

### Continuous online time

Continuous online time uses the Hub's receive time and persists the last report time and the period start each time. Only when an interruption strictly exceeds `online_grace_minutes` is the start rebuilt at the next valid report. System uptime is independent and resets when the host boots; the displayed duration is never negative.

## Traffic

### Cumulative traffic

The Agent reports the kernel's absolute counters, the counter epoch and the combined rate of the selected interfaces, and the Hub calculates the increment and stores cumulative traffic.

- After a disconnection, the loss can be made up from the next absolute counter.
- When the epoch changes or a counter goes backward, the baseline is rebuilt: the increment of that report is recorded as 0, and new and old counters are not subtracted directly.
- A newly appearing interface does not produce a false traffic spike of one sampling period.
- Cumulative traffic is stored independently and does not decrease with history cleanup.

### Usage mode

`sum`, `up`, `down` and `max` determine how billing cycle usage is displayed and how traffic alerts are evaluated; cumulative upload and download are still stored separately. The server does not validate the mode, and an unknown value is calculated as `sum`.

### Billing cycle

- The billing cycle is split by the reset day (1–31, falling to the end of the month in shorter months) in the Hub's local time zone.
- The current-cycle counter is cleared at the first report after entering a new billing cycle, and reads as 0 before it is cleared.
- The daily counter follows the local date. A manual correction is recorded against the current billing cycle.
- When the Hub clock or timezone is set back, the cycle and daily counters are kept and keep counting; only a later cycle or date restarts them.

When the reset day is changed, the current-cycle counter is moved to the new billing cycle in the same transaction:

- Start moved earlier: the traffic in history between the old and new starts is added.
- Start moved later: that traffic is subtracted, not going below 0.
- The rest of the current cycle (including manual corrections) is kept as it is.

This traffic is estimated from history: a minute row is its average rate over about 60 seconds multiplied by 60, and an hour row is the sum of its minutes. Traffic for which the Hub kept no history row (the part made up by the next absolute counter after a disconnection, and the time before the node was created) is not counted; when the Hub's midnight is not on the hour, the boundary hour goes entirely to one side.

### Sampling and history

- For the report interval range see [Feature scope](requirements.md) R-01, and for the page push cadence see [Runtime architecture](architecture.md).
- Minute history stores interval summaries, which is not the same as taking an instantaneous value for each minute.
- Expired minutes are summarized into hours; summarizing and deleting are in the same transaction, and repeated maintenance does not count twice.
- CPU, memory, disk and so on are weighted by sample count.
- Probes recover the median and loss from the distribution counts of integer latencies, and do not average medians.
- When hourly data takes part, the query bucket width must be aligned to whole hours.

## Memory and Swap

| Curve | Value |
| --- | --- |
| RAM | `MemTotal − MemAvailable` (consistent with free(1)); when MemAvailable is missing, estimated as `MemFree + Buffers + Cached` |
| ZRAM | sysfs `mm_stat.mem_used_total`, including allocator overhead |
| Regular Swap | All entries in `/proc/swaps` except ZRAM; usage of Swapfile and partitions is also given |

- ZRAM is identified first by the `zramN` device name and `/sys/block`, then by device number.
- Other types (such as LXCFS `virtual`) count only toward regular Swap.
- The three curves cannot be stacked and added.
- Not enabled means zero capacity/zero devices, enabled but unused is a real zero, and a read failure or a field missing from an old Agent is null; the latter two must not be confused.

Reference: [Linux ZRAM](https://www.kernel.org/doc/html/latest/admin-guide/blockdev/zram.html).

## Disk

- The total covers mounts on local storage only: block devices, ZFS and btrfs. Network filesystems, FUSE and pseudo filesystems are left out, and a device is counted once.
- A ZFS pool is the sum of what its mounted datasets hold plus the free space of the pool, with the free space counted once.
- Used is the total minus free, as `df` reports it.
- A mount point the Agent cannot read is left out of the total, and the Agent log says so once per mount point.

## Billing and renewal

| Item | Rule |
| --- | --- |
| Billing cycle | monthly, quarterly, semiannual, yearly, biennial, triennial or once |
| Expiry date | Format `YYYY-MM-DD` |
| Price | Not less than 0 |
| Currency | Free text, default USD; the panel offers USD/CNY/EUR/GBP/JPY and their symbols, and does no exchange rate conversion |

An online node that has expired has its expiry date rolled forward by whole cycles every hour; `once` does not roll.

- Rolling is computed in one step from the renewal anchor (the expiry date the administrator last entered) to the first whole-cycle date not earlier than today, and does not accumulate on the previous result.
- So a monthly 01-31 goes 02-28, 03-31, 04-30; recovery after being offline for several months also lands in one step.
- Changing the billing cycle does not reset the anchor.

## TCP probes

- A probe uses host:port, node assignments and an interval.
- Task edits are pushed to online Agents, and unchanged tasks keep their timers.
- Results are bound to the probe task. Offline does not mean latency 0, and a failed sample must not be treated as normal low latency.
- The Agent's handshake timeout is 900 ms; the Hub records a negative latency, or one above 1000 ms, as a timeout.
- A hostname target is resolved once per round. A round whose resolution takes more than 900 ms produces no sample and is not counted as loss; a task never has two resolutions running at once.

## Alerts {#alerts}

| Alert | Rule |
| --- | --- |
| Offline | Alert once `notify_grace` (default 3, 1–30 minutes) has elapsed since a scan first found the node absent; when a node that was offline for a long time recovers and disconnects again within 1 hour, the alert is sent only after 30 minutes |
| Recovery | Alert when a node that was alerted as offline reports again |
| Traffic | By usage mode, alert once at the threshold (default 80%, 0–100) and once at 100%, once per level per billing cycle |
| Expiry | Days in advance default to 7 (0 turns it off, at most 365); a summary is sent once a day from 09:00 (Hub local time), and only when a channel is configured |
| Admin sign-in | On by default |

Sending rules:

- A notified state cannot be bypassed by repeated scans.
- Each channel is tried at most 3 times, 10 seconds apart; a non-retryable error is given up immediately, and redirects are not followed.
- The event queue is 64, and events are dropped when it is full.
- Notification channel failures must be observable, and a successful local enqueue must not be read as delivered externally.

For channels and template variables, see the [Configuration reference](configuration.md#notification-channels-and-templates).

## Maintenance and public page settings

- The automatic maintenance period accepts only off/7/30/90/180 days, default off; it starts counting when the period changes, and saving the same period does not restart it; it checks every hour whether it is due, records the run before starting it, and after a failure waits for the next period.
- History retention cleanup runs independently and does not reset cumulative traffic.
- The default view of the public page is persisted as `public_default_view`, which accepts only `cards` or `list` and defaults to `cards`. `/api/me` gives visitors this non-sensitive display setting; a switch a visitor makes on the current page is not written back to the setting.

## Data and installation

The schema, the DuckDB engine and the backup format are managed separately; for current values, backup contents and the restore order see [Storage](storage.md). Reinstalling the same version keeps the database and credentials; the installation directory must not be used as a runtime write directory.

## Browser states

- Loading, empty list, request failure, connection loss, permission invalidation and distribution not configured are each expressed separately.
- Node edits submit only the fields that were changed; the settings page submits fields by section.
- An empty credential usually means keeping the original value, and clearing a credential must be an explicit action.
- HTTP 204 has no JSON; errors keep the status code so that 401 can be handled.
- Cancelling an upload must cancel the request, not merely close the dialog.
- Going back from the details to the list keeps reasonable context; deep links, refresh and browser back all work.
