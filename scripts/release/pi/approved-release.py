"""Approval-aware Pi release command. Install/arm only after an authorized rehearsal."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

HERE = Path(__file__).resolve().parent
UTILITY = HERE / 'release.py'
if not UTILITY.exists():
    UTILITY = HERE.parent / 'release.py'
SPEC = importlib.util.spec_from_file_location('release_candidate', UTILITY)
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)
require = release.require


def approval_title(request):
    return 'promote candidate ' + request['candidate_sha256'] + ' from ' + str(request['candidate_run_id']) + '/' + str(request['candidate_artifact_id'])


def verify_authorization(request):
    release.keys(request, ('schema_version', 'run_id', 'run_attempt', 'workflow_sha',
                           'candidate_run_id', 'candidate_artifact_id', 'candidate_sha256'))
    require(type(request['schema_version']) is int and request['schema_version'] == 1, 'Unknown authorization schema')
    require(all(release.positive(request[name]) for name in ('run_id', 'run_attempt', 'candidate_run_id', 'candidate_artifact_id')), 'Invalid authorization identity')
    require(request['run_attempt'] == 1, 'Release reruns are forbidden; create a fresh workflow dispatch for a new approval')
    require(release.matches(release.SHA, request['workflow_sha']) and
            release.matches(release.HASH, request['candidate_sha256']), 'Invalid authorization hash')
    run = release.api('actions/runs/' + str(request['run_id']))
    require(run.get('id') == request['run_id'] and run.get('run_attempt') == request['run_attempt'], 'Run/attempt differs')
    require(run.get('head_sha') == request['workflow_sha'] and run.get('head_branch') == 'main' and
            run.get('path') == '.github/workflows/release-tested-qa.yml' and
            run.get('repository', {}).get('full_name') == release.REPOSITORY and
            run.get('event') == 'workflow_dispatch' and run.get('status') == 'in_progress' and
            run.get('conclusion') is None, 'Untrusted or inactive release workflow')
    require(run.get('display_title') == approval_title(request), 'Approval is bound to another candidate')
    environment = release.api('environments/production')
    rules = [rule for rule in environment.get('protection_rules', []) if rule.get('type') == 'required_reviewers']
    reviewers = [entry.get('reviewer', {}).get('login') for rule in rules for entry in rule.get('reviewers', [])]
    require('imantzio' in reviewers and environment.get('can_admins_bypass') is False, 'Production approval protection is missing or bypassable')
    require(environment.get('deployment_branch_policy', {}).get('custom_branch_policies') is True, 'Production ref protection is missing')
    policies = release.api('environments/production/deployment-branch-policies')['branch_policies']
    require(len(policies) == 1 and policies[0].get('name') == 'main' and policies[0].get('type') == 'branch', 'Production must accept only main')
    reviews = release.api('actions/runs/' + str(request['run_id']) + '/approvals')
    production = [review for review in reviews if any(e.get('name') == 'production' for e in review.get('environments', []))]
    require(any(review.get('state') == 'approved' and review.get('user', {}).get('login') == 'imantzio' for review in production), 'Production environment approval is missing')
    require(not any(review.get('state') == 'rejected' for review in production), 'Release was rejected; use a new reviewed run')


def atomic(path, data):
    fd, temporary = tempfile.mkstemp(prefix='.release-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            os.chmod(temporary, 0o600)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        if os.name != 'nt':
            directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


@contextmanager
def production_lock(state):
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (state / '.production.lock').open('a+b') as stream:
        if os.name == 'nt':
            import msvcrt
            if stream.tell() == 0:
                stream.write(b'0')
                stream.flush()
            stream.seek(0)
            msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            yield
        finally:
            if os.name == 'nt':
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(stream, fcntl.LOCK_UN)


def command(args, **kwargs):
    result = subprocess.run(args, stderr=subprocess.PIPE,
                            stdout=kwargs.pop('stdout', subprocess.PIPE), check=False, **kwargs)
    if result.returncode:
        raise RuntimeError('Command failed: ' + args[0] + ' (inspect the recorded phase; no automatic recovery)')
    return (result.stdout or b'').decode().strip()


class Engine:
    def __init__(self, common, commands=command, smoke=None):
        self.common, self.commands, self.smoke = common.resolve(), commands, smoke

    def helper(self, operation, *args):
        operations = {
            'read_paths': 'printf "%s\\n" "$ROOT" "$STATE" "$BACKUP_DIR" "$SOURCE_DIR"',
            'production_network': 'production_network',
            'verify_dump_on_staging': 'verify_dump_on_staging "$2"',
            'write_current_app_env': 'write_current_app_env "$2"',
            'set_release_image': 'set_release_image "$2" "$3"'
        }
        return self.commands(['bash', '-c', 'source "$1"; ' + operations[operation], operation, str(self.common), *map(str, args)])

    def compose(self, root, *args):
        return self.commands(['docker', 'compose', '--env-file', '.env.pi', '--env-file', 'config/releases.env',
                              '-f', 'compose.pi.yaml', *args], cwd=root)

    def inspect(self, value):
        return self.commands(['docker', 'inspect', 'smart-house-pi-ghostfolio', '--format', value])

    def others(self):
        rows = self.commands(['docker', 'ps', '-a', '--format', '{{json .}}'])
        return {row['Names']: row['ID'] for row in map(json.loads, rows.splitlines())
                if row['Names'] != 'smart-house-pi-ghostfolio'}

    def preflight(self, candidate, root, source, state):
        current_record = state / 'current.json'
        source_sha = release.read_json(current_record.read_bytes())['source_sha'] if current_record.exists() else self.commands(['git', '-c', 'safe.directory=' + str(source), '-C', str(source), 'rev-parse', 'production'])
        current = {'source_sha': source_sha, 'image': self.inspect('{{.Config.Image}}')}
        release.validate_current_production(candidate, current)
        require(self.inspect('{{.State.Health.Status}}') == 'healthy', 'Production must start healthy')
        for image in (current['image'], candidate['build']['image']):
            require(self.commands(['docker', 'image', 'inspect', image, '--format', '{{.Architecture}}']) == 'arm64', 'Required ARM64 image is unavailable')
        self.compose(root, 'config', '--quiet')
        return current

    def execute(self, candidate, authorization, apply=False):
        release.validate_candidate(candidate)
        release.check_hash(candidate, authorization['candidate_sha256'])
        paths = self.helper('read_paths').splitlines()
        require(len(paths) == 4 and all(Path(p).is_absolute() for p in paths), 'Invalid deployment paths')
        root, state, backups, source = map(lambda value: Path(value).resolve(), paths)
        require(state == root / 'deploy' / 'ghostfolio' / 'state' / 'production' or self.commands is not command, 'Unexpected production state directory')
        self.preflight(candidate, root, source, state)
        if not apply:
            return {'status': 'dry_run', 'candidate_sha256': authorization['candidate_sha256']}
        require(backups.is_dir() and shutil.disk_usage(backups).free >= 1024 ** 3, 'Backup directory missing or less than 1 GiB free')
        with production_lock(state):
            require(not (state / 'active.json').exists(), 'An unfinished release requires manual review')
            self.preflight(candidate, root, source, state)
            nonce = str(authorization['run_id']) + '-' + str(authorization['run_attempt'])
            # Keep the legacy recovery record filename shape; approval identity is deterministic.
            release_id = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + nonce.replace('-', '')
            # Explicit consumption survives failures before backup or migrations.
            consumed = state / ('authorization-' + nonce + '.json')
            require(not consumed.exists(), 'Authorization was already consumed')
            atomic(consumed, release.canonical(authorization))
            run = state / release_id
            run.mkdir(mode=0o700)
            dump = backups / ('production-before-' + release_id + '.dump')
            require(not dump.exists(), 'Backup filename already exists')
            def phase(value):
                atomic(run / 'status.txt', (value + '\n').encode())
                atomic(state / 'active.json', release.canonical({'id': release_id, 'phase': value}))
            atomic(run / 'approval.json', release.canonical(authorization))
            atomic(run / 'candidate.json', release.canonical(candidate))
            atomic(run / 'release-before.env', (root / 'config' / 'releases.env').read_bytes())
            for name, value in {'previous-image.txt': candidate['expected_production']['image'],
                                'candidate-image.txt': candidate['build']['image'],
                                'source-commit.txt': candidate['build']['source_sha'],
                                'production-backup-path.txt': str(dump)}.items():
                atomic(run / name, (value + '\n').encode())
            others = self.others()
            image = candidate['build']['image']
            environment_file = run / '.migration.env'
            current_phase = 'prepared'
            try:
                phase(current_phase)
                current_phase = 'stopping_application'
                phase(current_phase)
                self.compose(root, 'stop', 'ghostfolio')
                current_phase = 'backup'
                phase(current_phase)
                with dump.open('xb') as stream:
                    os.chmod(dump, 0o600)
                    self.commands(['docker', 'exec', 'smart-house-pi-postgres', 'pg_dump', '-U', 'ghostfolio', '-d', 'ghostfolio', '-Fc'], stdout=stream)
                    stream.flush()
                    os.fsync(stream.fileno())
                require(dump.stat().st_size > 0, 'Backup is empty')
                current_phase = 'restore_verification'
                phase(current_phase)
                self.helper('verify_dump_on_staging', dump)
                with dump.open('rb') as backup_stream:
                    digest = hashlib.file_digest(backup_stream, 'sha256').hexdigest()
                atomic(run / 'backup-verification.json', release.canonical({'sha256': digest, 'full_restore': True}))
                network = self.helper('production_network')
                require(release.matches(r'[A-Za-z0-9][A-Za-z0-9_.-]*', network), 'Invalid production network')
                self.helper('write_current_app_env', environment_file)
                current_phase = 'migration'
                phase(current_phase)
                self.commands(['docker', 'run', '--rm', '--network', network, '--env-file', str(environment_file),
                               '--entrypoint', '/bin/sh', '-w', '/ghostfolio/apps/api', image, '-c', 'npx prisma migrate deploy'])
                current_phase = 'image_switch'
                phase(current_phase)
                self.helper('set_release_image', image, run / 'release-before.env')
                self.compose(root, 'config', '--quiet')
                self.compose(root, 'up', '-d', '--no-deps', '--force-recreate', 'ghostfolio')
                current_phase = 'application_checks'
                phase(current_phase)
                for attempt in range(40):
                    if self.inspect('{{.State.Health.Status}}') == 'healthy':
                        break
                    time.sleep(5)
                else:
                    raise RuntimeError('Application health timed out')
                require(self.inspect('{{.Config.Image}}') == image, 'Installed image differs')
                require(self.smoke is not None, 'Authenticated smoke checks are not configured')
                evidence = self.smoke()
                require(self.others() == others, 'Unrelated containers changed')
                atomic(run / 'application-checks.json', release.canonical(evidence))
                atomic(state / 'current.json', release.canonical({'source_sha': candidate['build']['source_sha'], 'image': image}))
                atomic(run / 'status.txt', b'success\n')
                (state / 'active.json').unlink()
                return {'status': 'success', 'release_id': release_id, 'candidate_sha256': authorization['candidate_sha256'],
                        'source_sha': candidate['build']['source_sha'], 'image': image}
            except BaseException:
                phase('failed_' + current_phase + '_manual_review_required')
                raise
            finally:
                environment_file.unlink(missing_ok=True)


def toolkit_hash():
    digest = hashlib.sha256()
    paths = [UTILITY, HERE / 'approved-release.py', HERE / 'production-common.sh']
    if (HERE / 'production-paths.env').is_file():
        paths.append(HERE / 'production-paths.env')
    for wrapper in (Path('/usr/local/sbin/ghostfolio-release-dispatch'), Path('/usr/local/sbin/ghostfolio-approved-release')):
        if wrapper.is_file():
            paths.append(wrapper)
    for path in paths:
        digest.update(path.name.encode() + b'\0' + path.read_bytes())
    return digest.hexdigest()


def private_json(path):
    require(path.is_file() and not path.is_symlink(), 'Private configuration is missing')
    if os.name != 'nt':
        require(path.stat().st_mode & 0o077 == 0, 'Private configuration must have mode 600')
    return release.read_json(path.read_bytes())


def private_text(path):
    require(path.is_file() and not path.is_symlink(), 'Private token is missing')
    if os.name != 'nt':
        require(path.stat().st_mode & 0o077 == 0, 'Private token must have mode 600')
    value = path.read_text().strip()
    require(bool(value) and '\n' not in value and '\r' not in value, 'Invalid private token')
    return value


def smoke(config):
    token = private_text(Path(config['smoke_token_file']))
    require(token and '\n' not in token, 'Invalid smoke token')
    base = config['smoke_base_url'].rstrip('/')
    require(base.startswith('https://') or base.startswith('http://127.0.0.1:'), 'Smoke URL must use HTTPS or loopback')
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            raise ValueError('Smoke request redirected')
    opener = urllib.request.build_opener(NoRedirect())
    login = urllib.request.Request(base + '/api/v1/auth/anonymous',
        data=json.dumps({'accessToken': token}).encode(),
        headers={'Content-Type': 'application/json', 'Accept': 'application/json'})
    with opener.open(login, timeout=20) as response:
        require(response.status == 201 and 'application/json' in response.headers.get('Content-Type', ''), 'Smoke login failed')
        token = json.loads(response.read(131072)).get('authToken')
        require(isinstance(token, str) and bool(token), 'Smoke login returned no token')
    checks = {'login': {'status': 201}}
    for path in ('/api/v1/info', '/api/v1/portfolio/holdings', '/api/v1/market-analysis/documents'):
        request = urllib.request.Request(base + path, headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/json'})
        with opener.open(request, timeout=20) as response:
            require(response.status == 200 and 'application/json' in response.headers.get('Content-Type', ''), 'Authenticated smoke check failed')
            value = json.loads(response.read(4 * 1024 * 1024))
            checks[path] = {'status': 200}
            if path.endswith('/info') and isinstance(value, dict):
                checks[path]['version'] = value.get('version')
    return checks


def handle_request(request, engine, apply):
    verify_authorization(request)
    candidate = release.fetch_candidate(request['candidate_run_id'], request['candidate_artifact_id'], request['candidate_sha256'])
    return engine.execute(candidate, request, apply=apply)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, default=HERE / 'approved-release-config.json')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--apply', action='store_true')
    mode.add_argument('--probe', action='store_true')
    parser.add_argument('--toolkit-sha256', action='store_true')
    args = parser.parse_args()
    if args.toolkit_sha256:
        print(toolkit_hash())
        return
    config = private_json(args.config)
    require(config.get('schema_version') == 1, 'Unknown backend configuration')
    if args.probe:
        print(json.dumps({'protocol': 1, 'armed': config.get('armed') is True, 'toolkit_sha256': toolkit_hash()}))
        return
    if args.apply:
        require(config.get('armed') is True, 'Production backend is not armed')
        rehearsal = private_json(Path(config['rehearsal_record']))
        require(rehearsal.get('status') == 'passed' and rehearsal.get('toolkit_sha256') == toolkit_hash(), 'This toolkit has not passed the recorded recovery rehearsal')
    os.environ['GH_TOKEN'] = private_text(Path(config['github_token_file']))
    private_text(Path(config['smoke_token_file']))
    require(config.get('smoke_base_url', '').startswith(('https://', 'http://127.0.0.1:')), 'Authenticated smoke URL is missing')
    if args.apply and hasattr(__import__('signal'), 'SIGHUP'):
        import signal
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
    request = release.read_json(sys.stdin.buffer.read(131073))
    engine = Engine(HERE / 'production-common.sh', smoke=lambda: smoke(config))
    print(json.dumps(handle_request(request, engine, args.apply)))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, OSError, RuntimeError) as error:
        print('Release refused: ' + str(error), file=sys.stderr)
        sys.exit(1)
