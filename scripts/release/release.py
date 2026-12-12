"""Prepare immutable QA candidates; production apply is deliberately unavailable."""
import argparse
from datetime import datetime
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import zipfile

REPOSITORY = 'imantzio/ghostfolio'
IMAGE = r'ghcr\.io/imantzio/ghostfolio@sha256:[0-9a-f]{64}'
SHA = r'[0-9a-f]{40}'
HASH = r'[0-9a-f]{64}'
QA_CHECKS = ('login', 'portfolio', 'market_analysis', 'saved_documents', 'cancellation')
BUILD_KEYS = {'schema_version', 'repository', 'source_sha', 'image', 'platform',
              'run_id', 'run_attempt', 'workflow', 'event'}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def keys(value, expected):
    require(isinstance(value, dict) and set(value) == set(expected), 'Unexpected or missing fields')


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def positive(value):
    return type(value) is int and value > 0


def read_json(data):
    require(len(data) <= 131072, 'JSON exceeds 128 KiB')
    def pairs(items):
        result = {}
        for key, value in items:
            require(key not in result, 'Duplicate JSON key')
            result[key] = value
        return result
    return json.loads(data.decode('utf-8'), object_pairs_hook=pairs,
                      parse_constant=lambda value: (_ for _ in ()).throw(ValueError('Invalid JSON number')))


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True) + '\n').encode()


def candidate_hash(candidate):
    return hashlib.sha256(canonical(candidate)).hexdigest()


def check_hash(candidate, expected):
    require(matches(HASH, expected) and candidate_hash(candidate) == expected, 'Candidate hash mismatch')


def validate_build(build):
    keys(build, BUILD_KEYS)
    require(type(build['schema_version']) is int and build['schema_version'] == 1, 'Unknown build schema')
    require(build['repository'] == REPOSITORY, 'Wrong repository')
    require(matches(SHA, build['source_sha']) and matches(IMAGE, build['image']), 'Invalid source/image pin')
    require(build['platform'] == 'linux/arm64', 'Wrong platform')
    require(positive(build['run_id']) and positive(build['run_attempt']), 'Invalid build run')
    require(build['workflow'] == '.github/workflows/build-code.yml', 'Wrong build workflow')
    require(build['event'] == 'workflow_dispatch', 'Build must be manually dispatched')


def validate_candidate(candidate):
    keys(candidate, ('schema_version', 'build', 'qa', 'expected_production'))
    require(type(candidate['schema_version']) is int and candidate['schema_version'] == 1, 'Unknown candidate schema')
    build = candidate['build']
    validate_build(build)
    qa = candidate['qa']
    keys(qa, ('source_sha', 'image', 'verified_at', 'accepted_by', 'checks'))
    require(qa['source_sha'] == build['source_sha'] and qa['image'] == build['image'], 'QA source/image differs from build')
    require(qa['accepted_by'] == 'imantzio', 'Unknown QA accepting operator')
    require(isinstance(qa['verified_at'], str) and qa['verified_at'].endswith('Z'), 'Expected UTC QA timestamp')
    datetime.fromisoformat(qa['verified_at'].replace('Z', '+00:00'))
    keys(qa['checks'], QA_CHECKS)
    require(all(result is True for result in qa['checks'].values()), 'QA checks are incomplete')
    production = candidate['expected_production']
    keys(production, ('source_sha', 'image'))
    require(matches(SHA, production['source_sha']) and matches(IMAGE, production['image']), 'Invalid previous production state')


def validate_build_run(build, run):
    validate_build(build)
    require(run.get('id') == build['run_id'] and run.get('run_attempt') == build['run_attempt'], 'Build run/attempt differs')
    require(run.get('head_sha') == build['source_sha'] and run.get('head_branch') == 'develop', 'Build source differs')
    require(run.get('path') == build['workflow'] and run.get('event') == build['event'], 'Untrusted build workflow/event')
    require(run.get('conclusion') == 'success', 'Build did not succeed')
    require(run.get('repository', {}).get('full_name') == REPOSITORY, 'Build repository differs')


