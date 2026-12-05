#!/usr/bin/env python3
"""Deterministic root-prefix installer tests.

No root privilege, real system service, or external network is used. A local
HTTP server stands in for a Hub; every fixture release is temporary and every
production mutation is redirected under a temporary root prefix.
"""
from __future__ import annotations

import hashlib
import http.server
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[1]
HUB_INSTALL = ROOT / 'deploy/hub/install.sh'
HUB_UNIT = ROOT / 'deploy/hub/romi-hub.service.in'
AGENT_INSTALL = ROOT / 'deploy/agent/install.sh'
AGENT_UNIT = ROOT / 'deploy/agent/romi-agent.service.in'
GNU_TARGET = 'x86_64-unknown-linux-gnu'
MUSL_TARGET = 'x86_64-unknown-linux-musl'
VERSION = (ROOT / 'VERSION').read_text().strip()


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class FixtureRelease:
    def __init__(self, base: Path, component: str, version: str = VERSION):
        self.root = base / f'{component}-{version}'
        self.version = version
        self.component = component
        (self.root / 'bin').mkdir(parents=True)
        (self.root / 'deploy' / component).mkdir(parents=True)
        for name, line in (
            ('romi-hub', f'romi-hub {version}'),
            ('romi-agent', f'romi-agent {version}'),
        ):
            binary = self.root / 'bin' / name
            binary.write_text(f'#!/bin/sh\n[ "${{1:-}}" = "--version" ] && echo \'{line}\'\n')
            binary.chmod(0o755)
        (self.root / 'VERSION').write_text(version + '\n')
        (self.root / 'release.json').write_text(json.dumps({
            'format': 1, 'project': 'romi', 'kind': 'public-release',
            'component': component, 'version': version, 'target': GNU_TARGET,
        }))
        source = ROOT / 'deploy' / component
        for file in ('install.sh', f'romi-{component}.service.in'):
            shutil.copy2(source / file, self.root / 'deploy' / component / file)

    @property
    def install(self) -> Path:
        return self.root / 'deploy' / self.component / 'install.sh'


class LocalHub:
    """A loopback HTTP fixture that serves one distribution and one register route."""

    def __init__(self, version: str, binary: bytes, metadata: dict | None = None,
                 register_token: str | None = None, serve_metadata: bool = True,
                 target: str = GNU_TARGET):
        self.version = version
        self.binary = binary
        self.serve_metadata = serve_metadata
        self.target = target
        self.requested_targets: list[str] = []
        self.metadata = metadata or {
            'format': 1, 'project': 'romi', 'kind': 'agent-distribution',
            'version': version, 'target': target, 'architecture': 'x86_64',
            'filename': 'romi-agent', 'sha256': sha256(binary), 'size': len(binary),
            'download': f'/agent/v{version}/{target}',
        }
        self.register_token = register_token
        self.registrations = 0
        self.server = None
        self.thread = None
        self.port = None

    def __enter__(self):
        fixture = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def _bytes(self, code, body: bytes, content_type: str = 'application/octet-stream'):
                self.send_response(code)
                self.send_header('Content-Type', content_type)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                path, _, query = self.path.partition('?')
                if path == '/api/agent/distribution':
                    requested = query.removeprefix('target=')
                    fixture.requested_targets.append(requested)
                    if not fixture.serve_metadata or requested != fixture.target:
                        self._bytes(404, b'not found', 'text/plain')
                    else:
                        body = json.dumps(fixture.metadata, sort_keys=True).encode()
                        self._bytes(200, body, 'application/json')
                elif self.path == f'/agent/v{fixture.version}/{fixture.target}':
                    self._bytes(200, fixture.binary)
                elif self.path.startswith('/api/agent/register'):
                    self._bytes(405, b'method not allowed', 'text/plain')
                else:
                    self._bytes(404, b'not found', 'text/plain')

            def do_POST(self):
                if self.path == '/api/agent/register' and fixture.register_token is not None:
                    length = int(self.headers.get('Content-Length', '0'))
                    self.rfile.read(length)
                    fixture.registrations += 1
                    self._bytes(200, fixture.register_token.encode(), 'text/plain')
                else:
                    self._bytes(403, b'registration closed', 'text/plain')

        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        return self

    @property
    def url(self) -> str:
        return f'http://127.0.0.1:{self.port}'

    def __exit__(self, *_exc):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


def run_checked(*args, **kwargs) -> subprocess.CompletedProcess:
    return subprocess.run(args, check=True, text=True, capture_output=True, **kwargs)


def run(*args, **kwargs) -> subprocess.CompletedProcess:
    return subprocess.run(args, text=True, capture_output=True, **kwargs)


