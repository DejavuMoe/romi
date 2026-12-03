#!/usr/bin/env python3
"""Real OpenRC Agent lifecycle against the GNU Hub, in a disposable Alpine container.

The Hub needs glibc, so it runs on the runner host: its release is
staged by deploy/hub/install.sh exactly as installed, with the musl Agent
bundled for distribution. The Agent installer inside a host-network Alpine
container fetches that musl Agent from the Hub and installs it under OpenRC;
the check covers reporting, same-version reinstall, restart and stop. TLS and
systemd are covered separately by the systemd/Nginx rehearsal.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

from platform_build import IMAGES

ROOT = Path(__file__).resolve().parents[1]
SITE_HOST = 'romi.platform.test'


def run(*args, timeout=90, **kwargs):
    return subprocess.run(list(map(str, args)), check=True, timeout=timeout, **kwargs)


def wait(predicate, what):
    deadline = time.monotonic() + 40
    last = None
    while time.monotonic() < deadline:
        try:
            if result := predicate():
                return result
        except (OSError, ValueError) as error:
            last = error
        time.sleep(0.25)
    raise RuntimeError(f'OpenRC acceptance timed out waiting for {what}: {last}')


class Client:
    """Loopback requests carrying the trusted-proxy headers of the Hub's site."""

    def __init__(self, base, cookie=''):
        self.base = base
        self.cookie = cookie
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def open(self, path, data=None):
        headers = {'Host': SITE_HOST, 'X-Forwarded-Proto': 'https'}
        if self.cookie:
            headers['Cookie'] = self.cookie
        if data is not None:
            headers['Content-Type'] = 'application/json'
        return self.opener.open(urllib.request.Request(
            self.base + path, headers=headers,
            data=None if data is None else json.dumps(data).encode()), timeout=5)

    def nodes(self):
        with self.open('/api/nodes') as response:
            return json.load(response)['nodes']


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def host(gnu, musl):
    """Stage and start the GNU Hub, then run the Agent half in Alpine."""
    metadata = json.loads((musl / 'build.json').read_text())
    target = metadata['target']
    arch = target.split('-')[0]
    if not target.endswith('-musl') or platform.machine() != arch:
        raise SystemExit(f'{target}: needs the musl Agent build of this runner CPU')
    agent_sha = metadata['binaries']['romi-agent']
    if sha(musl / 'romi-agent') != agent_sha:
        raise SystemExit('musl Agent digest does not match its build record')
    version = (ROOT / 'VERSION').read_text().strip()
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    hub = None
    with tempfile.TemporaryDirectory(prefix='romi-openrc-') as directory:
        work = Path(directory)
        release = work / 'release'
        (release / 'bin').mkdir(parents=True)
        for name in ('romi-hub', 'romi-agent'):
            shutil.copy2(gnu / name, release / 'bin' / name)
        bundled = release / 'agents' / target / 'romi-agent'
        bundled.parent.mkdir(parents=True)
        shutil.copy2(musl / 'romi-agent', bundled)
        shutil.copytree(ROOT / 'deploy/hub', release / 'deploy/hub')
        (release / 'VERSION').write_text(version + '\n')
        (release / 'release.json').write_text(json.dumps(dict(
            format=1, project='romi', kind='public-release', component='hub', version=version,
            target=arch + '-unknown-linux-gnu')))
        prefix = work / 'host'
        run('sh', release / 'deploy/hub/install.sh', '--root-prefix', prefix,
            '--site', 'https://' + SITE_HOST, '--port', port)
        state = prefix / 'var/lib/romi'
        distribution = state / 'distribution' / version
        assert sha(distribution / target / 'romi-agent') == agent_sha
        log = (work / 'hub.log').open('w+')
        try:
            hub = subprocess.Popen([
                str(prefix / 'opt/romi/hub/current/romi-hub'), '--listen', f'127.0.0.1:{port}',
                '--db', str(state / 'romi.duckdb'), '--db-temp', str(state / 'tmp'),
                '--bootstrap-password-file', str(state / 'bootstrap-password'),
                '--distribution-dir', str(distribution), '--site', 'https://' + SITE_HOST,
            ], stdout=log, stderr=log)
            client = Client(f'http://127.0.0.1:{port}')

            def healthy():
                if hub.poll() is not None:
                    raise RuntimeError('the Hub exited')
                with client.open('/healthz') as response:
                    return response.status == 200
            wait(healthy, 'the Hub')
            password = (state / 'bootstrap-password').read_text().strip()
            with client.open('/api/auth/login', {'username': 'admin', 'password': password}) as response:
                client.cookie = response.headers['Set-Cookie'].split(';', 1)[0]
            with client.open('/api/nodes', {'name': 'openrc-agent'}) as response:
                token = json.load(response)['token']
            image = 'romi-builder:' + target
            run('docker', 'build', '--build-arg', 'BUILD_IMAGE=mirror.gcr.io/library/rust@' + IMAGES[target],
                '--build-arg', 'LIBC=musl', '-t', image, ROOT / 'deploy/build', timeout=900)
            # Secrets travel on stdin, never in a container argument list.
            run('docker', 'run', '--rm', '-i', '--init', '--network=host',
                '-v', f'{ROOT}:/workspace:ro', '-w', '/workspace', image,
                'python3', 'scripts/openrc_rehearsal.py', '--inside',
                '--server', f'http://127.0.0.1:{port}', '--agent-sha256', agent_sha,
                input=json.dumps(dict(token=token, cookie=client.cookie)) + '\n', text=True, timeout=300)
            assert hub.poll() is None, 'the Hub exited during the Agent rehearsal'
        except BaseException:
            log.seek(0)
            print(log.read()[-8000:], file=sys.stderr)
            raise
        finally:
            if hub and hub.poll() is None:
                hub.terminate()
                hub.wait(timeout=20)
            log.close()
    print(f'PASS: {target} Agent served by the GNU Hub under real OpenRC')