def validate_current_production(candidate, current):
    validate_candidate(candidate)
    require(current == candidate['expected_production'], 'Production changed since candidate acceptance')


def require_backend(armed, protocol=''):
    require(armed == 'true', 'Production release is not armed')
    require(protocol == '1', 'Production backend is not configured: explicit bootstrap and recovery rehearsal are required')


def gh_bytes(endpoint):
    result = subprocess.run(['gh', 'api', endpoint], capture_output=True, check=False)
    require(result.returncode == 0, 'GitHub API request failed: ' + endpoint)
    return result.stdout


def api(endpoint):
    return read_json(gh_bytes('repos/' + REPOSITORY + '/' + endpoint))


def artifact_json(artifact, filename, run_id):
    require(positive(artifact.get('id')) and artifact.get('expired') is False, 'Artifact expired or invalid')
    require(artifact.get('workflow_run', {}).get('id') == run_id, 'Artifact belongs to another run')
    require(0 < artifact.get('size_in_bytes', 0) <= 1048576, 'Artifact size invalid')
    data = gh_bytes('repos/' + REPOSITORY + '/actions/artifacts/' + str(artifact['id']) + '/zip')
    require(len(data) <= 1048576, 'Artifact download too large')
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        require(archive.namelist() == [filename], 'Unexpected artifact files')
        entry = archive.getinfo(filename)
        require(entry.file_size <= 131072, 'Artifact JSON too large')
        return read_json(archive.read(entry))


def verify_online(candidate):
    validate_candidate(candidate)
    build = candidate['build']
    validate_build_run(build, api('actions/runs/' + str(build['run_id'])))
    artifacts = api('actions/runs/' + str(build['run_id']) + '/artifacts?per_page=100')['artifacts']
    found = [artifact for artifact in artifacts if artifact['name'] == 'build-manifest-' + str(build['run_attempt'])]
    require(len(found) == 1, 'Missing or ambiguous build manifest artifact')
    require(artifact_json(found[0], 'build-manifest.json', build['run_id']) == build, 'CI digest provenance differs')


def fetch_candidate(run_id, artifact_id, expected_hash):
    require(positive(run_id) and positive(artifact_id), 'Invalid candidate artifact location')
    run = api('actions/runs/' + str(run_id))
    require(run.get('path') == '.github/workflows/release-tested-qa.yml' and
            run.get('head_branch') == 'main' and run.get('event') == 'workflow_dispatch' and
            run.get('conclusion') == 'success' and
            run.get('repository', {}).get('full_name') == REPOSITORY, 'Untrusted candidate publisher')
    artifact = api('actions/artifacts/' + str(artifact_id))
    require(artifact.get('name') == 'qa-candidate', 'Wrong candidate artifact')
    candidate = artifact_json(artifact, 'candidate.json', run_id)
    validate_candidate(candidate)
    check_hash(candidate, expected_hash)
    verify_online(candidate)
    return candidate


