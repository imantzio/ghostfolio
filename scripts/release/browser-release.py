"""GitHub Actions entry points for building QA and requesting tested promotion."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import time
import release

SPEC = importlib.util.spec_from_file_location('prepare_qa', Path(__file__).with_name('prepare-qa-release.py'))
helper = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(helper)
mutate = helper.mutate


def dispatch_build():
    response = mutate('actions/workflows/build-code.yml/dispatches', 'POST', {'ref': 'develop'})
    run_id = response.get('workflow_run_id')
    release.require(release.positive(run_id), 'GitHub did not return the exact build run ID')
    return run_id


def wait_build(run_id):
    print('QA build: https://github.com/' + release.REPOSITORY + '/actions/runs/' + str(run_id), flush=True)
    for _ in range(360):
        run = release.api('actions/runs/' + str(run_id))
        if run.get('status') == 'completed':
            release.require(run.get('conclusion') == 'success', 'QA build failed; open its linked GitHub run')
            return
        time.sleep(10)
    raise ValueError('QA build is still running; no QA deployment requested')


def load_build(run_id):
    release.require(release.positive(run_id), 'Invalid build run ID')
    run = release.api('actions/runs/' + str(run_id))
    artifacts = release.api('actions/runs/' + str(run_id) + '/artifacts?per_page=100')['artifacts']
    found = [a for a in artifacts if a['name'] == 'build-manifest-' + str(run['run_attempt'])]
    release.require(len(found) == 1, 'Missing or ambiguous CI build manifest')
    build = release.artifact_json(found[0], 'build-manifest.json', run_id)
    release.validate_build_run(build, run)
    return build


def require_acceptance(accepted, actor):
    release.require(accepted is True, 'Test QA first, then select the QA acceptance checkbox')
    release.require(actor == 'imantzio', 'Only the QA accepting operator imantzio may request production')


def from_state(state):
    release.keys(state, ('qa', 'production'))
    release.keys(state['qa'], ('build_run_id', 'source_sha', 'image'))
    build = load_build(state['qa']['build_run_id'])
    release.require(state['qa']['source_sha'] == build['source_sha'], 'QA source differs from CI provenance')
    production = state['production']
    release.require(release.api('git/ref/heads/production')['object']['sha'] == production['source_sha'],
                    'Production source tracking needs review before requesting another release')
    return helper.make_candidate(build, state['qa']['image'], production, helper.now())


def summary(message):
    print(message, flush=True)
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as stream:
            stream.write(message + '\n')


def request_metadata(candidate, location):
    fields = {'candidate_run_id', 'candidate_artifact_id', 'candidate_sha256'}
    release.keys(location, fields | ({'promotion_url'} if 'promotion_url' in location else set()))
    release.require(all(release.positive(location[name]) for name in ('candidate_run_id', 'candidate_artifact_id')),
                    'Invalid candidate artifact location')
    release.check_hash(candidate, location['candidate_sha256'])
    if 'promotion_url' in location:
        release.require(release.matches(r'https://github\.com/imantzio/ghostfolio/actions/runs/[1-9][0-9]*',
                                        location['promotion_url']), 'Invalid production approval URL')
    return {**location, 'source_sha': candidate['build']['source_sha'], 'image': candidate['build']['image'],
            'verify_only': 'promotion_url' not in location}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='operation', required=True)
    build_parser = commands.add_parser('build')
    build_parser.add_argument('--output', type=Path, required=True)
    prepare = commands.add_parser('prepare')
    prepare.add_argument('--state', type=Path, required=True)
    prepare.add_argument('--accept-qa', action='store_true')
    prepare.add_argument('--verify-only', action='store_true')
    prepare.add_argument('--result', type=Path)
    args = parser.parse_args()
    if args.operation == 'build':
        run_id = dispatch_build()
        wait_build(run_id)
        build = load_build(run_id)
        args.output.write_bytes(release.canonical(build))
        if os.environ.get('GITHUB_OUTPUT'):
            with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as stream:
                stream.write('build_run_id=' + str(run_id) + '\n')
        summary('QA build passed: https://github.com/' + release.REPOSITORY + '/actions/runs/' + str(run_id))
        summary('Source: `' + build['source_sha'] + '`; image: `' + build['image'] + '`')
    else:
        require_acceptance(args.accept_qa, os.environ.get('GITHUB_ACTOR'))
        candidate = from_state(release.read_json(args.state.read_bytes()))
        release.verify_online(candidate)
        summary('Accepted QA source: `' + candidate['build']['source_sha'] + '`')
        result = helper.request_release(candidate, request_promotion=not args.verify_only)
        if args.result:
            args.result.write_bytes(release.canonical(request_metadata(candidate, result)))
        if 'promotion_url' in result:
            summary('**Open production approval:** ' + result['promotion_url'])
            summary('Review deployments → production → Approve and deploy.')
        else:
            summary('Verification passed. Production approval/deployment was not requested.')
        summary('Candidate: `' + result['candidate_sha256'] + '`')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, OSError) as error:
        print('Browser release stopped: ' + str(error), file=__import__('sys').stderr)
        raise SystemExit(1)
