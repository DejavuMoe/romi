#!/usr/bin/env python3
"""Offline release-tool regressions: VERSION sync, artifact matrix and gates.

Nothing here compiles, publishes, contacts the network or mutates the real
repository; every case builds its own temporary fixtures.
"""
import copy
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

import release
import release_gate as gate
import release_matrix as matrix
import version


AGENT_IMAGE = "ghcr.io/dejavumoe/romi-agent"


def manifest(name, version):
    return f'[package]\nname = "{name}"\nversion = "{version}"\n'


def lockfile(name, version):
    return f'[[package]]\nname = "{name}"\nversion = "{version}"\n'


def tree(root, number="1.2.3"):
    """A release-ready tree with every synchronized manifest in agreement."""
    files = {
        "VERSION": number + "\n",
        "server/Cargo.toml": manifest("romi-hub", number),
        "agent/Cargo.toml": manifest("romi-agent", number),
        "server/Cargo.lock": lockfile("romi-hub", number),
        "agent/Cargo.lock": lockfile("romi-agent", number),
        "deploy/agent/compose.yml": f"services:\n  romi-agent:\n    image: {AGENT_IMAGE}:{number}\n",
    }
    for component in ("admin", "web", "docs"):
        files[f"{component}/package.json"] = json.dumps({"private": True, "version": "0.0.0"})
    for relative, text in files.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    return root
class VersionSyncTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        tree(self.root)

    def data(self, relative):
        return self.root / relative

    def test_a_fully_synchronized_tree_passes_without_any_readiness_record(self):
        self.assertFalse((self.root / "docs" / "readiness.md").exists())
        self.assertEqual(version.check(self.root), "1.2.3")
        self.assertEqual(version.check(self.root, tag="v1.2.3"), "1.2.3")

    def test_each_synchronized_file_is_enforced(self):
        cases = [
            ("server/Cargo.toml", manifest("romi-hub", "1.2.4"), "server/Cargo.toml: package version"),
            ("agent/Cargo.toml", manifest("romi-agent", "1.2.2"), "agent/Cargo.toml: package version"),
            ("server/Cargo.lock", lockfile("romi-hub", "1.2.4"), "server/Cargo.lock: locked"),
            ("agent/Cargo.lock", lockfile("romi-agent", "1.2.4"), "agent/Cargo.lock: locked"),
            ("web/package.json", json.dumps({"private": True, "version": "1.2.3"}), "placeholder version"),
            ("admin/package.json", json.dumps({"private": False, "version": "0.0.0"}), "must stay private"),
            ("docs/package.json", json.dumps({"private": True, "version": "1.2.3"}), "placeholder version"),
            ("deploy/agent/compose.yml", f"services:\n  romi-agent:\n    image: {AGENT_IMAGE}:1.2.4\n", "compose.yml: image"),
        ]
        original = {relative: self.data(relative).read_text() for relative, _, _ in cases}
        for relative, text, message in cases:
            with self.subTest(relative=relative):
                self.data(relative).write_text(text, encoding="utf-8")
                with self.assertRaisesRegex(version.VersionError, message):
                    version.check(self.root)
                self.data(relative).write_text(original[relative], encoding="utf-8")

    def test_package_names_must_match_the_released_binaries(self):
        self.data("agent/Cargo.toml").write_text(manifest("romi-hub", "1.2.3"))
        with self.assertRaisesRegex(version.VersionError, 'package name must be .romi-agent.'):
            version.check(self.root)

    def test_version_and_tag_must_be_strict_semver(self):
        for text in ("1.2", "1.2.3.4", "v1.2.3", "01.2.3", "1.2.3-rc.1", ""):
            with self.subTest(text=text), self.assertRaises(version.VersionError):
                version.parse_semver(text)
        self.assertEqual(version.parse_semver("0.3.4"), (0, 3, 4))
        for tag in ("1.2.3", "v1.2", "v1.2.3-rc1", "vv1.2.3"):
            with self.subTest(tag=tag), self.assertRaisesRegex(version.VersionError, "release tag must look like"):
                version.check(self.root, tag=tag)
        with self.assertRaisesRegex(version.VersionError, "does not match VERSION"):
            version.check(self.root, tag="v1.2.4")

    def test_a_missing_version_file_fails(self):
        self.data("VERSION").unlink()
        with self.assertRaisesRegex(version.VersionError, "cannot read"):
            version.check(self.root)


