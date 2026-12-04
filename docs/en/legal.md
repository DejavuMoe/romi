# License and logo

romi is licensed by Dejavu Moe under the MIT license; the full text is in [LICENSE](https://github.com/DejavuMoe/romi/blob/master/LICENSE) at the repository root.

The versions, licenses and original texts of the third-party components included in the released binaries and the Agent image are in [THIRD_PARTY_LICENSES.txt](https://github.com/DejavuMoe/romi/blob/master/THIRD_PARTY_LICENSES.txt),
which is generated from the lock files, checked in CI, and distributed with every release archive and the Agent image (`/licenses/`).
An overview, and the sources of other material in the repository (such as the world-atlas land data used by the status page globe and day/night map), are in [THIRD_PARTY_NOTICES.md](https://github.com/DejavuMoe/romi/blob/master/THIRD_PARTY_NOTICES.md).

The interface uses only system fonts and distributes no font files.

## The romi logo

romi is written in lowercase. The logo is built on a lowercase `r`, with the shoulder arc extended into an orbit and the dot in front standing for the probe; the main color is purple `#5a44ee`.

The documentation site uses the same static SVG as the public page's browser icon, in the file `docs/public/logo.svg`. The logo in the product is defined in `web/src/components/ui/brand.tsx`: the probe color changes with the overall node status, and the static logo of the documentation site does not indicate running state.
