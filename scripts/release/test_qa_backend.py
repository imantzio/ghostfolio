import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import subprocess
import os
import shutil
import sys
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('qa_backend', Path(__file__).with_name('pi') / 'qa-backend.py')
backend = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(backend)


def build():
    return {'schema_version': 1, 'repository': 'imantzio/ghostfolio', 'source_sha': 'a' * 40,
            'image': 'ghcr.io/imantzio/ghostfolio@sha256:' + 'b' * 64, 'platform': 'linux/arm64',
            'run_id': 123, 'run_attempt': 1, 'workflow': '.github/workflows/build-code.yml',
            'event': 'workflow_dispatch'}


def request(mode='deploy'):
    value = {'schema_version': 1, 'run_id': 900, 'run_attempt': 1, 'workflow_sha': 'f' * 40}
    if mode == 'deploy':
        value['build_run_id'] = 123
    return value


def github(endpoint):
    if endpoint == 'actions/runs/900':
        return {'id': 900, 'run_attempt': 1, 'head_sha': 'f' * 40, 'head_branch': 'main',
                'status': 'in_progress', 'conclusion': None, 'event': 'workflow_dispatch',
                'path': '.github/workflows/deploy-qa.yml', 'repository': {'full_name': 'imantzio/ghostfolio'}}
    if endpoint == 'actions/runs/123':
        return {'id': 123, 'run_attempt': 1, 'head_sha': 'a' * 40, 'head_branch': 'develop',
                'status': 'completed', 'conclusion': 'success', 'event': 'workflow_dispatch',
                'path': '.github/workflows/build-code.yml', 'repository': {'full_name': 'imantzio/ghostfolio'}}
    if endpoint == 'actions/runs/123/artifacts?per_page=100':
        return {'artifacts': [{'name': 'build-manifest-1', 'id': 77, 'expired': False,
                              'size_in_bytes': 100, 'workflow_run': {'id': 123}}]}
    raise AssertionError(endpoint)


class Commands:
    def __init__(self):
        self.calls = []
        self.sha = 'a' * 40
        self.qa_image = build()['image']
        self.fail_pipeline = False
    def __call__(self, args):
        self.calls.append(args)
        if args[:2] == ['docker', 'inspect']:
            if args[2] == 'ghostfolio-staging-ghostfolio-1':
                return self.qa_image
            if args[2] == 'smart-house-pi-ghostfolio':
                return 'ghcr.io/imantzio/ghostfolio@sha256:' + 'c' * 64
            raise AssertionError(args)
        if 'symbolic-ref' in args:
            return 'develop'
        if 'status' in args:
            return ''
        if 'rev-parse' in args:
            return self.sha
        if 'staging' in args and self.fail_pipeline:
            raise RuntimeError('pipeline failed')
        return ''