def write_candidate(candidate, directory):
    validate_candidate(candidate)
    directory.mkdir(parents=True, exist_ok=True)
    destination = directory / (candidate_hash(candidate) + '.json')
    with destination.open('xb') as stream:
        stream.write(canonical(candidate))
    return destination


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    build = commands.add_parser('build-manifest')
    build.add_argument('--output', type=Path, required=True)
    prepare = commands.add_parser('prepare')
    for name in ('build', 'qa', 'production'):
        prepare.add_argument('--' + name, type=Path, required=True)
    prepare.add_argument('--output-dir', type=Path, default=Path('releases/candidates'))
    publish = commands.add_parser('publish-candidate')
    publish.add_argument('--path', required=True)
    publish.add_argument('--output', type=Path, required=True)
    fetch = commands.add_parser('fetch-candidate')
    fetch.add_argument('--run-id', type=int, required=True)
    fetch.add_argument('--artifact-id', type=int, required=True)
    fetch.add_argument('--sha256', required=True)
    fetch.add_argument('--output', type=Path, required=True)
    validate = commands.add_parser('validate')
    validate.add_argument('--candidate', type=Path, required=True)
    validate.add_argument('--sha256', required=True)
    validate.add_argument('--online', action='store_true')
    commands.add_parser('backend-gate')
    branch = commands.add_parser('promote-branch')
    branch.add_argument('--candidate', type=Path, required=True)
    branch.add_argument('--result', type=Path, required=True)
    branch.add_argument('--sha256', required=True)
    args = parser.parse_args()
    if args.command == 'build-manifest':
        manifest = {'schema_version': 1, 'repository': os.environ['GITHUB_REPOSITORY'],
                    'source_sha': os.environ['GITHUB_SHA'],
                    'image': 'ghcr.io/imantzio/ghostfolio@' + os.environ['BUILD_DIGEST'],
                    'platform': 'linux/arm64', 'run_id': int(os.environ['GITHUB_RUN_ID']),
                    'run_attempt': int(os.environ['GITHUB_RUN_ATTEMPT']),
                    'workflow': '.github/workflows/build-code.yml', 'event': os.environ['GITHUB_EVENT_NAME']}
        validate_build(manifest)
        args.output.write_bytes(canonical(manifest))
    elif args.command == 'prepare':
        candidate = {'schema_version': 1, 'build': read_json(args.build.read_bytes()),
                     'qa': read_json(args.qa.read_bytes()),
                     'expected_production': read_json(args.production.read_bytes())}
        verify_online(candidate)
        print(write_candidate(candidate, args.output_dir))
        print('Candidate SHA256: ' + candidate_hash(candidate))
    elif args.command == 'publish-candidate':
        require(matches(r'releases/candidates/[0-9a-f]{64}\.json', args.path), 'Expected hash-named committed candidate path')
        candidate = read_json(Path(args.path).read_bytes())
        check_hash(candidate, Path(args.path).stem)
        verify_online(candidate)
        args.output.write_bytes(canonical(candidate))
        print('Candidate SHA256: ' + candidate_hash(candidate))
    elif args.command == 'fetch-candidate':
        candidate = fetch_candidate(args.run_id, args.artifact_id, args.sha256)
        args.output.write_bytes(canonical(candidate))
        print(json.dumps(candidate, indent=2))
    elif args.command == 'validate':
        candidate = read_json(args.candidate.read_bytes())
        validate_candidate(candidate)
        check_hash(candidate, args.sha256)
        if args.online:
            verify_online(candidate)
        print('Candidate validated: ' + args.sha256)
    elif args.command == 'backend-gate':
        require_backend(os.environ.get('GHOSTFOLIO_PRODUCTION_ARMED', ''), os.environ.get('GHOSTFOLIO_BACKEND_PROTOCOL', ''))
    elif args.command == 'promote-branch':
        candidate = read_json(args.candidate.read_bytes())
        validate_candidate(candidate)
        check_hash(candidate, args.sha256)
        result = read_json(args.result.read_bytes())
        require(result.get('status') == 'success' and result.get('candidate_sha256') == args.sha256 and result.get('image') == candidate['build']['image'] and result.get('source_sha') == candidate['build']['source_sha'], 'Application deployment did not succeed')
        current = api('git/ref/heads/production')['object']['sha']
        require(current == candidate['expected_production']['source_sha'], 'Application deployed; production branch changed and needs review')
        response = subprocess.run(['gh', 'api', '--method', 'PATCH', 'repos/' + REPOSITORY + '/git/refs/heads/production', '-f', 'sha=' + candidate['build']['source_sha'], '-F', 'force=false'], capture_output=True)
        require(response.returncode == 0, 'Application deployed; source branch promotion failed and needs review')
        require(read_json(response.stdout)['object']['sha'] == candidate['build']['source_sha'], 'Source promotion response differs')
        print('Production source branch advanced to tested commit')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, OSError, zipfile.BadZipFile) as error:
        print('Release refused: ' + str(error), file=sys.stderr)
        sys.exit(1)
