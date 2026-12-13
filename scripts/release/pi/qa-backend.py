"""Fixed QA deployment and read-only state protocol; never applies production."""
from contextlib import contextmanager
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import urllib.request

HERE = Path(__file__).resolve().parent
UTILITY = HERE / 'release.py'
if not UTILITY.exists():
    UTILITY = HERE.parent / 'release.py'
SPEC = importlib.util.spec_from_file_location('qa_release_util', UTILITY)
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)
require = release.require
PATHS = {
    'github_token_file': '/opt/ghostfolio-release/private/github-read-token',
    'qa_checkout': '/home/planethome29/ghostfolio-market-analysis-qa',
    'pipeline': '/home/planethome29/smart-house/deploy/ghostfolio/deploy.sh',
    'operator': 'planethome29',
    'state_dir': '/opt/ghostfolio-qa-release/private/state',
    'production_state': '/home/planethome29/smart-house/deploy/ghostfolio/state/production/current.json'
}


def validate_config(config):
    release.keys(config, {'schema_version', *PATHS})
    require(type(config['schema_version']) is int and config['schema_version'] == 1,
            'Unknown QA configuration schema')
    require(all(config[key] == value for key, value in PATHS.items()), 'Unexpected QA configuration path')


def verify_authorization(request, mode):
    require(mode in ('state', 'deploy'), 'Unknown QA operation')
    fields = {'schema_version', 'run_id', 'run_attempt', 'workflow_sha'}
    release.keys(request, fields | ({'build_run_id'} if mode == 'deploy' else set()))
    require(type(request['schema_version']) is int and request['schema_version'] == 1, 'Unknown QA request schema')
    require(all(release.positive(request[key]) for key in ('run_id', 'run_attempt')), 'Invalid workflow identity')
    require(release.matches(release.SHA, request['workflow_sha']), 'Invalid workflow SHA')
    if mode == 'deploy':
        require(release.positive(request['build_run_id']), 'Invalid build run')
    run = release.api('actions/runs/' + str(request['run_id']))
    workflows = ['.github/workflows/deploy-qa.yml']
    if mode == 'state':
        workflows.append('.github/workflows/request-production.yml')
    require(run.get('id') == request['run_id'] and run.get('run_attempt') == request['run_attempt'] and
            run.get('head_sha') == request['workflow_sha'] and run.get('head_branch') == 'main' and
            run.get('path') in workflows and run.get('event') == 'workflow_dispatch' and
            run.get('status') == 'in_progress' and run.get('conclusion') is None and
            run.get('repository', {}).get('full_name') == release.REPOSITORY,
            'Untrusted or inactive QA workflow')


def fetch_build(run_id):
    run = release.api('actions/runs/' + str(run_id))
    require(release.positive(run.get('run_attempt')), 'Invalid build attempt')
    artifacts = release.api('actions/runs/' + str(run_id) + '/artifacts?per_page=100')['artifacts']
    found = [item for item in artifacts if item.get('name') == 'build-manifest-' + str(run['run_attempt'])]
    require(len(found) == 1, 'Missing or ambiguous build manifest')
    build = release.artifact_json(found[0], 'build-manifest.json', run_id)
    require(build.get('run_id') == run_id, 'Manifest belongs to another build')
    release.validate_build_run(build, run)
    return build