class MatrixTests(unittest.TestCase):
    def test_all_targets_share_verified_agents_and_tampering_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            release.fixture_release_inputs(root)
            identity = release.Identity('0.1.0', 'v0.1.0', 'a' * 40, release.PUBLIC_KIND)
            inputs = root / 'inputs'
            hashes = {}
            for target in release.TARGETS:
                directory = inputs / ('platform-' + target)
                directory.mkdir(parents=True)
                binaries = {}
                # A musl build compiles the Agent alone.
                for name in map(release.binary_filename, release.components(target)):
                    data = (name + target).encode()
                    (directory / name).write_bytes(data)
                    binaries[name] = hashlib.sha256(data).hexdigest()
                hashes[target] = binaries
                (directory / 'build.json').write_text(json.dumps(dict(
                    format=1, target=target, version=identity.version, source_commit=identity.commit,
                    rustc='rustc fixture', rustc_host=target, binaries=binaries,
                    image=release.IMAGES[target], native_machine=target.split('-')[0],
                    smoke='success')))
            for arch in matrix.ARCHES:
                directory = inputs / ('container-' + arch)
                directory.mkdir()
                name = f'romi-agent-v{identity.version}-docker-{arch}.tar.gz'
                data = ('image-' + arch).encode()
                (directory / name).write_bytes(data)
                (directory / f'container-{arch}.json').write_text(json.dumps(dict(
                    format=1, source_commit=identity.commit, version=identity.version, architecture=arch,
                    archive=name, image='romi-agent:' + identity.version,
                    sha256=hashlib.sha256(data).hexdigest(), binary_sha256=hashes[arch+'-unknown-linux-musl']['romi-agent'],
                    host_fields_match=True, restart='success')))
            output = root / 'matrix'
            matrix.package(inputs, output, identity, root=root)
            digest = matrix.verify(output, identity.tag, identity.commit, root=root)
            self.assertEqual(len(digest), 64)
            assets = sorted(p.name for p in output.iterdir())
            # Two GNU targets x (Hub, Agent, manifest, sums), two musl targets x
            # (Agent, manifest, sums), two Docker images with receipts, SHA256SUMS.
            self.assertEqual(len(assets), 19)
            hubs = [name for name in assets if name.startswith('romi-hub-')]
            self.assertEqual(hubs, [f'romi-hub-v0.1.0-{t}.tar.gz' for t in sorted(release.HUB_TARGETS)])
            self.assertEqual(sorted(release.HUB_TARGETS), ['aarch64-unknown-linux-gnu', 'x86_64-unknown-linux-gnu'])
            self.assertEqual(len([name for name in assets if name.startswith('romi-agent-v0.1.0-') and 'docker' not in name]), 4)
            # Every Hub still distributes all four Agents, musl included.
            original = release.TARGET
            self.addCleanup(setattr, release, 'TARGET', original)
            for target in release.HUB_TARGETS:
                release.TARGET = target
                hub = release.read_archive(output / release.artifact_filename('hub', '0.1.0'))
                for other in release.TARGETS:
                    if other != target:
                        self.assertEqual(hub[f'agents/{other}/romi-agent']['data'], ('romi-agent' + other).encode())
            stray = output / 'romi-hub-v0.1.0-x86_64-unknown-linux-musl.tar.gz'
            stray.write_bytes((output / 'romi-hub-v0.1.0-x86_64-unknown-linux-gnu.tar.gz').read_bytes())
            with self.assertRaisesRegex(release.ReleaseError, 'unexpected files'):
                matrix.verify(output, identity.tag, identity.commit, root=root)
            stray.unlink()
            image = output / 'romi-agent-v0.1.0-docker-aarch64.tar.gz'
            image.write_bytes(image.read_bytes() + b'corruption')
            with self.assertRaisesRegex(release.ReleaseError, 'digest mismatch'):
                matrix.verify(output, identity.tag, identity.commit, root=root)
            meta_path = inputs / ('platform-' + release.TARGETS[0]) / 'build.json'
            meta = json.loads(meta_path.read_text())
            meta['source_commit'] = 'b' * 40
            meta_path.write_text(json.dumps(meta))
            with self.assertRaisesRegex(release.ReleaseError, 'mismatched'):
                matrix.package(inputs, root / 'wrong-source', identity, root=root)


