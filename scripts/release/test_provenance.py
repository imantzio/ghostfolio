import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from test_release import build, candidate, release


def archive(filename, value):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, 'w') as bundle:
        bundle.writestr(filename, json.dumps(value))
    return stream.getvalue()


def build_run():
    b = build()
    return {'id': b['run_id'], 'run_attempt': b['run_attempt'], 'head_sha': b['source_sha'],
            'head_branch': 'develop', 'event': 'workflow_dispatch', 'conclusion': 'success',
            'path': b['workflow'], 'repository': {'full_name': b['repository']}}


class ProvenanceTests(unittest.TestCase):
    def test_exact_published_digest_and_run_are_required(self):
        artifact = {'id': 456, 'name': 'build-manifest-1', 'expired': False,
                    'size_in_bytes': 1000, 'workflow_run': {'id': 123}}
        def api(endpoint):
            return build_run() if endpoint == 'actions/runs/123' else {'artifacts': [artifact]}
        with patch.object(release, 'api', side_effect=api), \
             patch.object(release, 'gh_bytes', return_value=archive('build-manifest.json', build())):
            release.verify_online(candidate())
        changed = build()
        changed['image'] = 'ghcr.io/imantzio/ghostfolio@sha256:' + 'e' * 64
        with patch.object(release, 'api', side_effect=api), \
             patch.object(release, 'gh_bytes', return_value=archive('build-manifest.json', changed)):
            with self.assertRaisesRegex(ValueError, 'provenance'):
                release.verify_online(candidate())

    def test_expired_wrong_run_or_extra_artifact_files_rejected(self):
        a = {'id': 456, 'expired': False, 'size_in_bytes': 1000, 'workflow_run': {'id': 123}}
        for changed in (dict(a, expired=True), dict(a, workflow_run={'id': 999})):
            with self.assertRaises(ValueError):
                release.artifact_json(changed, 'candidate.json', 123)
        with patch.object(release, 'gh_bytes', return_value=archive('../candidate.json', candidate())):
            with self.assertRaises(ValueError):
                release.artifact_json(a, 'candidate.json', 123)

    def test_candidate_publisher_must_be_trusted_main_workflow(self):
        run = {'path': '.github/workflows/release-tested-qa.yml', 'head_branch': 'main',
               'event': 'workflow_dispatch', 'conclusion': 'success',
               'repository': {'full_name': 'imantzio/ghostfolio'}}
        artifact = {'id': 456, 'name': 'qa-candidate', 'expired': False,
                    'size_in_bytes': 1000, 'workflow_run': {'id': 789}}
        for field, value in (('head_branch', 'develop'), ('event', 'pull_request'), ('conclusion', 'failure')):
            with patch.object(release, 'api', return_value=dict(run, **{field: value})):
                with self.assertRaisesRegex(ValueError, 'publisher'):
                    release.fetch_candidate(789, 456, release.candidate_hash(candidate()))
        with patch.object(release, 'api', side_effect=[run, artifact]), \
             patch.object(release, 'gh_bytes', return_value=archive('candidate.json', candidate())), \
             patch.object(release, 'verify_online') as verify:
            self.assertEqual(release.fetch_candidate(789, 456, release.candidate_hash(candidate())), candidate())
            verify.assert_called_once()

    def test_cli_tamper_and_apply_gates_fail_without_side_effects(self):
        script = str(Path(__file__).with_name('release.py'))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            c = candidate()
            path = release.write_candidate(c, root)
            command = [sys.executable, '-B', script, 'validate', '--candidate', str(path),
                       '--sha256', release.candidate_hash(c)]
            self.assertEqual(subprocess.run(command, capture_output=True).returncode, 0)
            c['expected_production']['source_sha'] = 'f' * 40
            path.write_bytes(release.canonical(c))
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
            before = {p.name: p.read_bytes() for p in root.iterdir()}
            for armed in ('', 'true'):
                result = subprocess.run([sys.executable, '-B', script, 'backend-gate'],
                                        cwd=root, env=dict(os.environ, GHOSTFOLIO_PRODUCTION_ARMED=armed),
                                        capture_output=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(b'Release refused', result.stderr)
                self.assertEqual({p.name: p.read_bytes() for p in root.iterdir()}, before)


@unittest.skipUnless(sys.platform == 'linux', 'Bash integration checks run on the Ubuntu workflow')
class ShellTests(unittest.TestCase):
    def fixture(self, root):
        kit = root / 'deploy' / 'ghostfolio'
        kit.mkdir(parents=True)
        source = Path(__file__).with_name('pi')
        for script in source.glob('*.sh'):
            (kit / script.name).write_bytes(script.read_bytes())
        (kit / 'deploy.env').write_text('BACKUP_DIR="' + str(root / 'backups') + '"\nSOURCE_DIR="' + str(root / 'source') + '"\nSTAGING_DB_CONTAINER=ghostfolio-staging-postgres\n')
        return kit

    def snapshot(self, root):
        return {str(p.relative_to(root)): (p.stat().st_mode, p.read_bytes())
                for p in root.rglob('*') if p.is_file()}

    def test_sourcing_common_does_not_create_state_or_change_permissions(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            kit = self.fixture(root)
            before = self.snapshot(root)
            subprocess.run(['bash', '-c', 'source "$1"', 'test', str(kit / 'production-common.sh')], check=True)
            self.assertEqual(self.snapshot(root), before)
            self.assertFalse((root / 'backups').exists())
            self.assertFalse((kit / 'state').exists())

    def test_production_dry_run_does_not_create_backup_or_lock(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            kit = self.fixture(root)
            staging = kit / 'state' / 'staging'
            staging.mkdir(parents=True)
            image = build()['image']
            (staging / 'last-image.txt').write_text(image + '\n')
            manifests = kit / 'releases'
            manifests.mkdir()
            (manifests / 'production-candidate.json').write_text(json.dumps({
                'status': 'candidate', 'production_approved': False, 'source_branch': 'develop',
                'production_branch': 'production', 'staging_verified': True,
                'source_commit': 'a' * 40, 'previous_production_commit': 'c' * 40, 'image': image}))
            binaries = root / 'bin'
            binaries.mkdir()
            fake_git = binaries / 'git'
            fake_git.write_text('#!/bin/sh\ncase "$*" in\n *"rev-parse production") echo ' + 'c' * 40 + ';;\n *) echo ' + 'a' * 40 + ';;\nesac\n')
            fake_git.chmod(0o755)
            docker = binaries / 'docker'
            docker.write_text('#!/bin/sh\ncase "$*" in\n "image inspect "*) echo arm64;;\n "inspect "*"Config.Image"*) echo ' + image + ';;\n "inspect "*"State.Running"*) echo true;;\n "inspect "*"State.Health"*) echo healthy;;\n "inspect smart-house-pi-ghostfolio smart-house-pi-postgres") echo \'[{"NetworkSettings":{"Networks":{"test":{}}}},{"NetworkSettings":{"Networks":{"test":{}}}}]\';;\n "compose "*) exit 0;;\n *) echo "unexpected Docker operation" >&2; exit 97;;\nesac\n')
            docker.chmod(0o755)
            environment = dict(os.environ, PATH=str(binaries) + os.pathsep + os.environ['PATH'])
            before = self.snapshot(root)
            result = subprocess.run(['bash', str(kit / 'production-deploy.sh'), '--dry-run'],
                                    env=environment, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr.decode())
            self.assertEqual(self.snapshot(root), before)
            self.assertFalse((root / 'backups').exists())
            self.assertFalse((kit / 'state' / 'production').exists())

    def test_root_protected_explicit_paths_keep_the_real_compose_root(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            kit = self.fixture(root)
            trusted = root / 'opt' / 'ghostfolio-release'
            trusted.mkdir(parents=True)
            (trusted / 'production-common.sh').write_bytes((kit / 'production-common.sh').read_bytes())
            paths = trusted / 'production-paths.env'
            paths.write_text('ROOT="' + str(root) + '"\nSOURCE_DIR="' + str(root / 'source') + '"\nBACKUP_DIR="' + str(root / 'backups') + '"\nSTAGING_DB_CONTAINER=ghostfolio-staging-postgres\nPRODUCTION_STATE_DIR="' + str(kit / 'state' / 'production') + '"\n')
            before = self.snapshot(root)
            result = subprocess.run(['bash', '-c', 'source "$1"; printf "%s\\n" "$ROOT" "$STATE"', 'test', str(trusted / 'production-common.sh')], check=True, capture_output=True)
            self.assertEqual(result.stdout.decode().splitlines(), [str(root), str(kit / 'state' / 'production')])
            self.assertEqual(self.snapshot(root), before)

    def test_existing_early_snapshot_survives_image_setting_change(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            kit = self.fixture(root)
            config = root / 'config'
            config.mkdir()
            original = b'OTHER_IMAGE=unchanged\nGHOSTFOLIO_IMAGE=old\n'
            release_file = config / 'releases.env'
            release_file.write_bytes(original)
            snapshot = root / 'before.env'
            snapshot.write_bytes(original)
            subprocess.run(['bash', '-c', 'source "$1"; set_release_image new "$2"',
                            'test', str(kit / 'production-common.sh'), str(snapshot)], check=True)
            self.assertEqual(snapshot.read_bytes(), original)
            self.assertEqual(release_file.read_bytes(), b'OTHER_IMAGE=unchanged\nGHOSTFOLIO_IMAGE=new\n')

    def test_recovery_dry_run_accepts_digest_only_without_writes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            kit = self.fixture(root)
            run_id = '20261211T120000Z-123'
            run = kit / 'state' / 'production' / run_id
            run.mkdir(parents=True)
            backups = root / 'backups'
            backups.mkdir()
            dump = backups / ('production-before-' + run_id + '.dump')
            dump.write_bytes(b'fixture')
            image = 'ghcr.io/imantzio/ghostfolio@sha256:' + 'a' * 64
            for name, value in {'previous-image.txt': image, 'candidate-image.txt': image,
                                'production-backup-path.txt': str(dump),
                                'release-before.env': 'GHOSTFOLIO_IMAGE=' + image}.items():
                (run / name).write_text(value + '\n')
            binaries = root / 'bin'
            binaries.mkdir()
            docker = binaries / 'docker'
            docker.write_text('#!/bin/sh\ncase "$*" in\n "image inspect "*) echo arm64;;\n "compose "*) exit 0;;\n *) echo "unexpected Docker operation" >&2; exit 97;;\nesac\n')
            docker.chmod(0o755)
            environment = dict(os.environ, PATH=str(binaries) + os.pathsep + os.environ['PATH'])
            before = self.snapshot(root)
            result = subprocess.run(['bash', str(kit / 'production-recovery.sh'), run_id, '--dry-run'],
                                    env=environment, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr.decode())
            self.assertEqual(self.snapshot(root), before)
            self.assertFalse((run.parent / '.production.lock').exists())
            result = subprocess.run(['bash', str(kit / 'production-recovery.sh'), run_id, '--apply'],
                                    env=environment, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b'Source-only kit', result.stderr)
            self.assertEqual(self.snapshot(root), before)


if __name__ == '__main__':
    unittest.main()
