import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from test_release import candidate, release

SPEC = importlib.util.spec_from_file_location('approved_release', Path(__file__).with_name('pi') / 'approved-release.py')
backend = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(backend)


def request():
    return {'schema_version': 1, 'run_id': 900, 'run_attempt': 1, 'workflow_sha': 'f' * 40,
            'candidate_run_id': 789, 'candidate_artifact_id': 456,
            'candidate_sha256': release.candidate_hash(candidate())}


def github(endpoint):
    r = request()
    if endpoint == 'actions/runs/900':
        return {'id': 900, 'run_attempt': 1, 'head_sha': r['workflow_sha'], 'head_branch': 'main',
                'status': 'in_progress', 'conclusion': None, 'event': 'workflow_dispatch',
                'path': '.github/workflows/release-tested-qa.yml',
                'repository': {'full_name': 'imantzio/ghostfolio'},
                'display_title': backend.approval_title(r)}
    if endpoint.endswith('/approvals'):
        return [{'state': 'approved', 'user': {'login': 'imantzio'}, 'environments': [{'name': 'production'}]}]
    if endpoint == 'environments/production':
        return {'can_admins_bypass': False, 'deployment_branch_policy': {'custom_branch_policies': True},
                'protection_rules': [{'type': 'required_reviewers', 'reviewers': [{'reviewer': {'login': 'imantzio'}}]}]}
    if endpoint.endswith('/deployment-branch-policies'):
        return {'branch_policies': [{'name': 'main', 'type': 'branch'}]}
    raise AssertionError(endpoint)


class FakeCommands:
    def __init__(self, root):
        self.root, self.calls, self.failed = root, [], False
        self.image = candidate()['expected_production']['image']
        self.migration_failure = False
    def __call__(self, args, **kwargs):
        self.calls.append(args)
        text = ' '.join(args)
        if 'read_paths' in text:
            return '\n'.join(str(self.root / p) for p in ('.', 'state', 'backups', 'source'))
        if 'Config.Image' in text:
            return self.image
        if 'rev-parse' in text:
            return candidate()['expected_production']['source_sha']
        if 'State.Health' in text:
            return 'healthy'
        if 'Architecture' in text:
            return 'arm64'
        if 'production_network' in text:
            return 'production'
        if 'ps -a' in text:
            return '{"Names":"unrelated","ID":"original"}\n'
        if 'pg_dump' in text:
            kwargs['stdout'].write(b'backup')
        if 'prisma migrate deploy' in text:
            self.assert_migration_metadata()
            if self.migration_failure:
                raise RuntimeError('injected migration failure')
        if 'set_release_image' in text:
            self.image = candidate()['build']['image']
        if 'write_current_app_env' in text:
            Path(args[-1]).write_text('PRIVATE=fixture\n')
        return ''
    def assert_migration_metadata(self):
        run = next(p for p in (self.root / 'state').iterdir() if p.is_dir())
        assert (run / 'release-before.env').read_bytes() == b'GHOSTFOLIO_IMAGE=fixture\n'
        assert (run / 'approval.json').is_file()
        assert (run / 'production-backup-path.txt').is_file()