def inside(server, agent_sha):
    """The Alpine half: install, reinstall, restart and stop the Agent."""
    if os.geteuid() != 0 or not Path('/.dockerenv').is_file() or not Path('/etc/alpine-release').is_file():
        raise SystemExit('requires a disposable root Alpine container')
    for path in ('/opt/romi', '/etc/romi', '/etc/init.d/romi-agent'):
        if Path(path).exists():
            raise SystemExit(f'refusing existing installation: {path}')
    secrets = json.loads(sys.stdin.readline())
    # The container already has networking. OpenRC supervises the service; it
    # must not try to configure the Docker-managed interface or host kernel.
    Path('/run/openrc').mkdir(exist_ok=True)
    Path('/run/openrc/softlevel').write_text('default\n')
    with Path('/etc/rc.conf').open('a') as config:
        config.write('\nrc_sys="docker"\nrc_provide="net"\n')
    client = Client(server, secrets['cookie'])

    def reporting():
        return any(n['online'] and n.get('metrics') for n in client.nodes())

    # No --libc: the installer must detect Alpine and ask the Hub for musl.
    install = ['sh', 'deploy/agent/install.sh', '--server', server, '--token-stdin', '--init', 'openrc']
    success = False
    try:
        run(*install, input=secrets['token'] + '\n', text=True)
        assert sha('/opt/romi/agent/current/romi-agent') == agent_sha, 'installed Agent is not the musl build'
        assert Path('/etc/romi/agent.env').stat().st_mode & 0o777 == 0o600
        wait(reporting, 'the Agent to report')
        run(*install, input=secrets['token'] + '\n', text=True)
        wait(reporting, 'the reinstalled Agent to report')
        run('rc-service', 'romi-agent', 'restart')
        wait(reporting, 'the restarted Agent to report')
        assert len(client.nodes()) == 1
        success = True
    finally:
        try:
            result = subprocess.run(['rc-service', 'romi-agent', 'stop'], check=False, timeout=25,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if success and result.returncode:
                raise RuntimeError('romi-agent failed to stop')
        except subprocess.TimeoutExpired:
            if success:
                raise
            print('WARN: bounded cleanup timed out for romi-agent')
    print('PASS: real OpenRC Agent install, reinstall, restart and stop')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--gnu', type=Path, help='verified GNU build directory (Hub and Agent)')
    parser.add_argument('--musl', type=Path, help='verified musl build directory (Agent and build.json)')
    parser.add_argument('--inside', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--server', help=argparse.SUPPRESS)
    parser.add_argument('--agent-sha256', help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.inside:
        inside(args.server, args.agent_sha256)
    elif args.gnu and args.musl:
        host(args.gnu.resolve(), args.musl.resolve())
    else:
        parser.error('--gnu and --musl are required')
