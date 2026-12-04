#!/usr/bin/env python3
"""Build and exercise Linux artifacts on a matching native CPU, in a pinned image."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
IMAGES = {
    "x86_64-unknown-linux-gnu": "sha256:dacc9e51f252243eb59d2fb4cb4ad8b0d3f607b6a82c398cf8a321e59ff778a7",
    "aarch64-unknown-linux-gnu": "sha256:3ebe98baef5911f8461cf81ba05644374a3c5ef1f8a33db3977bd4175f5ff1fc",
    "x86_64-unknown-linux-musl": "sha256:6d9066cf04ed2cc9d1a406016f4c9b2574bafda23f9e88bcad8e5d24fa6aec8e",
    "aarch64-unknown-linux-musl": "sha256:400acfd2e044747555ff87ead291c3c480b7a02ba54bc7ac1a1bbce927b862cc",
}


# Hosted runners have 4 CPUs and 16 GiB. Bundled DuckDB is hundreds of C++
# translation units, so every CPU compiles; the memory cap leaves the host room.
JOBS = str(os.cpu_count() or 2)


def run(*command, **kwargs):
    print("+", " ".join(map(str, command)), flush=True)
    return subprocess.run(list(map(str, command)), check=True, cwd=ROOT, **kwargs)


def in_builder(target, *command):
    run("docker", "run", "--rm", "--init", "--cpus=" + JOBS, "--memory=12g",
        "-v", str(ROOT) + ":/workspace", "-w", "/workspace",
        "-e", "ROMI_SOURCE_SHA=" + os.environ.get("GITHUB_SHA", "working-tree"),
        "-e", "CARGO_HOME=/workspace/target/platform/cargo-home",
        "-e", "CARGO_TARGET_DIR=/workspace/target/platform/" + target + "/cargo",
        "-e", "CARGO_BUILD_JOBS=" + JOBS, "-e", "RUSTUP_TOOLCHAIN=1.98.1",
        "romi-builder:" + target, *command)


def hourly_tests(target):
    """Hourly backup semantics, release-built, on this native CPU and in the shipping image."""
    in_builder(target, "cargo", "test", "--locked", "--release", "--manifest-path", "server/Cargo.toml",
               "db::tests::hourly_", "--", "--test-threads=1")


def build(target, inside):
    if platform.machine() != target.split("-")[0]:
        raise SystemExit("platform builds must execute on the matching native CPU")
    out = ROOT / "target/platform" / target
    out.mkdir(parents=True, exist_ok=True)
    if not inside:
        image = "mirror.gcr.io/library/rust@" + IMAGES[target]
        builder = "romi-builder:" + target
        run("docker", "build", "--build-arg", "BUILD_IMAGE=" + image,
            "--build-arg", "LIBC=" + target.split("-")[-1], "-t", builder, ROOT / "deploy/build")
        in_builder(target, "python3", "scripts/platform_build.py", "--target", target, "--inside")
        return
    os.environ["CARGO_TARGET_DIR"] = str(out / "cargo")
    os.environ["CARGO_BUILD_JOBS"] = JOBS
    os.environ["RUSTUP_TOOLCHAIN"] = "1.98.1"
    os.environ["ROMI_RELEASE_TARGET"] = target
    rustc = subprocess.check_output(["rustc", "-vV"], text=True)
    assert f"host: {target}\n" in rustc, rustc
    # The Hub needs glibc; a musl target builds only the static Agent.
    hub = target.endswith("gnu")
    builds = (("server", "romi-hub"), ("agent", "romi-agent")) if hub else (("agent", "romi-agent"),)
    for component, binary in builds:
        run("cargo", "build", "--locked", "--release", "--manifest-path", component + "/Cargo.toml", "--bin", binary)
    binaries = out / "bin"
    binaries.mkdir(exist_ok=True)
    hashes = {}
    for _, name in builds:
        source = out / "cargo/release" / name
        shutil.copy2(source, binaries / name)
        hashes[name] = hashlib.sha256(source.read_bytes()).hexdigest()
        run("readelf", "-h", source)
        dynamic = subprocess.run(["ldd", str(source)], capture_output=True, text=True)
        print(dynamic.stdout + dynamic.stderr, flush=True)
        assert "libduckdb" not in dynamic.stdout.lower()
        program_headers = subprocess.check_output(["readelf", "-l", str(source)], text=True)
        if target.endswith("musl"):
            assert "Requesting program interpreter" not in program_headers, "musl Agent must be static"
        if target.endswith("gnu"):
            import re
            versions = re.findall(r"GLIBC_(\d+)\.(\d+)", subprocess.check_output(["readelf", "--version-info", str(source)], text=True))
            assert versions and max(tuple(map(int, v)) for v in versions) <= (2, 36), "GNU baseline exceeds Debian 12"
    (out / "compiled-source").write_text(os.environ["ROMI_SOURCE_SHA"])
    version = (ROOT / "VERSION").read_text().strip()
    if hub:
        run("python3", "scripts/smoke.py", "--bin-dir", binaries)
    else:
        # There is no Hub in this container. The platforms workflow runs this
        # Agent against the GNU Hub natively, in Docker and under OpenRC.
        reported = subprocess.check_output([str(binaries / "romi-agent"), "--version"], text=True).strip()
        assert reported == f"romi-agent {version}", reported
    metadata = dict(format=1, target=target, version=version,
                    source_commit=os.environ["ROMI_SOURCE_SHA"], rustc=rustc.splitlines()[0],
                    os_release=platform.freedesktop_os_release(),
                    cxx=subprocess.check_output(["c++", "--version"], text=True).splitlines()[0],
                    rustc_host=target, binaries=hashes, image=IMAGES[target],
                    native_machine=platform.machine(), smoke="success")
    (binaries / "build.json").write_text(json.dumps(metadata, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=IMAGES, required=True)
    parser.add_argument("--inside", action="store_true")
    parser.add_argument("--hourly-tests", action="store_true", help="run after a build, in the same builder image")
    args = parser.parse_args()
    if args.hourly_tests:
        hourly_tests(args.target)
    else:
        build(args.target, args.inside)
