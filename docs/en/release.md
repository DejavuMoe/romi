# Release

The version source is the root `VERSION`, the Hub and Agent versions stay identical, and tags are strictly `vX.Y.Z`. A release needs explicit authorization,
and a published version, tag or attachment must not be overwritten; a new source history cannot reuse the acceptance record of an existing version.

## Artifacts

The targets are GNU and musl for x86_64/aarch64. GNU is built on a Debian 12 baseline and rejects symbol requirements above GLIBC_2.36; musl requires static linking.
The Hub has only a GNU build and needs glibc 2.36 or later to run; the Agent has all four targets, and the static musl build serves Alpine and hosts with an older glibc.
Native runners with a matching CPU and a pinned build image are used; the manifest records the version, the full source commit, the target, the compiler, the engine and file digests.

GNU targets ship a Hub archive and an Agent archive, and musl targets ship only an Agent archive; each target also has a release manifest (`romi-release-vX.Y.Z-<target>.json`) and `SHA256SUMS-<target>`.
There is also a `SHA256SUMS` covering all assets, Docker Agent image archives for both CPUs and their acceptance records `container-<arch>.json`, for a total of 19 files per release.
The same pair of image archives is pushed to `ghcr.io/dejavumoe/romi-agent`: `X.Y.Z` and `latest` are indexes containing both CPUs, and `X.Y.Z-amd64`/`X.Y.Z-arm64` are single-architecture images.
The Hub archive contains the Agents of all four targets needed for controlled distribution; an Agent archive contains only the corresponding Agent. Installers, service templates, the project MIT license and the required third-party notices are shipped in the package.
Test databases, development credentials and benchmark binaries are not shipped.

## Version preparation

A release corresponds to one candidate commit, and the candidate commit must contain all of the following:

1. `VERSION` and the versions synchronized elsewhere (`scripts/version.py check` verifies Cargo package names and versions, lock files, the `admin`/`web` package manifests, and the image tag in `deploy/agent/compose.yml`);
2. The `## vX.Y.Z` section for that version in the [Readiness status](../readiness.md), recording the checks run locally, their results and what is not covered.
   `scripts/version.py check` requires this section to exist and be non-empty in both CI and tagging, and omitting it makes the gate fail;
3. An optional release note `docs/release-vX.Y.Z.md`, which the release workflow reads from the tag's checkout. When it is missing, the release note contains only the version, the source commit and a pointer to this page.

These files must be committed before tagging. Modifying anything after tagging changes the commit and invalidates the existing acceptance record.

## One artifact set through acceptance and release

1. CI completes the frontend/Rust/script checks and builds natively on the four platforms: GNU runs Hub/Agent smoke, and musl builds only the Agent and checks static linking and the version.
   A commit that changes only `docs/`, `.agents/` and Markdown files at the repository root runs only the checks and the documentation build, and cannot be a release candidate.
2. The same CI run executes smoke, live-capacity and E2E, split into three parallel shards, on the x86_64 GNU binaries on the runner;
   then it uses the GNU Hub to verify the musl Agent's native and Docker host metrics and a real OpenRC rehearsal installing from the Hub distribution onto Alpine, and uploads the verified artifacts.
3. Run Release manually on the final master SHA: it assembles the platform artifacts of that CI run under a temporary tag that exists only on the runner, verifies the release shape,
   and runs smoke and live-capacity on the x86_64 GNU package; E2E already ran on the same bytes in step 2. This step does not publish.
4. Release Rehearsal uses the exact bytes of step 3 to verify systemd, Nginx/TLS, registration, same-version reinstall and restart persistence on the x86_64/aarch64 GNU packages;
   it does not include cross-version upgrade or backup restore.
5. After authorization, push the version tag of the same commit. The workflow checks the gates and digests and reuses the accepted archives without recompiling.
6. The publish job checks identity again, uploads the assets and generates attestations, pushes the accepted image archives to GHCR and generates image attestations,
   and only after all of that completes does it publish the draft as a formal release and mark it as latest.

`python3 scripts/release_gate.py --repo DejavuMoe/romi --sha <full-commit>` checks the candidate gates (needs a signed-in `gh`).
A failed, unfinished or skipped run, or a success from a PR or an older commit, cannot stand in for the current candidate. After the artifact bytes change, the rehearsal must be redone.

## Verification entry points

After downloading, verify the attestation first, then check the SHA-256, and finally extract into an empty directory:

```sh
gh attestation verify <file> --repo DejavuMoe/romi
gh attestation verify oci://ghcr.io/dejavumoe/romi-agent:X.Y.Z --repo DejavuMoe/romi
```

The verifiers below must all be run in a source checkout of the corresponding tag. All assets (the directory must contain exactly all release assets):

```sh
python3 scripts/release_matrix.py verify --directory ./release --commit <full-SHA>
```

A single target (the directory holds only that target's files):

```sh
ROMI_RELEASE_TARGET=<target> python3 scripts/release.py verify <directory> --tag vX.Y.Z --commit <full-SHA>
```

Single-target verification checks paths, members, size, version/commit, digests and the Agent manifest inside the Hub, and can take `--run-binaries`;
that each Agent inside the Hub is byte-identical to the Agent archive and that the Docker acceptance record matches the image digest are checked only by full verification.
SHA-256 proves integrity; a GitHub attestation binds the repository and workflow identity and is not a guarantee that the software is absolutely safe.

## Local entry points

| Command | Purpose |
| --- | --- |
| `make package` | Development snapshot, see [Local development snapshot](local-release.md) |
| `make release-candidate` | A local candidate in public shape: exact `VERSION`, HEAD and a clean working tree, without creating a tag |
| `make release-package TAG=vX.Y.Z` | Package for an existing tag that points at HEAD, without pushing |
| `make release-rehearsal` | When the tag does not exist on the remote, tag temporarily in this checkout, package, and delete the tag afterwards |
| `make systemd-rehearsal` | A real systemd rehearsal; run as root only on a disposable host that has none of `/opt/romi`, `/var/lib/romi` and `/etc/romi` |

None of these entry points is a formal release. The third-party license inventory must match the locked dependencies (`make check-licenses`). For detailed installation see [Deployment](deployment.md).
