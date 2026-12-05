# Current UI capabilities and status

This page records only what the existing source can do. The UI specification and the production mapping are in [UI implementation](implementation.md), and the scope of checks is in the [Readiness status](../../readiness.md).

## Users and pages

Anonymous visitors view the nodes that have been made public; administrators manage nodes, probes, notifications, credentials and data.

| Surface ID | Production entry | Actions | Evidence |
| --- | --- | --- | --- |
| public | `/` | Overview with filtering by status, search by name/region/system, card/list toggle, the site default view, the node search palette (`/`, ⌘K or Ctrl+K), Chinese/English and light/dark switching, the globe and day/night map, going to details or login; shows a sign-in prompt when the status page is not public | `web/src/App.tsx`, `Fleet.tsx`, `Globe.tsx`, `DayMap.tsx`, `Palette.tsx`, `Shell.tsx` |
| node-detail | `/node/{id}`, `/admin/node/{id}` | Three tabs, each with its own time window: Resources (CPU, RAM/ZRAM/Swap, disk, processes, TCP/UDP), Monitors (per-task latency, range and loss, with optional peak clipping) and Traffic (upload/download); charts/tables, synchronized crosshair and drag-to-zoom; live readings (CPU, memory, disk and Swap as shares; download, upload, connections and processes with their last three minutes; Swap counts on-disk swap only and shows "—" when off), system/processor/bandwidth facts by kind, billing and traffic; addresses, access ID, Agent version and notes when signed in; back/deep links | `web/src/components/NodeDetail.tsx` |
| login | `/admin/` when signed out | Account and password (the only login method), error messages, password visibility toggle, language and theme | `admin/src/components/Login.tsx`, `auth.rs` |
| nodes | `/admin/nodes` | Nodes that need attention, search by name/region/system/IP/enrollment identifier, the same four status filters as the public page, a details entry on each row, resource/network management lists, dual-stack IP copy, Agent version, priority; a four-tab inspector, create/edit/delete, bandwidth/protocol, install, rotate, traffic correction and billing; a three-step add flow that waits for the first report | `sections/nodes.tsx`, `sections/node-forms.tsx` |
| registration | admin dialog | Open/close the registration window, copy the short-lived command, countdown, list of nodes added since the window opened; explains that new nodes are public by default, are named with a random `node-xxxxxx` and can be renamed in the node settings | `useRegisterWindow`, `RegisterDialog` |
| probes | `/admin/ping` | Add/edit/delete host:port, interval and node assignment; nodes can be filtered, and you can select all, select only online nodes or clear the selection | `sections/probes.tsx`; `api::save_ping_task` |
| notifications | `/admin/notify` | Telegram/Webhook, credentials are never echoed back, templates with placeholder insertion at the cursor and a preview, JSON validation of the Webhook body, per-channel tests with an independent busy state for each channel, test disabled while there are unsaved changes, reminder rules, node offline switch | `sections/notify.tsx`; `notify.rs` |
| data | `/admin/data` | Data statistics, download backup, upload restore (requires the current password and ticking that the current backup has been kept; a wrong password is reported in place and the input is kept, too many attempts are reported under the checkbox; the validation phase cannot be cancelled), cancel, maintenance confirmation and periodic configuration; when a refresh fails the data already shown is kept and a retry is offered | `sections/data.tsx`; `api::db_*` |
| security | `/admin/security` | Change the account name/password (requires the current password; renaming also requires setting a new password of at least 12 characters at the same time), delete sessions (with confirmation); a failure to read the session list is reported inside the card with a retry | `sections/security.tsx`; `auth.rs` |
| settings | `/admin/settings` | Site name, minute retention, public page and default view, continuous-online threshold, local GeoLite Country update; fields are validated in place; the site card and the history/online card are saved or discarded independently, and saving one does not affect unsaved input in the other | `sections/settings.tsx`; `api::save_settings`, `geo.rs` |

## Domain objects and permissions

The detail Resources and Traffic tabs offer visitors windows of 1 hour, 6 hours, 24 hours and 7 days, and signed-in users additionally get 30 days, 90 days and 1 year; the Monitors tab offers all users at most 24 hours. The bucket width actually returned is decided by the Hub, and the browser supplies a point budget based on page pixels.

A node comprises identity, ordering, visibility, static hardware facts, online state, latest metrics, cumulative traffic, billing and expiry information.
The node's `public` field is controlled by the show/hide choice for the public status page in the edit dialog, and the admin list also keeps a "Private" marker.
A probe comprises a name, a target, an interval and a set of nodes; public history gives only the name and the result, and does not expose the probe target or the assignment management API.
Credentials in the notification settings are returned only as a configured marker; leaving an input empty keeps the value, and clearing is an explicit action.

## State matrix

| Flow | Loading / Ready / Empty | Error / Retry | Disabled / Permission / Offline | Progress / Cancel |
| --- | --- | --- | --- | --- |
| Nodes / public page | First load, node list, no nodes, no matching results | Request error and retry; polling fallback | Online / reconnecting / offline / pending; when the WebSocket drops or a node request fails a notice bar is shown and the card view is dimmed at the same time; nodes not visible to anonymous users cannot be read by direct link; a sign-in prompt is shown when the status page is not public | Reconnect after the WS closes |
| Node detail | Skeleton, history chart, no history | Retry on first failure; on refresh failure the old chart is kept | Node does not exist or is not public | Polling stops when leaving the page |
| Login / session | Signing in, signed in | Password / network error | Exit when the session is revoked | Busy state on the submit button |
| Node creation / install | Creating, one-time token, install command | Save / copy error | Provisioning is disabled when there is no HTTPS domain or the distribution is missing | Dialog cancel; token rotation confirmation |
| Probes | Loading, tasks, no tasks | A failure must not pass as an empty table; retry | Administrator permission; nodes are selectable | Saving busy state, delete confirmation |
| Notifications / settings / security | Loading and configured values | Load retry, save / test errors | Secrets are masked; test is disabled while there are unsaved changes; changing the account/password requires the current password, and errors are shown in place | Saving / sending |
| Data | Statistics, no details | Backup / restore / maintenance failures; on refresh failure the data already shown is kept and a retry is offered | Administrator permission; archives and chunks have size limits; restore is not possible without the current password or without ticking that the backup has been kept; the current password is verified first, and the upload happens only after it passes | Password verification and chunk progress, AbortController cancel (disabled during validation), restore confirmation |

