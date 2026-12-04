# Local development snapshot

`make package` builds both frontends and the Rust release binaries, records the source tree, binaries, generated resources and toolchain versions, and then produces a development archive.
The source tree record reads `git ls-files`, so it must run in a Linux checkout that has Git metadata.
The output is `dist/romi-<first 12 characters of the source tree digest>-<target>.tar.gz` and an adjacent `.sha256`; the latter comes from the same source as the archive and must not be treated as a trusted digest.

A development snapshot allows untagged or uncommitted source, but its content must exactly match the build record. After any input is modified, the old record cannot be used for packaging.
The manifest's kind is local-snapshot and signed is false; no tag is created and nothing is published or signed.

The package contains the local binaries, public page assets, toolchain and dependency lock files, the project MIT license and third-party licenses.
Use the [release archives](release.md) as native installation media; a development snapshot is not an installation package.

```sh
python3 scripts/package.py verify dist/romi-<digest>-<target>.tar.gz --sha256 '<trusted-digest>'
```

Extract only after verification succeeds, and do not overwrite an existing data directory. A snapshot applies to the architecture/ABI of the build machine and does not represent cross-platform release acceptance.