class BackendTests(unittest.TestCase):
    def fixture(self, root):
        (root / 'config').mkdir()
        (root / 'config' / 'releases.env').write_bytes(b'GHOSTFOLIO_IMAGE=fixture\n')
        (root / 'backups').mkdir()
        commands = FakeCommands(root)
        return backend.Engine(Path('unused-common.sh'), commands=commands, smoke=lambda: {'version': 'fixture'}), commands

    def test_missing_approval_cannot_reach_mutation(self):
        def unapproved(endpoint):
            return [] if endpoint.endswith('/approvals') else github(endpoint)
        with patch.object(backend.release, 'api', side_effect=unapproved):
            with self.assertRaises(ValueError):
                backend.verify_authorization(request())
        altered = dict(request(), candidate_sha256='0' * 64)
        with patch.object(backend.release, 'api', side_effect=github):
            with self.assertRaises(ValueError):
                backend.verify_authorization(altered)

    def test_unapproved_request_never_reaches_candidate_fetch_or_engine(self):
        from unittest.mock import Mock
        engine = Mock()
        with patch.object(backend.release, 'api', side_effect=lambda endpoint: [] if endpoint.endswith('/approvals') else github(endpoint)), patch.object(backend.release, 'fetch_candidate') as fetch:
            with self.assertRaises(ValueError):
                backend.handle_request(request(), engine, apply=True)
            fetch.assert_not_called()
            engine.execute.assert_not_called()

    def test_rerun_cannot_reuse_first_attempt_environment_approval(self):
        rerun = dict(request(), run_attempt=2)
        def old_approval_api(endpoint):
            value = github(endpoint)
            return dict(value, run_attempt=2) if endpoint == 'actions/runs/900' else value
        with patch.object(backend.release, 'api', side_effect=old_approval_api):
            with self.assertRaisesRegex(ValueError, 'fresh workflow dispatch'):
                backend.verify_authorization(rerun)

    def test_read_only_probe_never_reads_tokens_or_reaches_apply(self):
        import contextlib
        import io
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / 'config.json'
            config.write_text('{"schema_version":1,"armed":false}')
            config.chmod(0o600)
            output = io.StringIO()
            with patch('sys.argv', ['approved-release.py', '--probe', '--config', str(config)]), patch.object(backend, 'handle_request') as handle, patch.object(backend, 'private_text', side_effect=AssertionError('probe read a token')), contextlib.redirect_stdout(output):
                backend.main()
                handle.assert_not_called()
            self.assertEqual(json.loads(output.getvalue())['armed'], False)
            self.assertEqual(json.loads(output.getvalue())['protocol'], 1)

    def test_valid_authorization(self):
        with patch.object(backend.release, 'api', side_effect=github):
            backend.verify_authorization(request())

    def test_dry_run_does_not_mutate_files_or_stop_application(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine, commands = self.fixture(root)
            before = {str(p): p.read_bytes() for p in root.rglob('*') if p.is_file()}
            engine.execute(candidate(), request(), apply=False)
            self.assertEqual({str(p): p.read_bytes() for p in root.rglob('*') if p.is_file()}, before)
            self.assertFalse((root / 'state').exists())
            self.assertFalse(any(' stop ' in ' '.join(c) for c in commands.calls))

    def test_root_backend_trusts_only_the_configured_source_checkout(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine, commands = self.fixture(root)
            engine.execute(candidate(), request(), apply=False)
            git = next(args for args in commands.calls if args[0] == 'git')
            self.assertIn('safe.directory=' + str((root / 'source').resolve()), git)
            self.assertNotIn('--global', git)
            self.assertNotIn('safe.directory=*', git)

    def test_stale_image_fails_before_stop(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine, commands = self.fixture(root)
            commands.image = candidate()['build']['image']
            with self.assertRaises(ValueError):
                engine.execute(candidate(), request(), apply=True)
            self.assertFalse(any(' stop ' in ' '.join(c) for c in commands.calls))

    def test_migration_failure_keeps_early_metadata_and_never_restores_database(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine, commands = self.fixture(root)
            commands.migration_failure = True
            with self.assertRaises(RuntimeError):
                engine.execute(candidate(), request(), apply=True)
            run = next(p for p in (root / 'state').iterdir() if p.is_dir())
            self.assertTrue((run / 'release-before.env').is_file())
            self.assertIn('manual_review', (run / 'status.txt').read_text())
            self.assertFalse(any('dropdb' in ' '.join(c) or 'production-recovery' in ' '.join(c) for c in commands.calls))
            self.assertFalse(any('up -d' in ' '.join(c) for c in commands.calls))

    def test_success_and_replay_protection(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine, commands = self.fixture(root)
            result = engine.execute(candidate(), request(), apply=True)
            self.assertEqual(result['status'], 'success')
            calls = len(commands.calls)
            with self.assertRaises(ValueError):
                engine.execute(candidate(), request(), apply=True)
            self.assertFalse(any(' stop ' in ' '.join(c) for c in commands.calls[calls:]))


if __name__ == '__main__':
    unittest.main()