## Connection state, unsaved edits and confirmations

- The live badge reads one of four ways: Live, Refreshing every 5 s, Data late, Disconnected. After the live connection drops, "Refreshing every 5 s" appears only once a poll has answered; until then the badge reads Disconnected. The notice says accordingly whether the page is polling or reconnecting.
- A page hidden for 30 seconds closes its live connection and stops polling, and takes both up again when shown.
- The search text and status filter of the public page and the admin Nodes page are kept across a visit to a node's detail page, and cleared when the page is reloaded.
- Each of the inspector's four tabs keeps its unsaved input; a tab with edits is marked, and closing the inspector asks before discarding them.
- Closing the add-node dialog at the step that shows the one-time token asks first; so does clearing the Telegram Bot Token.
- The probe's node selection selects all, selects only online, or clears within the current filter result.
- A failure toast stays until it is closed, and a success toast goes away by itself; a toast does not intercept clicks on the controls beneath it, only its close button takes them.
- The retry button in an empty or error state stays busy until the request finishes. A node address opened directly on the public page shows an error with a retry when it cannot be read.
- An offline alert switch shows the chosen state as soon as it is pressed and goes back if the Hub refuses; the switches of different nodes do not block each other.
- The inspector and the node detail in the admin panel draw the traffic alert line at the traffic threshold from the notification settings; the public page draws it at a fixed 80%.
- The registration window countdown runs on the Hub's clock and is not affected by a browser clock that is off.

## Interface mapping

| Action | HTTP / WS | Failure semantics |
| --- | --- | --- |
| Page identity / live list | GET `/api/me`, GET `/api/nodes`, WS `/api/ws` | 401 changes the access state; a network error is not the same as empty data |
| Node history | GET `/api/nodes/{id}/metrics?hours=&points=&series=` | Permission, window limit, concurrency rejection |
| Login / logout | POST `/api/auth/login` (username/password), POST `/api/auth/logout` | Session cookie; returns `{"ok":true}` |
| Node changes | POST `/api/nodes`, PUT/DELETE `/api/nodes/{id}` | Partial field updates, delete cascade / retire connections; the admin panel changes the order through the priority field and does not call the bulk ordering endpoint PUT `/api/nodes/order` |
| Token / traffic | POST `/api/nodes/{id}/token`, PUT `/api/nodes/{id}/traffic` | Shown once; empty input must not zero the cumulative totals |
| Registration window | POST/DELETE `/api/register-window` | Short-lived key; exchange fails after closing; closing returns 204 and JSON is not parsed |
| Probes | GET/POST `/api/ping-tasks`, DELETE `/api/ping-tasks/{id}` | Target / interval / node validation |
| Notifications / settings | GET/PUT `/api/settings`, POST `/api/notify/test` (`channel` is `telegram` or `webhook`; without it all configured channels are tested) | The whole patch is validated first; sensitive values are not echoed |
| Sessions | GET `/api/sessions`, DELETE `/api/sessions/{id}` | Page recovery after the current session is revoked; revocation returns 204 |
| Data | GET `/api/db`, GET `/api/db/backup`, POST `/api/db/restore`, POST `/api/db/maintenance` | Bounded upload, concurrency gate, restore rollback |
| GeoLite | GET/POST/DELETE `/api/geolite` | Administrator permission, single task, progress, cancel (returns 204), a failure keeps the old database |

## Interaction, accessibility and limits

The UI currently uses React, form controls (a dropdown is a custom button plus list whose keyboard behavior matches the native one; date and file inputs still use native controls, drawn with the design variables), Radix Dialog (dialogs, the inspector and the search palette), icon-button tooltips implemented in CSS, SVG history charts, and canvas for the globe and the day/night map; it has visible focus, light and dark themes, and reduced-motion styles.
The history tabs of the node detail are implemented as ARIA tabs: the whole group takes only one Tab stop, the arrow keys and Home/End switch tabs with wraparound and focus follows; a tab's `aria-controls` points only to panels that exist on the page, and the panel points back to the selected tab with `aria-labelledby`.
The link of a public card contains only the node name, and clicking anywhere on the card opens the details; status, resource and billing figures are read as the card's own text and are not overridden by an `aria-label`.
Status blocks are pressable buttons, and card/list is a single-select group; the search palette uses the arrow keys to select, Enter to open and Esc to close.
The list/card choice on the public page is kept across a round trip to the details; node ordering rules are in [Domain rules](../domain.md).
The scope of browser regression and what is not covered are in the [Readiness status](../../readiness.md).

The wording follows the existing Chinese domain terms and the actual APIs; the English text is in `shared/locale-en.ts`. The UI text of the status page, the node detail and the whole admin panel (login, navigation, node management, and Monitors, notifications, data, security and site settings) is looked up through `T()` and is shown in Chinese or English according to the selected language.
