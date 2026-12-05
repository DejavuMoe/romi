# Security boundaries

To report a vulnerability, follow the [security policy](https://github.com/DejavuMoe/romi/blob/master/SECURITY.md) and use GitHub private reporting; do not file a public issue. This page describes the existing security mechanisms and what is explicitly not guaranteed.

## Identity and permissions

- The admin API uses session authentication; account and password is the only way to sign in, and sign-in checks the account and the password together.
- Passwords are stored as argon2 digests; only 1 password check runs at a time, and anything beyond that is rejected rather than queued; after 5 failures from a source (IPv4 by address, IPv6 by /64), that source is locked for 15 minutes starting from the 5th failure; the failure counter table has a size limit, and expired records are cleaned up periodically.
- The session cookie is `HttpOnly` and `SameSite=Lax`, gets `Secure` when an https `--site` is configured or `X-Forwarded-Proto: https` is received, and is valid for 14 days; the `session` table stores only token digests.
- `SameSite=Lax` does not stop same-site requests (sibling subdomains, other ports on the same host) from carrying the cookie, so a request in `/api/*` other than GET/HEAD/OPTIONS (except the Bearer-authenticated `/api/agent/*`; sign-in and sign-out are included) that carries an `Origin` must have an `Origin` equal to the origin of this request (`Host` plus `X-Forwarded-Proto`, falling back to the scheme of `--site`, and then to `http`) or to the origin of `--site`, otherwise 403 is returned; without an `Origin` it relies on `SameSite`. A live WebSocket handshake coming from another origin does not use the session and is treated as an anonymous connection (401 when the public page is off). Database restore chunks accept only `Content-Type: application/octet-stream`, which a cross-site form cannot send.
- Changing the account or password requires submitting the current password, and shares the same concurrency limit and failure lockout as sign-in (a wrong current password counts toward the failures of the same source); the session itself is not proof of the credential; the new password must be at least 12 bytes. After a change all sessions are signed out and a new one is issued to the current operator. Sign-out, revocation and database restore likewise invalidate the corresponding sessions.
- Restoring a backup replaces the account and password with those in the backup, so it also requires the current password: `POST /api/db/restore/authorize` submits `current_password` in a JSON body, goes through the same validation, limit and failure lockout as a credential change, and on success returns a one-time restore ticket; every restore chunk must carry that ticket in the `X-Restore-Ticket` header, otherwise 403 is returned before any byte is written. There is only one ticket at a time, and verifying again voids the old one; the ticket is consumed when the upload completes and expires after 15 minutes idle. The password does not enter URLs or logs, and the Hub stores only the ticket digest.
- A node's permanent token is shown only when it is created or rotated, and the database stores a digest; rotating or deleting retires the old connection.
- Creating a node, rotating a token, opening the registration window and exchanging a registration key for a token all require an HTTPS domain entry (HTTPS protocol, domain `Host`, same-origin `Origin`), because they return or issue long-term credentials.
- The registration window uses a short-lived key to exchange for an independent node token, and a wrong key is throttled separately by the same source unit.
- The public page is off by default, and the permission is decided on the Hub rather than relying on hidden buttons. The anonymous view contains no hostname, IP, notes or notification settings; live metrics are filtered by an allowlist and do not expose `boot_id` or the kernel's network cumulative counters;
  single-node history requires the public page to be on and that node to be public; probes return only the name, not the target. The numeric id is public and is used in `/node/{id}`, and like `node-{id}` it cannot authenticate.
- Password checks, connections, history queries and reports all have admission and size limits, and anonymous and admin each have independent quotas; for the values see [Architecture](../architecture.md).
- Both front-end pages return `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options` and `Referrer-Policy`. The policy computes inline script hashes from the HTML actually returned and does not use `script-src 'unsafe-inline'`; `frame-ancestors 'none'` prevents the admin interface from being embedded.

## Transport and distribution

The Hub listens on loopback by default, and a trusted reverse proxy terminates HTTPS.

The two kinds of forwarding header are trusted at different levels, deliberately: `X-Forwarded-For` is trusted only when the peer is loopback, because it is used for rate limit counting and address display and can be freely forged by the caller;
`X-Forwarded-Proto` and `Host` are used to decide whether the entry is an HTTPS domain, on the premise that the proxy cannot be bypassed: once the Hub port is reachable from outside, a caller can set these two headers itself.
So the Hub warns in the startup log when it listens on a non-loopback address; for the deployment requirements see the reverse proxy section of [Deployment](deployment.md).
The Agent always verifies TLS and trusts only the public Web PKI root certificates built into the binary, and does not read the system trust store: a private CA or a self-signed certificate cannot connect.
`--insecure` allows only plaintext `ws://` to a remote Hub (the token is sent in plaintext) and is an option for controlled networks; no option exists to turn off certificate verification.
The installer downloads only the verified exact-version artifacts of this Hub and checks digests, and no install path uses `curl -k`; the permanent token is read from the terminal (not echoed) or standard input (`--token-stdin`) and does not enter shell history or argv;
the short-lived key of bulk registration is passed through `--register-key`.
The country database is downloaded from the HTTPS URL configured by the administrator, checked for type, format and size (≤ 32 MiB) and stored locally; third-party themes or mutable latest binaries are not downloaded and executed at runtime.

## Data and operations

The DuckDB file, WAL, spill, lock and bootstrap credential are restricted to be readable and writable by the service account. The database and backups still contain sensitive admin configuration.
A restore first validates the archive, schema, relationships and digests and switches inside the file replace fence; on failure the old database is kept or restored, and old sign-in sessions are not restored.
Logs, screenshots and CI reports must not carry permanent credentials or a production database. Tests use separate loopback instances and synthetic data.
A release reuses only bytes that have been accepted, and provenance and integrity are checked according to the [Release process](../release.md).

This document describes implementation boundaries; it does not represent a full security audit, a complete SBOM, cryptographic erasure, or a guarantee for every deployment environment.