def atomic(path, data):
    fd, temporary = tempfile.mkstemp(prefix='.qa-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            os.chmod(temporary, 0o600)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        sync_directory(path.parent)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def sync_directory(path):
    if os.name != 'nt':
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


@contextmanager
def qa_lock(state):
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (state / '.qa.lock').open('a+b') as stream:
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


@contextmanager
def qa_state_lock(state):
    lock = state / '.qa.lock'
    require(lock.is_file() and not lock.is_symlink(), 'QA state is not initialized; deploy QA first')
    with lock.open('rb') as stream:
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBRLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except OSError:
            raise ValueError('QA deployment is running; retry after completion') from None
        try:
            yield
        finally:
            if os.name == 'nt':
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(stream, fcntl.LOCK_UN)


def command(args):
    result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False,
                            env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin'})
    require(result.returncode == 0, 'QA command failed; inspect recorded phase')
    return result.stdout.decode().strip()


def qa_access_token():
    path = Path(PATHS['pipeline']).parent / 'secrets' / 'staging-access-token.txt'
    require(path.is_file() and not path.is_symlink(), 'QA access token missing')
    if os.name != 'nt':
        require(path.stat().st_mode & 0o077 == 0, 'QA access token must be private')
    token = path.read_text().strip()
    require(bool(token) and '\n' not in token and '\r' not in token, 'Invalid QA access token')
    return token


def authenticated_readiness():
    access = qa_access_token()
    base = 'http://127.0.0.1:3334/api/v1'
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            raise ValueError('QA readiness redirected')
    opener = urllib.request.build_opener(NoRedirect(), urllib.request.ProxyHandler({}))
    for attempt in range(20):
        try:
            login = urllib.request.Request(base + '/auth/anonymous', method='POST',
                data=json.dumps({'accessToken': access}).encode(),
                headers={'Content-Type': 'application/json', 'Accept': 'application/json'})
            with opener.open(login, timeout=5) as response:
                require(response.status == 201 and 'application/json' in response.headers.get('Content-Type', ''), 'QA login failed')
                token = release.read_json(response.read(131073)).get('authToken')
                require(isinstance(token, str) and bool(token) and '\n' not in token and '\r' not in token, 'QA login returned no token')
            for path in ('/portfolio/holdings', '/market-analysis/documents'):
                request = urllib.request.Request(base + path, headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/json'})
                with opener.open(request, timeout=5) as response:
                    require(response.status == 200 and 'application/json' in response.headers.get('Content-Type', ''), 'QA authenticated read failed')
            return True
        except (ValueError, OSError):
            if attempt < 19:
                time.sleep(3)
    raise ValueError('QA authenticated readiness timed out')


class Engine:
    def __init__(self, config, commands=command, readiness=authenticated_readiness):
        self.config, self.commands = config, commands
        self.directory = Path(config['state_dir'])
        self.readiness = readiness

    def operator(self, *args):
        return self.commands(['runuser', '-u', self.config['operator'], '--', *args])

    def git(self, *args):
        return self.operator('git', '-C', self.config['qa_checkout'], *args)

    def image(self, container):
        return self.commands(['docker', 'inspect', container, '--format', '{{.Config.Image}}'])

    def qa(self, build):
        release.validate_build(build)
        require(self.image('ghostfolio-staging-ghostfolio-1') == build['image'], 'Actual QA image differs from recorded build')
        return {'build_run_id': build['run_id'], 'source_sha': build['source_sha'], 'image': build['image']}

    def state(self):
        with qa_state_lock(self.directory):
            require(not (self.directory / 'active.json').exists(), 'QA deployment needs completion or manual review')
            current = release.read_json((self.directory / 'current.json').read_bytes())
            release.keys(current, ('schema_version', 'build'))
            require(type(current['schema_version']) is int and current['schema_version'] == 1, 'Unknown QA state schema')
            qa = self.qa(current['build'])
            production = release.read_json(Path(self.config['production_state']).read_bytes())
            source = production.get('source_sha')
            image = self.image('smart-house-pi-ghostfolio')
            require(release.matches(release.SHA, source) and release.matches(release.IMAGE, image), 'Invalid production state')
            return {'qa': qa, 'production': {'source_sha': source, 'image': image}}

    def deploy(self, build, request):
        release.validate_build(build)
        state = self.directory
        with qa_lock(state):
            require(not (state / 'active.json').exists(), 'Unfinished QA deployment requires manual review')
            identity = str(request['run_id']) + '-' + str(request['run_attempt'])
            run = state / identity
            require(not run.exists(), 'QA authorization already consumed')
            run.mkdir(mode=0o700)
            sync_directory(state)
            atomic(run / 'authorization.json', release.canonical(request))
            atomic(run / 'build.json', release.canonical(build))
            def phase(value):
                atomic(run / 'status.txt', (value + '\n').encode())
                atomic(state / 'active.json', release.canonical({'id': identity, 'phase': value}))
            current_phase = 'prepared'
            try:
                phase(current_phase)
                require(self.git('symbolic-ref', '--short', 'HEAD') == 'develop', 'QA checkout must be on develop')
                require(self.git('status', '--porcelain', '--untracked-files=all') == '', 'QA checkout must be clean')
                current_phase = 'fetching'
                phase(current_phase)
                self.git('fetch', 'origin', 'refs/heads/develop:refs/remotes/origin/develop')
                require(self.git('rev-parse', 'origin/develop') == build['source_sha'], 'Develop advanced beyond requested build')
                current_phase = 'updating_checkout'
                phase(current_phase)
                self.git('merge', '--ff-only', build['source_sha'])
                require(self.git('rev-parse', 'HEAD') == build['source_sha'] and
                        self.git('rev-parse', 'origin/develop') == build['source_sha'], 'QA checkout differs from build')
                current_phase = 'deploying'
                phase(current_phase)
                self.operator('env', 'STAGING_IMAGE_DIGEST=' + build['image'], self.config['pipeline'],
                              'staging', '--no-build', '--no-refresh')
                current_phase = 'verifying'
                phase(current_phase)
                result = self.qa(build)
                current_phase = 'authenticating'
                phase(current_phase)
                require(self.readiness() is True, 'QA authenticated readiness failed')
                atomic(state / 'current.json', release.canonical({'schema_version': 1, 'build': build}))
                atomic(run / 'status.txt', b'success\n')
                (state / 'active.json').unlink()
                sync_directory(state)
                return {'status': 'success', **result}
            except BaseException:
                phase('failed_' + current_phase + '_manual_review_required')
                raise


def handle_request(request, engine, mode):
    verify_authorization(request, mode)
    return engine.state() if mode == 'state' else engine.deploy(fetch_build(request['build_run_id']), request)


def private_file(path):
    require(path.is_file() and not path.is_symlink(), 'Private QA configuration missing')
    if os.name != 'nt':
        require(path.stat().st_uid == 0 and path.stat().st_mode & 0o777 == 0o600, 'Private QA file must be root-owned mode 600')
    return path.read_bytes()


def safe_error(error):
    prefix = 'QA release refused: '
    detail = 'inspect root-owned QA state for the recorded phase'
    if type(error) in (ValueError, RuntimeError):
        detail = ''.join(char if char.isprintable() else ' ' for char in str(error)).strip() or detail
    return prefix + detail[:300 - len(prefix)]


def main():
    require(len(sys.argv) == 2 and sys.argv[1] in ('--state', '--deploy'), 'Unknown QA command')
    config = release.read_json(private_file(Path('/opt/ghostfolio-qa-release/private/config.json')))
    validate_config(config)
    token = private_file(Path(config['github_token_file'])).decode().strip()
    require(bool(token) and '\n' not in token and '\r' not in token, 'Invalid GitHub credential')
    os.environ['GH_TOKEN'] = token
    request = release.read_json(sys.stdin.buffer.read(131073))
    print(json.dumps(handle_request(request, Engine(config), sys.argv[1][2:])))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(safe_error(error), file=sys.stderr)
        sys.exit(1)
