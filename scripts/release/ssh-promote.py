"""Send one approved candidate to a forced-command SSH release key."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import release


def failure_message(stderr):
    # This prefix comes from the pinned backend's bounded, credential-free errors.
    # Do not publish arbitrary SSH, subprocess, or traceback diagnostics.
    for line in stderr.decode('utf-8', errors='replace').splitlines():
        if line.startswith('Release refused: '):
            reason = ''.join(c for c in line[len('Release refused: '):] if 32 <= ord(c) < 127)[:400]
            return 'Production backend rejected release: ' + reason
    return 'Release command failed or disconnected; inspect durable Pi state before retrying'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--probe', action='store_true')
    parser.add_argument('--candidate', type=Path)
    parser.add_argument('--candidate-run', type=int)
    parser.add_argument('--candidate-artifact', type=int)
    parser.add_argument('--sha256')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    candidate = None
    if not args.probe:
        release.require_backend(os.environ.get('GHOSTFOLIO_PRODUCTION_ARMED', ''), os.environ.get('GHOSTFOLIO_BACKEND_PROTOCOL', ''))
        release.require(args.candidate is not None and release.positive(args.candidate_run) and release.positive(args.candidate_artifact), 'Candidate location is required')
        candidate = release.read_json(args.candidate.read_bytes())
        release.validate_candidate(candidate)
        release.check_hash(candidate, args.sha256)
    host, user = os.environ.get('RELEASE_SSH_HOST', ''), os.environ.get('RELEASE_SSH_USER', '')
    release.require(release.matches(r'[A-Za-z0-9][A-Za-z0-9.:-]*', host) and
                    release.matches(r'[a-z_][a-z0-9_-]*', user), 'Invalid release SSH destination')
    key, known = os.environ.get('RELEASE_SSH_KEY', ''), os.environ.get('RELEASE_SSH_KNOWN_HOSTS', '')
    release.require('PRIVATE KEY-----' in key and 'ssh-ed25519 ' in known, 'Dedicated release key or pinned host key is missing')
    request = None if args.probe else {'schema_version': 1, 'run_id': int(os.environ['GITHUB_RUN_ID']),
               'run_attempt': int(os.environ['GITHUB_RUN_ATTEMPT']), 'workflow_sha': os.environ['GITHUB_SHA'],
               'candidate_run_id': args.candidate_run, 'candidate_artifact_id': args.candidate_artifact,
               'candidate_sha256': args.sha256}
    with tempfile.TemporaryDirectory(prefix='ghostfolio-release-') as directory:
        private = Path(directory) / 'id_release'
        hosts = Path(directory) / 'known_hosts'
        private.write_text(key.rstrip() + '\n')
        hosts.write_text(known.rstrip() + '\n')
        private.chmod(0o600)
        hosts.chmod(0o600)
        result = subprocess.run(['ssh', '-F', '/dev/null', '-T', '-i', str(private), '-o', 'IdentitiesOnly=yes',
                                 '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                                 '-o', 'UserKnownHostsFile=' + str(hosts), '-o', 'ClearAllForwardings=yes',
                                 '-o', 'ConnectTimeout=20', user + '@' + host, 'ghostfolio-release-probe' if args.probe else 'promote'],
                                input=b'' if args.probe else release.canonical(request), capture_output=True, timeout=1800)
        release.require(result.returncode == 0, failure_message(result.stderr))
    response = release.read_json(result.stdout)
    if args.probe:
        release.require(response.get('protocol') == 1 and type(response.get('armed')) is bool and release.matches(release.HASH, response.get('toolkit_sha256')), 'Invalid read-only probe response')
    else:
        release.require(response.get('status') == 'success' and response.get('candidate_sha256') == args.sha256 and
                        response.get('source_sha') == candidate['build']['source_sha'] and
                        response.get('image') == candidate['build']['image'], 'Release response differs from approved candidate')
    args.output.write_bytes(release.canonical(response))
    print(json.dumps(response))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.TimeoutExpired) as error:
        print('Release refused: ' + str(error), file=__import__('sys').stderr)
        raise SystemExit(1)
