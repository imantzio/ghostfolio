"""Register an operator-tested, installed QA image and request protected promotion."""
import argparse
import base64
from datetime import datetime, timezone
import json
import subprocess
import time
import release


def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


def mutate(endpoint, method, payload):
    headers = ['-H', 'X-GitHub-Api-Version: 2026-03-10'] if endpoint.endswith('/dispatches') else []
    result = subprocess.run(['gh', 'api', *headers, '--method', method,
                             'repos/' + release.REPOSITORY + '/' + endpoint, '--input', '-'],
                            input=json.dumps(payload).encode(), capture_output=True)
    release.require(result.returncode == 0, 'GitHub refused ' + method + ' ' + endpoint)
    return json.loads(result.stdout) if result.stdout.strip() else {}


def installed_image(container):
    result = subprocess.run(['docker', 'inspect', container, '--format', '{{.Config.Image}}'],
                            capture_output=True, check=True)
    return result.stdout.decode().strip()


def make_candidate(build, qa_image, production, verified_at):
    release.validate_build(build)
    release.require(qa_image == build['image'], 'Build differs from the installed QA image')
    release.require(production != {'source_sha': build['source_sha'], 'image': build['image']},
                    'This candidate is already in production; do not redeploy')
    candidate = {'schema_version': 1, 'build': build,
                 'qa': {'source_sha': build['source_sha'], 'image': qa_image,
                        'verified_at': verified_at, 'accepted_by': 'imantzio',
                        'checks': {name: True for name in release.QA_CHECKS}},
                 'expected_production': production}
    release.validate_candidate(candidate)
    return candidate


def publish_candidate(candidate):
    path = 'releases/candidates/' + release.candidate_hash(candidate) + '.json'
    result = mutate('contents/' + path, 'PUT', {
        'message': 'chore: register tested QA candidate ' + candidate['build']['source_sha'][:7],
        'branch': 'main', 'content': base64.b64encode(release.canonical(candidate)).decode()})
    return path, result['commit']['sha']


def matches_run(run, title, started):
    return (run.get('head_branch') == 'main' and run.get('display_title') == title and
            run.get('event') == 'workflow_dispatch' and run.get('created_at', '') >= started)


def dispatch(inputs, title):
    started = now()
    dispatched = mutate('actions/workflows/release-tested-qa.yml/dispatches', 'POST', {'ref': 'main', 'inputs': inputs})
    if 'workflow_run_id' in dispatched:
        run_id = dispatched['workflow_run_id']
        release.require(release.positive(run_id), 'GitHub returned an invalid workflow run ID')
        return {'id': run_id, 'html_url': 'https://github.com/' + release.REPOSITORY + '/actions/runs/' + str(run_id)}
    for _ in range(30):
        runs = release.api('actions/workflows/release-tested-qa.yml/runs?event=workflow_dispatch&branch=main&per_page=30')['workflow_runs']
        found = [run for run in runs if matches_run(run, title, started)]
        release.require(len(found) <= 1, 'Ambiguous workflow run; inspect Actions before retrying')
        if found:
            return found[0]
        time.sleep(3)
    raise ValueError('Workflow dispatched but not identified; inspect Actions before retrying')


def request_release(candidate, request_promotion=True):
    path, _ = publish_candidate(candidate)
    prepared = dispatch({'operation': 'prepare', 'candidate_path': path}, 'prepare candidate ' + path + ' from /')
    print('Preparing candidate: ' + prepared['html_url'], flush=True)
    subprocess.run(['gh', 'run', 'watch', str(prepared['id']), '--repo', release.REPOSITORY,
                    '--exit-status'], check=True)
    artifacts = release.api('actions/runs/' + str(prepared['id']) + '/artifacts?per_page=100')['artifacts']
    found = [artifact for artifact in artifacts if artifact['name'] == 'qa-candidate' and not artifact['expired']]
    release.require(len(found) == 1, 'Missing or ambiguous prepared candidate artifact')
    artifact = found[0]['id']
    digest = release.candidate_hash(candidate)
    fetched = release.fetch_candidate(prepared['id'], artifact, digest)
    release.require(fetched == candidate, 'Prepared artifact differs from accepted QA candidate')
    location = {'candidate_run_id': prepared['id'], 'candidate_artifact_id': artifact, 'candidate_sha256': digest}
    if not request_promotion:
        print('Candidate verified; production deployment was not requested.')
        return location
    title = 'promote candidate ' + digest + ' from ' + str(prepared['id']) + '/' + str(artifact)
    promoted = dispatch({'operation': 'promote', 'candidate_run_id': str(prepared['id']),
                         'candidate_artifact_id': str(artifact), 'candidate_sha256': digest}, title)
    print('Approve this production release: ' + promoted['html_url'])
    print('Review deployments -> production -> Approve and deploy')
    print('The application changes only after GitHub environment approval.')
    return {**location, 'promotion_url': promoted['html_url']}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--build-run-id', type=int, required=True)
    parser.add_argument('--accept-qa', action='store_true',
                        help='Attest you tested QA login, portfolio, Market Analysis, saved documents and cancellation')
    parser.add_argument('--publish', action='store_true',
                        help='Commit the candidate on main and request protected promotion; otherwise print a preview only')
    args = parser.parse_args()
    if not args.accept_qa:
        parser.error('Complete the QA tests, then explicitly pass --accept-qa')
    release.require(release.positive(args.build_run_id), 'Invalid build run ID')
    identity = subprocess.run(['gh', 'api', 'user', '--jq', '.login'], capture_output=True, check=True).stdout.decode().strip()
    release.require(identity == 'imantzio', 'Use the QA accepting operator imantzio GitHub login')
    run = release.api('actions/runs/' + str(args.build_run_id))
    artifacts = release.api('actions/runs/' + str(args.build_run_id) + '/artifacts?per_page=100')['artifacts']
    found = [artifact for artifact in artifacts if artifact['name'] == 'build-manifest-' + str(run['run_attempt'])]
    release.require(len(found) == 1, 'Missing or ambiguous CI build manifest')
    build = release.artifact_json(found[0], 'build-manifest.json', args.build_run_id)
    release.validate_build_run(build, run)
    production = {'source_sha': release.api('git/ref/heads/production')['object']['sha'],
                  'image': installed_image('smart-house-pi-ghostfolio')}
    candidate = make_candidate(build, installed_image('ghostfolio-staging-ghostfolio-1'), production, now())
    release.verify_online(candidate)
    if args.publish:
        request_release(candidate)
    else:
        print(release.canonical(candidate).decode(), end='')
        print('Preview only. Add --publish to register and request approval.')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as error:
        print('Release preparation stopped: ' + str(error), file=__import__('sys').stderr)
        raise SystemExit(1)