class TagSafetyTests(unittest.TestCase):
    def test_remote_tag_check_is_fail_closed(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for status, stdout, expected in ((2, "", False), (0, "a" * 40 + "\trefs/tags/v0.1.0\n", True)):
            result = subprocess.CompletedProcess(["git"], status, stdout, "")
            with self.subTest(status=status), patch.object(matrix, "git", return_value=result):
                self.assertIs(matrix.remote_tag_exists("origin", "v0.1.0", root), expected)
        failure = subprocess.CompletedProcess(["git"], 128, "", "network failure\n")
        with patch.object(matrix, "git", return_value=failure):
            with self.assertRaisesRegex(release.ReleaseError, "network failure"):
                matrix.remote_tag_exists("origin", "v0.1.0", root)

    def test_local_tag_refuses_a_stale_tag_and_delete_verifies_removal(self):
        with tempfile.TemporaryDirectory(prefix="romi-tag-") as temporary:
            root = Path(temporary)

            def run(*arguments):
                subprocess.run(["git", "-C", str(root), *arguments], check=True, text=True, capture_output=True)

            run("init", "--quiet")
            (root / "file").write_text("x\n", encoding="utf-8")
            run("add", "file")
            run("-c", "user.name=test", "-c", "user.email=test@example.invalid",
                "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false",
                "commit", "--quiet", "-m", "fixture")
            commit = matrix.git(root, "rev-parse", "HEAD").stdout.strip()
            matrix.create_local_tag("v0.1.0", commit, root)
            with self.assertRaisesRegex(release.ReleaseError, "refusing to move"):
                matrix.create_local_tag("v0.1.0", commit, root)
            matrix.delete_local_tag("v0.1.0", root)
            self.assertNotEqual(
                matrix.git(root, "rev-parse", "--verify", "--quiet", "refs/tags/v0.1.0").returncode, 0)


REPO = "DejavuMoe/romi"
SHA = "a" * 40


def evidence():
    responses = {}
    for workflow, event, name in gate.GATES:
        run = dict(id=42, run_number=7, run_attempt=2, head_sha=SHA,
                   head_branch="master", event=event, path=f".github/workflows/{workflow}",
                   head_repository={"full_name": REPO}, status="completed", conclusion="success")
        job = dict(name=name, head_sha=SHA, run_id=42, run_attempt=2,
                   status="completed", conclusion="success")
        responses[workflow] = (run, job)
    return responses


class ReleaseGateTests(unittest.TestCase):
    def test_only_latest_trusted_same_sha_success_qualifies(self):
        run, _ = evidence()["ci.yml"]
        self.assertEqual(gate.latest_run([run], REPO, SHA, "ci.yml", "push"), run)
        for field, value in (
            ("head_sha", "b" * 40), ("head_branch", "topic"), ("event", "pull_request"),
            ("event", "workflow_dispatch"), ("path", ".github/workflows/other.yml"),
            ("head_repository", {"full_name": "someone/fork"}), ("head_repository", None),
            ("status", "queued"), ("conclusion", "failure"), ("conclusion", "cancelled"),
        ):
            with self.subTest(field=field, value=value):
                bad = dict(run, **{field: value})
                with self.assertRaises(ValueError):
                    gate.latest_run([bad], REPO, SHA, "ci.yml", "push")
        for latest in (dict(run, run_number=8, conclusion="failure"),
                       dict(run, run_attempt=3, status="in_progress", conclusion=None)):
            with self.assertRaises(ValueError):
                gate.latest_run([run, latest], REPO, SHA, "ci.yml", "push")

    def test_successful_workflow_cannot_hide_skipped_or_stale_job(self):
        run, job = evidence()["ci.yml"]
        gate.require_job([job], run, job["name"])
        for jobs in ([], [job, job], *[
            [dict(job, **{field: value})] for field, value in (
                ("conclusion", "skipped"), ("conclusion", "failure"), ("status", "in_progress"),
                ("name", "Clippy and Rust tests"), ("head_sha", "b" * 40),
                ("run_attempt", 1), ("run_id", 99),
            )
        ]):
            with self.subTest(jobs=jobs), self.assertRaises(ValueError):
                gate.require_job(jobs, run, job["name"])

    def test_end_to_end_check_requires_all_three_gates_and_exact_attempt(self):
        records = evidence()
        current = None

        def pages(endpoint, key):
            nonlocal current
            if key == "workflow_runs":
                current = next(workflow for workflow in records if f"/{workflow}/" in endpoint)
                self.assertIn(f"head_sha={SHA}", endpoint)
                return [records[current][0]]
            self.assertIn("/runs/42/attempts/2/jobs?", endpoint)
            return [records[current][1]]

        with patch.object(gate, "api_pages", side_effect=pages):
            summary = gate.check(REPO, SHA)
            self.assertEqual(summary.count("| success |"), len(gate.GATES))
            original = copy.deepcopy(records)
            for workflow in records:
                records[workflow][0]["conclusion"] = "failure"
                with self.assertRaisesRegex(ValueError, workflow):
                    gate.check(REPO, SHA)
                records = copy.deepcopy(original)

    def test_pagination_and_api_failures(self):
        result = subprocess.CompletedProcess([], 0, json.dumps([
            {"workflow_runs": [{"id": 1}]}, {"workflow_runs": [{"id": 2}]},
        ]))
        with patch.object(gate.subprocess, "run", return_value=result) as run:
            self.assertEqual(gate.api_pages("endpoint", "workflow_runs"), [{"id": 1}, {"id": 2}])
            self.assertIn("--paginate", run.call_args.args[0])
            self.assertEqual(run.call_args.kwargs["encoding"], "utf-8")
        with patch.object(gate.subprocess, "run", side_effect=subprocess.CalledProcessError(1, "gh")):
            with self.assertRaises(subprocess.CalledProcessError):
                gate.check(REPO, SHA)


if __name__ == "__main__":
    unittest.main()
