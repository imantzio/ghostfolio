"""Pinned SSH client for the separate QA-only deployment identity."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import release


def request_data(mode, build_run_id, environment):
    request = {'schema_version': 1, 'run_id': int(environment['GITHUB_RUN_ID']),
               'run_attempt': int(environment['GITHUB_RUN_ATTEMPT']), 'workflow_sha': environment['GITHUB_SHA']}
    release.require(release.positive(request['run_id']) and release.positive(request['run_attempt']) and
                    release.matches(release.SHA, request['workflow_sha']), 'Invalid workflow identity')
    if mode == 'deploy':
        release.require(release.positive(build_run_id), 'A successful build run is required')
        request['build_run_id'] = build_run_id
    return request


def image_identity(value):
    release.require(release.matches(release.SHA, value.get('source_sha')) and
                    release.matches(release.IMAGE, value.get('image')), 'Invalid source or image identity')


def validate_response(mode, response, build_run_id=None):
    if mode == 'state':
        release.keys(response, ('qa', 'production'))
        release.keys(response['qa'], ('build_run_id', 'source_sha', 'image'))
        release.keys(response['production'], ('source_sha', 'image'))
        release.require(release.positive(response['qa']['build_run_id']), 'Invalid installed QA build')
        image_identity(response['qa'])
        image_identity(response['production'])
    else:
        release.keys(response, ('status', 'build_run_id', 'source_sha', 'image'))
        release.require(response['status'] == 'success' and response['build_run_id'] == build_run_id,
                        'QA deployment returned a different build')
        image_identity(response)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('state', 'deploy'))
    parser.add_argument('--build-run-id', type=int)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    request = request_data(args.mode, args.build_run_id, os.environ)
    host, user = os.environ.get('QA_SSH_HOST', ''), os.environ.get('QA_SSH_USER', '')
    release.require(release.matches(r'[A-Za-z0-9][A-Za-z0-9.:-]*', host) and
                    release.matches(r'[a-z_][a-z0-9_-]*', user), 'Invalid QA SSH destination')
    key, known = os.environ.get('QA_SSH_KEY', ''), os.environ.get('QA_SSH_KNOWN_HOSTS', '')
    release.require('PRIVATE KEY-----' in key and 'ssh-ed25519 ' in known, 'Dedicated QA key or host pin is missing')
    with tempfile.TemporaryDirectory(prefix='ghostfolio-qa-') as directory:
        private, hosts = Path(directory) / 'id_qa', Path(directory) / 'known_hosts'
        private.write_text(key.rstrip() + '\n')
        hosts.write_text(known.rstrip() + '\n')
        private.chmod(0o600)
        hosts.chmod(0o600)
        result = subprocess.run(['ssh', '-F', '/dev/null', '-T', '-i', str(private), '-o', 'IdentitiesOnly=yes',
                                 '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                                 '-o', 'UserKnownHostsFile=' + str(hosts), '-o', 'ClearAllForwardings=yes',
                                 '-o', 'ConnectTimeout=20', user + '@' + host, 'ghostfolio-qa-' + args.mode],
                                input=release.canonical(request), capture_output=True, timeout=1800)
    if result.returncode:
        reason = 'QA command failed or disconnected; inspect QA state before retrying'
        for line in result.stderr.decode('utf-8', errors='replace').splitlines():
            if line.startswith('QA release refused: '):
                reason = ''.join(c for c in line if 32 <= ord(c) < 127)[:450]
        raise ValueError(reason)
    response = release.read_json(result.stdout)
    validate_response(args.mode, response, args.build_run_id)
    args.output.write_bytes(release.canonical(response))
    print(json.dumps(response))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.TimeoutExpired) as error:
        print('QA request stopped: ' + str(error), file=__import__('sys').stderr)
        raise SystemExit(1)