class QABackendTests(unittest.TestCase):
    def fixture(self, root):
        config = dict(backend.PATHS)
        config['state_dir'] = str(root / 'qa')
        config['production_state'] = str(root / 'production.json')
        Path(config['production_state']).write_text(json.dumps({'source_sha': 'd' * 40, 'image': 'unused'}))
        commands = Commands()
        return backend.Engine(config, commands, readiness=lambda: True), commands

    def test_bad_live_workflow_never_reaches_git_or_state_writes(self):
        for field, value in [('id', 901), ('run_attempt', 2), ('head_sha', 'e' * 40),
                             ('head_branch', 'develop'), ('path', '.github/workflows/build-code.yml'),
                             ('repository', {'full_name': 'attacker/fork'}), ('event', 'push'),
                             ('status', 'completed'), ('conclusion', 'failure')]:
            with self.subTest(field=field), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                engine, commands = self.fixture(root)
                def altered(endpoint):
                    result = github(endpoint)
                    return dict(result, **{field: value}) if endpoint == 'actions/runs/900' else result
                with patch.object(backend.release, 'api', side_effect=altered):
                    with self.assertRaises(ValueError):
                        backend.handle_request(request(), engine, 'deploy')
                self.assertEqual(commands.calls, [])
                self.assertFalse((root / 'qa').exists())

    def test_invalid_build_never_reaches_mutation(self):
        for field, value in [('head_branch', 'main'), ('conclusion', 'failure'),
                             ('head_sha', 'e' * 40), ('path', '.github/workflows/other.yml'),
                             ('id', 124), ('run_attempt', 2)]:
            with self.subTest(field=field), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                engine, commands = self.fixture(root)
                def altered(endpoint):
                    result = github(endpoint)
                    return dict(result, **{field: value}) if endpoint == 'actions/runs/123' else result
                with patch.object(backend.release, 'api', side_effect=altered), patch.object(backend.release, 'artifact_json', return_value=build()):
                    with self.assertRaises(ValueError):
                        backend.handle_request(request(), engine, 'deploy')
                self.assertEqual(commands.calls, [])
                self.assertFalse((root / 'qa').exists())

    def test_strict_request_schema(self):
        for value in [dict(request(), run_id=True), dict(request(), schema_version=True),
                      dict(request(), workflow_sha='x' * 40), dict(request(), extra='ignored'),
                      dict(request(), build_run_id=0), request('state')]:
            with self.subTest(value=value), patch.object(backend.release, 'api', side_effect=AssertionError('invalid request reached network')):
                with self.assertRaises(ValueError):
                    backend.verify_authorization(value, 'deploy')

    def test_deploy_pins_qa_only_pipeline_and_persists_provenance(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine, commands = self.fixture(root)
            with patch.object(backend.release, 'api', side_effect=github), patch.object(backend.release, 'artifact_json', return_value=build()):
                result = backend.handle_request(request(), engine, 'deploy')
            expected = ['runuser', '-u', 'planethome29', '--', 'env',
                        'STAGING_IMAGE_DIGEST=ghcr.io/imantzio/ghostfolio@sha256:' + 'b' * 64,
                        '/home/planethome29/smart-house/deploy/ghostfolio/deploy.sh',
                        'staging', '--no-build', '--no-refresh']
            self.assertIn(expected, commands.calls)
            self.assertEqual(result, {'status': 'success', 'build_run_id': 123, 'source_sha': 'a' * 40, 'image': build()['image']})
            self.assertEqual(json.loads((root / 'qa/current.json').read_text())['build'], build())
            self.assertEqual(json.loads((root / 'qa/900-1/build.json').read_text()), build())
            self.assertFalse((root / 'qa/active.json').exists())
            before = len(commands.calls)
            with self.assertRaises(ValueError):
                engine.deploy(build(), request())
            self.assertEqual(len(commands.calls), before)

    def test_advanced_develop_is_rejected_before_merge_or_pipeline(self):
        with tempfile.TemporaryDirectory() as directory:
            engine, commands = self.fixture(Path(directory))
            commands.sha = 'e' * 40
            with self.assertRaises(ValueError):
                engine.deploy(build(), request())
            self.assertFalse(any('merge' in call or 'staging' in call for call in commands.calls))

    def test_failed_pipeline_retains_active_phase_and_rejects_later_runs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine, commands = self.fixture(root)
            commands.fail_pipeline = True
            with self.assertRaises(RuntimeError):
                engine.deploy(build(), request())
            phase = json.loads((root / 'qa/active.json').read_text())['phase']
            self.assertEqual(phase, 'failed_deploying_manual_review_required')
            with self.assertRaises(ValueError):
                engine.deploy(build(), dict(request(), run_id=901))
            self.assertFalse((root / 'qa/current.json').exists())

    def test_state_is_read_only_checks_actual_images_and_limits_output(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine, commands = self.fixture(root)
            (root / 'qa').mkdir()
            (root / 'qa/.qa.lock').write_bytes(b'0')
            (root / 'qa/current.json').write_text(json.dumps({'schema_version': 1, 'build': build()}))
            before = {str(p): p.read_bytes() for p in root.rglob('*') if p.is_file()}
            def production_request(endpoint):
                value = github(endpoint)
                return dict(value, path='.github/workflows/request-production.yml')
            with patch.object(backend.release, 'api', side_effect=production_request):
                result = backend.handle_request(request('state'), engine, 'state')
            self.assertEqual(result, {'qa': {'build_run_id': 123, 'source_sha': 'a' * 40, 'image': build()['image']},
                                      'production': {'source_sha': 'd' * 40, 'image': 'ghcr.io/imantzio/ghostfolio@sha256:' + 'c' * 64}})
            self.assertEqual({str(p): p.read_bytes() for p in root.rglob('*') if p.is_file()}, before)
            self.assertTrue(all(call[:2] == ['docker', 'inspect'] for call in commands.calls))
            commands.qa_image = 'ghcr.io/imantzio/ghostfolio@sha256:' + 'e' * 64
            with self.assertRaises(ValueError):
                engine.state()

    def test_configuration_rejects_arbitrary_paths(self):
        config = {'schema_version': 1, **backend.PATHS}
        backend.validate_config(config)
        for field in backend.PATHS:
            with self.subTest(field=field), self.assertRaises(ValueError):
                backend.validate_config(dict(config, **{field: '/tmp/attacker'}))

    def test_operator_process_does_not_inherit_root_github_credential(self):
        class Result:
            returncode, stdout = 0, b'ok'
        with patch.dict(backend.os.environ, {'GH_TOKEN': 'root-secret', 'PYTHONPATH': '/tmp/untrusted'}), patch.object(backend.subprocess, 'run', return_value=Result()) as run:
            self.assertEqual(backend.command(['runuser', '-u', 'planethome29', '--', 'true']), 'ok')
        self.assertEqual(run.call_args.kwargs.get('env'), {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin'})

    def test_production_request_workflow_cannot_deploy(self):
        def altered(endpoint):
            return dict(github(endpoint), path='.github/workflows/request-production.yml')
        with patch.object(backend.release, 'api', side_effect=altered), self.assertRaises(ValueError):
            backend.verify_authorization(request(), 'deploy')

    def test_malformed_manifest_never_creates_qa_state(self):
        for field, value in [('platform', 'linux/amd64'), ('image', 'ghcr.io/attacker/image:latest'),
                             ('run_id', 124), ('source_sha', 'e' * 40)]:
            with self.subTest(field=field), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                engine, commands = self.fixture(root)
                with patch.object(backend.release, 'api', side_effect=github), patch.object(backend.release, 'artifact_json', return_value=dict(build(), **{field: value})):
                    with self.assertRaises(ValueError):
                        backend.handle_request(request(), engine, 'deploy')
                self.assertEqual(commands.calls, [])
                self.assertFalse((root / 'qa').exists())

    def test_installed_qa_image_must_match_before_committing_state(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine, commands = self.fixture(root)
            commands.qa_image = 'ghcr.io/imantzio/ghostfolio@sha256:' + 'e' * 64
            with self.assertRaises(ValueError):
                engine.deploy(build(), request())
            self.assertFalse((root / 'qa/current.json').exists())
            self.assertEqual(json.loads((root / 'qa/active.json').read_text())['phase'],
                             'failed_verifying_manual_review_required')

    def test_state_rejects_unfinished_qa_without_inspecting_containers(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine, commands = self.fixture(root)
            (root / 'qa').mkdir()
            (root / 'qa/.qa.lock').write_bytes(b'0')
            (root / 'qa/active.json').write_text('{}')
            with self.assertRaises(ValueError):
                engine.state()
            self.assertEqual(commands.calls, [])

    def test_state_rejects_writer_lock_without_mutation_or_container_reads(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine, commands = self.fixture(root)
            (root / 'qa').mkdir()
            (root / 'qa/.qa.lock').write_bytes(b'0')
            (root / 'qa/current.json').write_text(json.dumps({'schema_version': 1, 'build': build()}))
            before = {str(p): p.read_bytes() for p in root.rglob('*') if p.is_file()}
            with backend.qa_lock(root / 'qa'):
                with self.assertRaisesRegex(ValueError, 'QA deployment is running'):
                    engine.state()
                self.assertEqual(commands.calls, [])
            self.assertEqual({str(p): p.read_bytes() for p in root.rglob('*') if p.is_file()}, before)

    def test_state_without_existing_lock_requires_deploy_and_creates_nothing(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine, commands = self.fixture(root)
            before = list(root.rglob('*'))
            with self.assertRaisesRegex(ValueError, 'deploy QA first'):
                engine.state()
            self.assertEqual(list(root.rglob('*')), before)
            self.assertEqual(commands.calls, [])

    def test_cli_errors_are_bounded_and_do_not_echo_request(self):
        result = subprocess.run([sys.executable, '-B', str(Path(backend.__file__)), '--state', '--deploy'],
                                input=b'private request credential', capture_output=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, b'')
        self.assertEqual(result.stderr.decode().strip(), 'QA release refused: Unknown QA command')

    def test_safe_error_bounds_printable_validation_messages_and_masks_unexpected_errors(self):
        self.assertEqual(backend.safe_error(ValueError('Actual QA image differs from recorded build')),
                         'QA release refused: Actual QA image differs from recorded build')
        self.assertEqual(backend.safe_error(RuntimeError('QA command failed')), 'QA release refused: QA command failed')
        bounded = backend.safe_error(ValueError('x\n\r\x1b' * 400))
        self.assertLessEqual(len(bounded), 300)
        self.assertTrue(bounded.isprintable())
        for error in (OSError('private transport diagnostics'), KeyError('private response body'),
                      UnicodeDecodeError('utf-8', b'private credential\xff', 18, 19, 'invalid byte')):
            self.assertEqual(backend.safe_error(error),
                             'QA release refused: inspect root-owned QA state for the recorded phase')

    def test_authentication_failure_never_commits_current_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine, commands = self.fixture(root)
            engine.readiness = lambda: False
            with self.assertRaises(ValueError):
                engine.deploy(build(), request())
            self.assertFalse((root / 'qa/current.json').exists())
            self.assertEqual(json.loads((root / 'qa/active.json').read_text())['phase'],
                             'failed_authenticating_manual_review_required')

    def test_authenticated_readiness_uses_only_fixed_read_endpoints(self):
        from unittest.mock import Mock
        opener = Mock()
        responses = []
        for status, body in [(201, b'{"authToken":"private-jwt"}'), (200, b''), (200, b'')]:
            response = Mock(status=status)
            response.headers = {'Content-Type': 'application/json'}
            response.read.return_value = body
            context = Mock()
            context.__enter__ = Mock(return_value=response)
            context.__exit__ = Mock(return_value=False)
            responses.append(context)
        opener.open.side_effect = responses
        with patch.object(backend, 'qa_access_token', return_value='private-access'), patch.object(backend.urllib.request, 'build_opener', return_value=opener):
            self.assertTrue(backend.authenticated_readiness())
        requests = [call.args[0] for call in opener.open.call_args_list]
        self.assertEqual([r.full_url for r in requests], ['http://127.0.0.1:3334/api/v1/auth/anonymous',
                         'http://127.0.0.1:3334/api/v1/portfolio/holdings',
                         'http://127.0.0.1:3334/api/v1/market-analysis/documents'])
        self.assertEqual(requests[0].method, 'POST')
        self.assertEqual(json.loads(requests[0].data), {'accessToken': 'private-access'})
        self.assertTrue(all(r.get_method() == 'GET' and r.get_header('Authorization') == 'Bearer private-jwt'
                            for r in requests[1:]))

    def test_readiness_failure_is_bounded_and_credential_free(self):
        from unittest.mock import Mock
        opener = Mock()
        opener.open.side_effect = OSError('private transport diagnostics')
        with patch.object(backend, 'qa_access_token', return_value='private-access'), patch.object(backend.urllib.request, 'build_opener', return_value=opener), patch.object(backend.time, 'sleep') as sleep:
            with self.assertRaisesRegex(ValueError, '^QA authenticated readiness timed out$'):
                backend.authenticated_readiness()
        self.assertEqual(opener.open.call_count, 20)
        self.assertEqual(sleep.call_count, 19)

    @unittest.skipUnless(shutil.which('sh'), 'POSIX shell unavailable')
    def test_wrappers_reject_extra_arguments_and_nonexact_original_commands(self):
        directory = Path(backend.__file__).parent
        for original in ['', 'ghostfolio-qa-deploy --prod', 'ghostfolio-qa-state; id',
                         'ghostfolio-qa-state ', 'promote']:
            with self.subTest(original=original):
                result = subprocess.run([shutil.which('sh'), str(directory / 'qa-release-dispatch.sh')],
                                        env=dict(os.environ, SSH_ORIGINAL_COMMAND=original), capture_output=True)
                self.assertEqual(result.returncode, 64)
        for args in [[], ['promote'], ['state', 'deploy'], ['deploy', '--production']]:
            with self.subTest(args=args):
                result = subprocess.run([shutil.which('sh'), str(directory / 'qa-approved-release.sh'), *args],
                                        capture_output=True)
                self.assertEqual(result.returncode, 64)


if __name__ == '__main__':
    unittest.main()