def embedded_agent_unit() -> str:
    """The systemd unit embedded in the Agent installer, placeholders intact."""
    source = AGENT_INSTALL.read_text()
    marker = "cat > \"$WORK/romi-agent.service.in\" <<'UNIT'\n"
    start = source.index(marker) + len(marker)
    end = source.index('\nUNIT\n', start)
    return source[start:end] + '\n'


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='romi-installer-test-')
        self.base = Path(self.temporary.name)
        self.prefix = self.base / 'host'
        # The Agent installer picks its libc build from the host's glibc. Pin
        # that answer so every fixture sees a GNU-capable host regardless of
        # the machine running the tests; individual tests replace it.
        self.fake_bin = self.base / 'fake-bin'
        self.fake_bin.mkdir()
        self.saved_path = os.environ['PATH']
        os.environ['PATH'] = f'{self.fake_bin}{os.pathsep}{self.saved_path}'
        self.fake_libc(getconf='glibc 2.36')

    def tearDown(self):
        os.environ['PATH'] = self.saved_path
        self.temporary.cleanup()

    def fake_libc(self, getconf: str | None = None, ldd: str | None = None):
        """Answer `getconf GNU_LIBC_VERSION` and `ldd --version`; None fails."""
        for name, answer in (('getconf', getconf), ('ldd', ldd)):
            script = self.fake_bin / name
            if answer is None:
                script.write_text(f'#!/bin/sh\necho "{name}: unsupported" >&2\nexit 1\n')
            else:
                script.write_text(f"#!/bin/sh\nprintf '%s\\n' '{answer}'\n")
            script.chmod(0o755)

    def test_hub_installer_supports_systemd_only(self):
        release = FixtureRelease(self.base, 'hub')
        self.assertFalse((ROOT / 'deploy/hub/romi-hub.openrc.in').exists())
        for value in ('openrc', 'systemd', 'auto'):
            result = run('sh', str(release.install), '--root-prefix', str(self.prefix),
                         '--site', 'https://hub.example.com', '--init', value)
            self.assertNotEqual(result.returncode, 0, value)
            self.assertIn('--init is not supported', result.stderr)
            self.assertIn('systemd', result.stderr)
        self.assertFalse((self.prefix / 'opt').exists())

    def test_hub_refuses_a_musl_release_target(self):
        release = FixtureRelease(self.base, 'hub')
        metadata = json.loads((release.root / 'release.json').read_text())
        metadata['target'] = MUSL_TARGET
        (release.root / 'release.json').write_text(json.dumps(metadata))
        result = run('sh', str(release.install), '--root-prefix', str(self.prefix),
                     '--site', 'https://hub.example.com', '--no-start')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f'unsupported Hub release target: {MUSL_TARGET}', result.stderr)
        self.assertFalse((self.prefix / 'opt').exists())

    def test_agent_openrc_service_is_unprivileged_and_keeps_tokens_out_of_argv(self):
        binary = f'#!/bin/sh\necho "romi-agent {VERSION}"\n'.encode()
        agent_root = self.base / 'agent-host'
        with LocalHub(VERSION, binary) as hub:
            run_checked('sh', str(AGENT_INSTALL), '--root-prefix', str(agent_root),
                        '--server', hub.url, '--token-stdin', '--init', 'openrc', input='test-token\n')
        unit = agent_root / 'etc/init.d/romi-agent'
        self.assertIn('command_user="romi-agent:romi-agent"', unit.read_text())
        self.assertIn('supervise-daemon', unit.read_text())
        self.assertNotIn('test-token', unit.read_text())
        self.assertEqual((agent_root / 'etc/romi/agent.env').stat().st_mode & 0o777, 0o600)
        subprocess.run(['sh', '-n', str(unit)], check=True)

    def test_shell_syntax_and_units_present(self):
        for script in (HUB_INSTALL, AGENT_INSTALL):
            subprocess.run(['sh', '-n', str(script)], check=True)
            text = script.read_text()
            self.assertNotIn('curl -k', text, script)
            self.assertNotIn('--insecure', text, script)
            self.assertNotIn('api.github.com', text, script)
            self.assertNotIn('/releases/latest', text, script)
        for unit in (HUB_UNIT, AGENT_UNIT):
            text = unit.read_text()
            self.assertIn('[Service]', text)
            self.assertIn('CapabilityBoundingSet=', text)
        # The Agent installer only ever writes its embedded unit. Keep it and
        # the reviewable template from drifting apart.
        embedded = [line for line in embedded_agent_unit().splitlines() if not line.startswith('#')]
        template = [line for line in AGENT_UNIT.read_text().splitlines() if not line.startswith('#')]
        self.assertEqual(embedded, template)
        shellcheck = shutil.which('shellcheck')
        if shellcheck:
            for script in (HUB_INSTALL, AGENT_INSTALL):
                result = subprocess.run([shellcheck, '-x', str(script)], text=True, capture_output=True)
                if result.returncode != 0:
                    self.fail(f'shellcheck rejected {script}:\n{result.stdout}\n{result.stderr}')

    def test_default_report_interval_agrees_everywhere(self):
        # The Agent, its installer, the panel's install form and the docs each
        # state the default; a change to one alone would leave nodes installed
        # from different paths reporting at different rates.
        def one(pattern: str, path: str) -> str:
            found = re.findall(pattern, (ROOT / path).read_text(encoding='utf-8'), re.MULTILINE)
            self.assertEqual(len(found), 1, f'{path}: {pattern} matched {found}')
            return found[0]
        values = {
            'agent': one(r'^const DEFAULT_INTERVAL: u64 = (\d+);', 'agent/src/main.rs'),
            'agent usage': one(r'Report interval \(default (\d+), or ROMI_INTERVAL\)', 'agent/src/main.rs'),
            'installer': one(r'^INTERVAL=(\d+)$', 'deploy/agent/install.sh'),
            'installer usage': one(r'report interval, 3-60 \(default (\d+)\)', 'deploy/agent/install.sh'),
            'admin': one(r'^export const DEFAULT_REPORT_INTERVAL = (\d+)$', 'admin/src/lib/api.ts'),
            'configuration': one(r'上报间隔[^\n]{0,10}3\s*[–-]\s*60[^\n]{0,12}默认[^0-9\n]{0,6}(\d+)\s*秒', 'docs/configuration.md'),
            'deployment': one(r'上报间隔恢复为默认的 (\d+) 秒', 'docs/deployment.md'),
        }
        self.assertEqual(set(values.values()), {'5'}, values)

    def test_uninstall_guide_covers_everything_the_installers_create(self):
        # docs/deployment.md has no uninstall script behind it, so check the
        # guide against what the installers actually write: every created path
        # must lie under a path the uninstall section removes or discusses.
        guide = (ROOT / 'docs/deployment.md').read_text(encoding='utf-8')
        start = guide.index('\n## 卸载\n')
        section = guide[start:guide.index('\n## ', start + 1)]
        documented = set(re.findall(r'(/(?:opt|etc|var)/[A-Za-z0-9_./-]+)', section))
        # The shared parents are removed last and would cover everything; each
        # component's own paths must be named on their own.
        documented -= {'/opt/romi', '/etc/romi'}

        release = FixtureRelease(self.base, 'hub')
        run_checked('sh', str(release.install), '--root-prefix', str(self.prefix),
                    '--site', 'https://hub.example.com', '--no-start')
        binary = b'#!/bin/sh\n[ "${1:-}" = "--version" ] && echo "romi-agent 0.1.0"\n'
        openrc_prefix = self.base / 'openrc-host'
        with LocalHub('0.1.0', binary) as hub:
            run_checked('sh', str(AGENT_INSTALL), '--root-prefix', str(self.prefix),
                        '--server', hub.url, '--token-stdin', input='token\n')
            run_checked('sh', str(AGENT_INSTALL), '--root-prefix', str(openrc_prefix),
                        '--server', hub.url, '--token-stdin', '--init', 'openrc', input='token\n')
        created = set()
        for prefix in (self.prefix, openrc_prefix):
            for path in prefix.rglob('*'):
                if path.is_file() or path.is_symlink():
                    created.add('/' + path.relative_to(prefix).as_posix())
        # The OpenRC log is created by the service script on first start.
        created.add('/var/log/romi-agent.log')
        uncovered = sorted(path for path in created
                           if not any(path == d or path.startswith(d.rstrip('/') + '/') for d in documented))
        self.assertEqual(uncovered, [], f'documented: {sorted(documented)}')
        for account in ('userdel romi-agent', 'groupdel romi-agent', 'userdel romi\n', 'groupdel romi\n'):
            self.assertIn(account, section)

    def test_hub_root_prefix_install_upgrade_and_state_preservation(self):
        release = FixtureRelease(self.base, 'hub', '0.1.0')
        state_marker = self.prefix / 'var/lib/romi/keep-me'
        state_marker.parent.mkdir(parents=True)
        state_marker.write_text('existing state')

        run_checked('sh', str(release.install), '--root-prefix', str(self.prefix),
                    '--site', 'https://hub.example.com', '--no-start')
        current = self.prefix / 'opt/romi/hub/current'
        self.assertTrue(current.is_symlink())
        self.assertEqual(os.readlink(current), 'releases/0.1.0')
        release_dir = self.prefix / 'opt/romi/hub/releases/0.1.0'
        self.assertTrue((release_dir / 'romi-hub').is_file())
        self.assertTrue((release_dir / 'romi-agent').is_file())
        self.assertEqual(oct(release_dir.stat().st_mode & 0o777), '0o755')
        self.assertEqual(oct((release_dir / 'romi-hub').stat().st_mode & 0o777), '0o755')
        self.assertEqual(state_marker.read_text(), 'existing state')
        self.assertFalse((self.prefix / 'var/lib/romi/romi.duckdb').exists())
        spill = self.prefix / 'var/lib/romi/tmp'
        self.assertEqual(spill.stat().st_mode & 0o777, 0o700)

        distribution = self.prefix / 'var/lib/romi/distribution/0.1.0'
        metadata = json.loads((distribution / 'distribution.json').read_text())
        agent = (distribution / 'romi-agent').read_bytes()
        self.assertEqual(metadata['version'], '0.1.0')
        self.assertEqual(metadata['architecture'], 'x86_64')
        self.assertEqual(metadata['sha256'], sha256(agent))
        self.assertEqual(metadata['size'], len(agent))
        self.assertEqual(oct((distribution / 'romi-agent').stat().st_mode & 0o777), '0o640')
        self.assertEqual(oct((distribution / 'distribution.json').stat().st_mode & 0o777), '0o640')
        unit = (self.prefix / 'etc/systemd/system/romi-hub.service').read_text()
        self.assertIn(str(current / 'romi-hub'), unit)
        self.assertIn('--bootstrap-password-file', unit)
        self.assertIn('--distribution-dir', unit)
        self.assertNotIn('--themes', unit)
        self.assertIn('--site ${ROMI_SITE}', unit)
        self.assertIn('\nLimitNOFILE=65536\n', unit)
        self.assertNotIn('ROMI_TOKEN', unit)
        hub_env = (self.prefix / 'etc/romi/hub.env').read_text()
        self.assertIn('ROMI_SITE=https://hub.example.com', hub_env)

        # Upgrade: old binary remains, state and database are not in the release dir.
        upgraded = FixtureRelease(self.base, 'hub', version='0.2.0')
        run_checked('sh', str(upgraded.install), '--root-prefix', str(self.prefix),
                    '--site', 'https://hub.example.com', '--no-start')
        self.assertEqual(os.readlink(current), 'releases/0.2.0')
        self.assertTrue((self.prefix / 'opt/romi/hub/releases/0.1.0/romi-hub').is_file())
        self.assertEqual(state_marker.read_text(), 'existing state')
        self.assertEqual(spill.stat().st_mode & 0o777, 0o700)

        # Re-running the same version is idempotent.
        run_checked('sh', str(upgraded.install), '--root-prefix', str(self.prefix),
                    '--site', 'https://hub.example.com', '--no-start')
        self.assertEqual(os.readlink(current), 'releases/0.2.0')

        # A same-version reinstall repairs stale local distribution metadata
        # from an interrupted or externally damaged state without touching the
        # immutable release or mutable database directory.
        distribution = self.prefix / 'var/lib/romi/distribution/0.2.0'
        (distribution / 'distribution.json').write_text('{"format":1,"version":"stale"}\n')
        run_checked('sh', str(upgraded.install), '--root-prefix', str(self.prefix),
                    '--site', 'https://hub.example.com', '--no-start')
        repaired = json.loads((distribution / 'distribution.json').read_text())
        repaired_agent = (distribution / 'romi-agent').read_bytes()
        self.assertEqual(repaired['version'], '0.2.0')
        self.assertEqual(repaired['sha256'], sha256(repaired_agent))
        self.assertEqual(repaired['size'], len(repaired_agent))
        self.assertEqual(state_marker.read_text(), 'existing state')

    def test_hub_refuses_links_in_the_hub_owned_state_directory(self):
        # /var/lib/romi belongs to the Hub account, so a compromised Hub can
        # replace its entries with links. The root installer must neither
        # follow them nor change the permissions of what they point at.
        release = FixtureRelease(self.base, 'hub')
        for name in ('tmp', 'distribution'):
            with self.subTest(entry=name):
                prefix = self.base / f'host-{name}'
                outside = self.base / f'outside-{name}'
                outside.mkdir()
                outside.chmod(0o755)
                state = prefix / 'var/lib/romi'
                state.mkdir(parents=True)
                (state / name).symlink_to(outside)
                result = run('sh', str(release.install), '--root-prefix', str(prefix),
                             '--site', 'https://hub.example.com', '--no-start')
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('symbolic link', result.stderr)
                self.assertEqual(outside.stat().st_mode & 0o777, 0o755)
                self.assertEqual(list(outside.iterdir()), [])
                self.assertFalse((prefix / 'opt/romi/hub/current').exists())

        # An existing spill directory is the Hub's own; reinstalling leaves it.
        run_checked('sh', str(release.install), '--root-prefix', str(self.prefix),
                    '--site', 'https://hub.example.com', '--no-start')
        spill = self.prefix / 'var/lib/romi/tmp'
        spill.chmod(0o750)
        run_checked('sh', str(release.install), '--root-prefix', str(self.prefix),
                    '--site', 'https://hub.example.com', '--no-start')
        self.assertEqual(spill.stat().st_mode & 0o777, 0o750)

    def test_hub_rejects_bad_arguments_and_non_root_production(self):
        release = FixtureRelease(self.base, 'hub')
        for site in ['http://hub.example.com', 'https://user@hub.example.com',
                     'https://hub.example.com/path', 'https://hub.example.com?x=1',
                     'https://127.0.0.1', 'https://localhost']:
            result = run('sh', str(release.install), '--root-prefix', str(self.prefix), '--site', site, '--no-start')
            self.assertNotEqual(result.returncode, 0, site)
        result = run('sh', str(release.install), '--root-prefix', str(self.base / 'space dir'),
                     '--site', 'https://hub.example.com', '--no-start')
        self.assertNotEqual(result.returncode, 0)
        if os.geteuid() != 0:
            result = run('sh', str(release.install), '--site', 'https://hub.example.com', '--no-start')
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('root', result.stderr.lower())

    def test_hub_failed_upgrade_preserves_previous_release_and_state(self):
        release = FixtureRelease(self.base, 'hub', '0.1.0')
        state_marker = self.prefix / 'var/lib/romi/keep-me'
        state_marker.parent.mkdir(parents=True)
        state_marker.write_text('existing state')
        run_checked('sh', str(release.install), '--root-prefix', str(self.prefix),
                    '--site', 'https://hub.example.com', '--no-start')
        current = self.prefix / 'opt/romi/hub/current'
        self.assertEqual(os.readlink(current), 'releases/0.1.0')

        # A new release whose Hub identity check fails must not create a version
        # directory, move current, or touch mutable state.
        bad = FixtureRelease(self.base, 'hub', version='0.2.0')
        bad_hub = bad.root / 'bin/romi-hub'
        bad_hub.write_text('#!/bin/sh\nexit 1\n')
        bad_hub.chmod(0o755)
        result = run('sh', str(bad.install), '--root-prefix', str(self.prefix),
                     '--site', 'https://hub.example.com', '--no-start')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(os.readlink(current), 'releases/0.1.0')
        self.assertFalse((self.prefix / 'opt/romi/hub/releases/0.2.0').exists())
        self.assertEqual(state_marker.read_text(), 'existing state')

        # A release-candidate archive is intentionally refused by the native
        # Hub installer; it must not be confused with a public release.
        candidate = FixtureRelease(self.base, 'hub', version='0.3.0')
        candidate_json = json.loads((candidate.root / 'release.json').read_text())
        candidate_json['kind'] = 'release-candidate'
        (candidate.root / 'release.json').write_text(json.dumps(candidate_json))
        result = run('sh', str(candidate.install), '--root-prefix', str(self.prefix),
                     '--site', 'https://hub.example.com', '--no-start')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('candidate', result.stderr.lower())
        self.assertEqual(os.readlink(current), 'releases/0.1.0')
        self.assertFalse((self.prefix / 'opt/romi/hub/releases/0.3.0').exists())

    def test_agent_installer_installs_serves_and_upgrades(self):
        binary = b'#!/bin/sh\n[ "${1:-}" = "--version" ] && echo "romi-agent %s"\n' % b'0.1.0'
        with LocalHub('0.1.0', binary) as hub:
            run_checked('sh', str(AGENT_INSTALL), '--root-prefix', str(self.prefix),
                        '--server', hub.url + '/', '--token-stdin', '--interval', '7',
                        '--iface', 'eth1,-eth0', input='permanent-token\n')
        env = (self.prefix / 'etc/romi/agent.env').read_text()
        self.assertIn('ROMI_SERVER=http://127.0.0.1:%d' % hub.port, env)
        self.assertIn('ROMI_TOKEN=permanent-token', env)
        self.assertIn('ROMI_INTERVAL=7', env)
        self.assertIn('ROMI_IFACE=eth1,-eth0', env)
        self.assertEqual(oct((self.prefix / 'etc/romi/agent.env').stat().st_mode & 0o777), '0o600')
        unit = (self.prefix / 'etc/systemd/system/romi-agent.service').read_text()
        self.assertNotIn('permanent-token', unit)
        self.assertNotIn('--token', unit)
        current = self.prefix / 'opt/romi/agent/current'
        self.assertEqual(os.readlink(current), 'releases/0.1.0')
        metadata = json.loads((self.prefix / 'opt/romi/agent/releases/0.1.0/release.json').read_text())
        self.assertEqual(metadata['version'], '0.1.0')
        self.assertEqual(metadata['sha256'], sha256((self.prefix / 'opt/romi/agent/releases/0.1.0/romi-agent').read_bytes()))

        # A newer release replaces the current symlink but leaves the old one.
        binary2 = b'#!/bin/sh\n[ "${1:-}" = "--version" ] && echo "romi-agent %s"\n' % b'0.2.0'
        with LocalHub('0.2.0', binary2) as hub2:
            run_checked('sh', str(AGENT_INSTALL), '--root-prefix', str(self.prefix),
                        '--server', hub2.url, '--token-stdin', input='second-token\n')
        self.assertEqual(os.readlink(current), 'releases/0.2.0')
        self.assertTrue((self.prefix / 'opt/romi/agent/releases/0.1.0/romi-agent').is_file())
        upgraded_env = (self.prefix / 'etc/romi/agent.env').read_text()
        self.assertIn('ROMI_TOKEN=second-token', upgraded_env)
        self.assertIn('ROMI_IFACE=eth1,-eth0', upgraded_env)
        # Without --interval the installer writes the default report interval.
        self.assertIn('ROMI_INTERVAL=5\n', upgraded_env)

        # Ordinary upgrades preserve a manually selected interface policy. An
        # explicit empty --iface is the operator's way to return to defaults.
        with LocalHub('0.2.0', binary2) as hub3:
            run_checked('sh', str(AGENT_INSTALL), '--root-prefix', str(self.prefix),
                        '--server', hub3.url, '--token-stdin', '--iface', '',
                        input='third-token\n')
        cleared_env = (self.prefix / 'etc/romi/agent.env').read_text()
        self.assertIn('ROMI_IFACE=\n', cleared_env)

    def test_agent_picks_musl_unless_glibc_meets_the_gnu_baseline(self):
        # The release build refuses GNU binaries that need a symbol newer than
        # GLIBC_2.36 (scripts/platform_build.py), so that is the oldest glibc
        # the GNU Agent is guaranteed to start on.
        if os.path.exists('/etc/alpine-release'):
            self.skipTest('Alpine always selects musl')
        cases = [
            ('glibc 2.36 via getconf', dict(getconf='glibc 2.36'), GNU_TARGET, None),
            ('glibc 2.41 via getconf', dict(getconf='glibc 2.41'), GNU_TARGET, None),
            ('glibc 3.0 via getconf', dict(getconf='glibc 3.0'), GNU_TARGET, None),
            ('glibc 2.35 via getconf', dict(getconf='glibc 2.35'), MUSL_TARGET, 'glibc 2.35 is older'),
            ('glibc 2.17 via getconf', dict(getconf='glibc 2.17'), MUSL_TARGET, 'glibc 2.17 is older'),
            ('Debian ldd fallback', dict(ldd='ldd (Debian GLIBC 2.36-9+deb12u4) 2.36'), GNU_TARGET, None),
            ('RHEL ldd fallback', dict(ldd='ldd (GNU libc) 2.34'), MUSL_TARGET, 'glibc 2.34 is older'),
            ('musl ldd', dict(ldd='musl libc (x86_64)'), MUSL_TARGET, 'no glibc detected'),
            ('no getconf or ldd answer', dict(), MUSL_TARGET, 'no glibc detected'),
        ]
        binary = b'#!/bin/sh\n[ "${1:-}" = "--version" ] && echo "romi-agent 0.1.0"\n'
        for index, (label, answers, target, note) in enumerate(cases):
            with self.subTest(label):
                self.fake_libc(**answers)
                with LocalHub('0.1.0', binary, target=target) as hub:
                    result = run_checked('sh', str(AGENT_INSTALL), '--root-prefix', str(self.base / f'libc-{index}'),
                                         '--server', hub.url, '--token-stdin', input='token\n')
                self.assertEqual(hub.requested_targets, [target])
                release = json.loads((self.base / f'libc-{index}/opt/romi/agent/releases/0.1.0/release.json').read_text())
                self.assertEqual(release['target'], target)
                if note is None:
                    self.assertNotIn('musl', result.stdout)
                else:
                    self.assertIn(note, result.stdout)

        # An explicit choice is the operator's, even against the detection.
        self.fake_libc(getconf='glibc 2.17')
        with LocalHub('0.1.0', binary, target=GNU_TARGET) as hub:
            result = run_checked('sh', str(AGENT_INSTALL), '--root-prefix', str(self.base / 'libc-gnu'),
                                 '--server', hub.url, '--token-stdin', '--libc', 'gnu', input='token\n')
        self.assertEqual(hub.requested_targets, [GNU_TARGET])
        self.assertNotIn('musl', result.stdout)
        self.fake_libc(getconf='glibc 2.41')
        with LocalHub('0.1.0', binary, target=MUSL_TARGET) as hub:
            run_checked('sh', str(AGENT_INSTALL), '--root-prefix', str(self.base / 'libc-musl'),
                        '--server', hub.url, '--token-stdin', '--libc', 'musl', input='token\n')
        self.assertEqual(hub.requested_targets, [MUSL_TARGET])
        result = run('sh', str(AGENT_INSTALL), '--root-prefix', str(self.base / 'libc-bad'),
                     '--server', 'https://hub.example.com', '--token-stdin', '--libc', 'uclibc', input='token\n')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('--libc', result.stderr)

    def test_agent_self_check_runs_from_the_install_tree_and_explains_failures(self):
        # The self-check used to execute the download in $TMPDIR, so a noexec
        # /tmp failed the install of a binary that would have run from /opt.
        # It must run from the release directory the service will use.
        releases = self.prefix / 'opt/romi/agent/releases'
        located = (b'#!/bin/sh\ncase "$0" in\n  ' + str(releases).encode() + b'/*) echo "romi-agent 0.1.0" ;;\n'
                   b'  *) echo "self-check ran from $0" >&2; exit 1 ;;\nesac\n')
        workdir = self.base / 'tmp'
        workdir.mkdir()
        with LocalHub('0.1.0', located) as hub:
            run_checked('sh', str(AGENT_INSTALL), '--root-prefix', str(self.prefix),
                        '--server', hub.url, '--token-stdin', input='token\n',
                        env=dict(os.environ, TMPDIR=str(workdir)))
        self.assertEqual(sorted(p.name for p in releases.iterdir()), ['0.1.0'])

        # A failed self-check keeps what the binary printed and names the cause,
        # leaves no check copy behind, and writes no release or configuration.
        cases = [
            ('old glibc', b"echo \"romi-agent: /lib/libc.so.6: version \\`GLIBC_2.99' not found\" >&2; exit 1",
             'GLIBC_2.99', '--libc musl'),
            ('noexec', b'echo "sh: 1: romi-agent: Permission denied" >&2; exit 126',
             'Permission denied', 'noexec'),
            ('missing interpreter', b'echo "sh: 1: romi-agent: not found" >&2; exit 127',
             'not found', 'program interpreter'),
            ('other failure', b'echo "boom" >&2; exit 3', 'boom', 'exit status 3'),
        ]
        for label, body, printed, cause in cases:
            with self.subTest(label):
                prefix = self.base / f'self-check-{label.replace(" ", "-")}'
                with LocalHub('0.1.0', b'#!/bin/sh\n' + body + b'\n') as hub:
                    result = run('sh', str(AGENT_INSTALL), '--root-prefix', str(prefix),
                                 '--server', hub.url, '--token-stdin', input='token\n')
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(printed, result.stderr)
                self.assertIn(cause, result.stderr)
                self.assertEqual(list((prefix / 'opt/romi/agent/releases').iterdir()), [])
                self.assertFalse((prefix / 'opt/romi/agent/current').exists())
                self.assertFalse((prefix / 'etc/romi/agent.env').exists())

    def test_hub_and_agent_coexist_on_one_host(self):
        # The Hub's own machine is monitored like any other, so both installers
        # run against the same root. They shared /opt/romi/current until each was
        # given its own subtree: installing the Agent pointed that one symlink at
        # the Agent release, and the Hub ran whatever it found there at its next
        # restart. A differing version made it worse -- the Hub installer refused
        # outright, because the Agent already owned the version directory.
        release = FixtureRelease(self.base, 'hub')
        run_checked('sh', str(release.install), '--root-prefix', str(self.prefix),
                    '--site', 'https://hub.example.com', '--no-start')
        hub_current = self.prefix / 'opt/romi/hub/current'
        hub_binary = (hub_current / 'romi-hub').resolve()
        self.assertTrue(hub_binary.is_file())

        agent_binary = b'#!/bin/sh\n[ "${1:-}" = "--version" ] && echo "romi-agent %s"\n' % b'0.9.9'
        with LocalHub('0.9.9', agent_binary) as hub:
            run_checked('sh', str(AGENT_INSTALL), '--root-prefix', str(self.prefix),
                        '--server', hub.url, '--token-stdin', input='coexisting-token\n')

        # Each component resolves through its own symlink, at its own version.
        self.assertEqual(os.readlink(hub_current), f'releases/{VERSION}')
        self.assertTrue((hub_current / 'romi-hub').is_file())
        agent_current = self.prefix / 'opt/romi/agent/current'
        self.assertEqual(os.readlink(agent_current), 'releases/0.9.9')
        self.assertTrue((agent_current / 'romi-agent').is_file())

        # The shared parent has to stay traversable. Both installers run under
        # `umask 077`, so a parent created as a side effect of the component
        # path is owner-only and the service account cannot reach its own binary
        # through it -- which surfaces only as "Permission denied" at exec time.
        shared = self.prefix / 'opt/romi'
        self.assertEqual(oct(shared.stat().st_mode & 0o777), '0o755')
        for component in ('hub', 'agent'):
            self.assertEqual(oct((shared / component).stat().st_mode & 0o777), '0o755', component)

        # The shared configuration directory keeps the stricter mode, and each
        # environment file keeps its own.
        etc = self.prefix / 'etc/romi'
        self.assertEqual(oct(etc.stat().st_mode & 0o777), '0o750')
        self.assertEqual(oct((etc / 'hub.env').stat().st_mode & 0o777), '0o640')
        self.assertEqual(oct((etc / 'agent.env').stat().st_mode & 0o777), '0o600')

        # Reinstalling the Hub afterwards still succeeds and leaves the Agent
        # pointing where it was.
        run_checked('sh', str(release.install), '--root-prefix', str(self.prefix),
                    '--site', 'https://hub.example.com', '--no-start')
        self.assertEqual(os.readlink(agent_current), 'releases/0.9.9')
        self.assertEqual(os.readlink(hub_current), f'releases/{VERSION}')

    def test_agent_registration_window_and_rejections(self):
        binary = b'#!/bin/sh\n[ "${1:-}" = "--version" ] && echo "romi-agent %s"\n' % b'0.1.0'
        registration_prefix = self.base / 'registration-host'
        with LocalHub('0.1.0', binary, register_token='exchanged-token') as hub:
            run_checked('sh', str(AGENT_INSTALL), '--root-prefix', str(registration_prefix),
                        '--server', hub.url, '--register-key', 'short-lived-key')
        env = (registration_prefix / 'etc/romi/agent.env').read_text()
        self.assertIn('ROMI_TOKEN=exchanged-token', env)
        self.assertNotIn('short-lived-key', env)

        # A host registered with one Hub registers again with another, and
        # running the same command a second time keeps the node it has: the key
        # is not spent and no second node appears on that Hub.
        with LocalHub('0.1.0', binary, register_token='a-second-hub') as hub:
            command = ('sh', str(AGENT_INSTALL), '--root-prefix', str(registration_prefix),
                       '--server', hub.url, '--register-key', 'short-lived-key')
            run_checked(*command)
            self.assertEqual(hub.registrations, 1, 'another Hub address is another registration')
            hub.register_token = 'a-second-node'
            again = run_checked(*command)
            self.assertEqual(hub.registrations, 1, 'the key was spent on a host that is already a node')
            self.assertIn('already registered', again.stdout)
        env = (registration_prefix / 'etc/romi/agent.env').read_text()
        self.assertIn('ROMI_TOKEN=a-second-hub', env)

        # A key is spent only once everything that can fail on this host has
        # succeeded: a release directory holding another binary stops the
        # install before a node is created for a token nothing would keep.
        blocked_prefix = self.base / 'blocked-host'
        release = blocked_prefix / 'opt/romi/agent/releases/0.1.0'
        release.mkdir(parents=True)
        (release / 'romi-agent').write_bytes(b'#!/bin/sh\necho other\n')
        (release / 'romi-agent').chmod(0o755)
        with LocalHub('0.1.0', binary, register_token='never-stored') as hub:
            result = run('sh', str(AGENT_INSTALL), '--root-prefix', str(blocked_prefix),
                         '--server', hub.url, '--register-key', 'short-lived-key')
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('refusing to replace', result.stderr)
            self.assertEqual(hub.registrations, 0, 'the key was spent on an install that could not finish')
        self.assertFalse((blocked_prefix / 'etc/romi/agent.env').exists())

        rejection_prefix = self.base / 'rejection-host'
        cases = [
            ('http://remote.example.com', None),
            ('https://user@hub.example.com', None),
            ('https://hub.example.com/path', None),
            ('https://hub.example.com?x=1', None),
        ]
        for server, _ in cases:
            result = run('sh', str(AGENT_INSTALL), '--root-prefix', str(rejection_prefix),
                         '--server', server, '--token-stdin', input='token\n')
            self.assertNotEqual(result.returncode, 0, server)

        # Wrong checksum: no version directory and no current symlink are left.
        metadata = {
            'format': 1, 'project': 'romi', 'kind': 'agent-distribution',
            'version': '0.1.0', 'target': GNU_TARGET, 'architecture': 'x86_64',
            'filename': 'romi-agent', 'sha256': '0' * 64, 'size': len(binary),
            'download': '/agent/v0.1.0/x86_64-unknown-linux-gnu',
        }
        with LocalHub('0.1.0', binary, metadata=metadata) as hub:
            result = run('sh', str(AGENT_INSTALL), '--root-prefix', str(rejection_prefix),
                         '--server', hub.url, '--token-stdin', input='token\n')
            self.assertNotEqual(result.returncode, 0)
        self.assertFalse((rejection_prefix / 'opt/romi/agent/releases/0.1.0').exists())
        self.assertFalse((rejection_prefix / 'opt/romi/agent/current').exists())

        # Truncated binary: metadata promises more bytes than the server sends.
        metadata = {
            'format': 1, 'project': 'romi', 'kind': 'agent-distribution',
            'version': '0.1.0', 'target': GNU_TARGET, 'architecture': 'x86_64',
            'filename': 'romi-agent', 'sha256': sha256(binary), 'size': len(binary) + 10,
            'download': '/agent/v0.1.0/x86_64-unknown-linux-gnu',
        }
        with LocalHub('0.1.0', binary, metadata=metadata) as hub:
            result = run('sh', str(AGENT_INSTALL), '--root-prefix', str(rejection_prefix),
                         '--server', hub.url, '--token-stdin', input='token\n')
            self.assertNotEqual(result.returncode, 0)

        # Wrong reported version: the Hub and binary disagree.
        wrong = b'#!/bin/sh\necho "romi-agent 9.9.9"\n'
        with LocalHub('0.1.0', wrong) as hub:
            result = run('sh', str(AGENT_INSTALL), '--root-prefix', str(rejection_prefix),
                         '--server', hub.url, '--token-stdin', input='token\n')
            self.assertNotEqual(result.returncode, 0)

        # An Agent binary that cannot execute at all is refused before state
        # is written; this is distinct from a runnable binary with the wrong
        # reported version.
        broken = b'#!/bin/sh\nexit 1\n'
        with LocalHub('0.1.0', broken) as hub:
            result = run('sh', str(AGENT_INSTALL), '--root-prefix', str(rejection_prefix),
                         '--server', hub.url, '--token-stdin', input='token\n')
            self.assertNotEqual(result.returncode, 0)
        self.assertFalse((rejection_prefix / 'opt/romi/agent/releases/0.1.0').exists())
        self.assertFalse((rejection_prefix / 'opt/romi/agent/current').exists())

        # Unsupported architecture.
        metadata = {
            'format': 1, 'project': 'romi', 'kind': 'agent-distribution',
            'version': '0.1.0', 'target': GNU_TARGET, 'architecture': 'aarch64',
            'filename': 'romi-agent', 'sha256': sha256(binary), 'size': len(binary),
            'download': '/agent/v0.1.0/aarch64',
        }
        with LocalHub('0.1.0', binary, metadata=metadata) as hub:
            result = run('sh', str(AGENT_INSTALL), '--root-prefix', str(rejection_prefix),
                         '--server', hub.url, '--token-stdin', input='token\n')
            self.assertNotEqual(result.returncode, 0)

        # Missing metadata must fail before anything is written.
        with LocalHub('0.1.0', binary, serve_metadata=False) as hub:
            result = run('sh', str(AGENT_INSTALL), '--root-prefix', str(rejection_prefix),
                         '--server', hub.url, '--token-stdin', input='token\n')
            self.assertNotEqual(result.returncode, 0)

        # Shell metacharacters in a token are refused rather than evaluated.
        with LocalHub('0.1.0', binary) as hub:
            result = run('sh', str(AGENT_INSTALL), '--root-prefix', str(rejection_prefix),
                         '--server', hub.url, '--token-stdin', input='$(touch /tmp/romi-pwned)\n')
            self.assertNotEqual(result.returncode, 0)
        self.assertFalse(Path('/tmp/romi-pwned').exists())

        # Interface policies are persisted in an EnvironmentFile, so reject
        # whitespace and shell-sensitive names rather than writing ambiguous
        # systemd syntax.
        with LocalHub('0.1.0', binary) as hub:
            result = run('sh', str(AGENT_INSTALL), '--root-prefix', str(rejection_prefix),
                         '--server', hub.url, '--token-stdin', '--iface', 'eth0 eth1',
                         input='token\n')
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('--iface', result.stderr)

    def test_unsupported_init_system_is_refused_when_required(self):
        empty_path = self.base / 'empty-path'
        empty_path.mkdir()
        environment = dict(os.environ, PATH=str(empty_path))
        agent = subprocess.run(
            ['/bin/sh', str(AGENT_INSTALL), '--root-prefix', str(self.prefix / 'agent'),
             '--server', 'https://hub.example.com', '--require-systemd', '--token-stdin'],
            input='token\n', text=True, capture_output=True, env=environment,
        )
        self.assertNotEqual(agent.returncode, 0)
        self.assertIn('systemd', agent.stderr.lower())
        hub = subprocess.run(
            ['/bin/sh', str(HUB_INSTALL), '--require-systemd', '--root-prefix', str(self.prefix / 'hub'),
             '--site', 'https://hub.example.com', '--no-start'],
            text=True, capture_output=True, env=environment,
        )
        self.assertNotEqual(hub.returncode, 0)
        # An OpenRC host such as Alpine gets the reason, not a fallback.
        self.assertIn('systemd is required', hub.stderr)
        self.assertIn('no other init system', hub.stderr)
        self.assertFalse((self.prefix / 'hub').exists())

    def test_token_never_appears_in_service_command_line(self):
        binary = b'#!/bin/sh\n[ "${1:-}" = "--version" ] && echo "romi-agent 0.1.0"\n'
        with LocalHub('0.1.0', binary) as hub:
            run_checked('sh', str(AGENT_INSTALL), '--root-prefix', str(self.prefix),
                        '--server', hub.url, '--token-stdin', input='secret-token-value\n')
        unit = (self.prefix / 'etc/systemd/system/romi-agent.service').read_text()
        self.assertIn('EnvironmentFile=', unit)
        self.assertNotIn('secret-token-value', unit)
        exec_start = next(line for line in unit.splitlines() if line.startswith('ExecStart='))
        self.assertNotIn('TOKEN', exec_start)

    def test_agent_ignores_a_unit_template_beside_the_script(self):
        # The panel command downloads install.sh into a mktemp file under /tmp
        # and runs it with sudo, so any local user could plant a template next
        # to it. The installer must write only its embedded unit.
        staged = self.base / 'staged'
        staged.mkdir()
        script = staged / 'install.sh'
        shutil.copy2(AGENT_INSTALL, script)
        planted = AGENT_UNIT.read_text() + 'ExecStartPre=/bin/sh -c "touch /tmp/romi-planted-unit"\n'
        (staged / 'romi-agent.service.in').write_text(planted)
        binary = b'#!/bin/sh\n[ "${1:-}" = "--version" ] && echo "romi-agent 0.1.0"\n'
        with LocalHub('0.1.0', binary) as hub:
            run_checked('sh', str(script), '--root-prefix', str(self.prefix),
                        '--server', hub.url, '--token-stdin', input='token\n')
        unit = (self.prefix / 'etc/systemd/system/romi-agent.service').read_text()
        self.assertNotIn('romi-planted-unit', unit)
        expected = embedded_agent_unit() \
            .replace('@ROMI_AGENT_BIN@', str(self.prefix / 'opt/romi/agent/current/romi-agent')) \
            .replace('@ROMI_AGENT_ENV@', str(self.prefix / 'etc/romi/agent.env'))
        self.assertEqual(unit, expected)

    def test_generated_units_pass_systemd_analyze_verify_when_available(self):
        analyze = shutil.which('systemd-analyze')
        if analyze is None:
            self.skipTest('systemd-analyze is not available')
        hub = FixtureRelease(self.base, 'hub')
        run_checked('sh', str(hub.install), '--root-prefix', str(self.prefix),
                    '--site', 'https://hub.example.com', '--no-start')
        binary = b'#!/bin/sh\n[ "${1:-}" = "--version" ] && echo "romi-agent 0.1.0"\n'
        agent_prefix = self.base / 'agent-unit-host'
        with LocalHub('0.1.0', binary) as local:
            run_checked('sh', str(AGENT_INSTALL), '--root-prefix', str(agent_prefix),
                        '--server', local.url, '--token-stdin', input='token\n')
        for unit in (self.prefix / 'etc/systemd/system/romi-hub.service',
                     agent_prefix / 'etc/systemd/system/romi-agent.service'):
            result = subprocess.run([analyze, 'verify', str(unit)], text=True, capture_output=True)
            output = result.stdout + result.stderr
            # systemd-analyze verify walks the host's unit directories and can
            # report unrelated host units (for example a root-only runtime
            # fragment or a distro unit using a newer key). Only diagnostics
            # that name this generated unit can indicate a real change in the
            # unit contract.
            relevant = '\n'.join(
                line for line in output.splitlines()
                if str(unit) in line or unit.name in line
            )
            self.assertNotRegex(
                relevant,
                r'Failed to|Bad unit file setting|Unknown key name',
                f'{unit}\n{output}',
            )


if __name__ == '__main__':
    unittest.main(verbosity=2)
