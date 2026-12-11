import copy
import importlib.util
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('release', Path(__file__).with_name('release.py'))
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)


def build():
    return {'schema_version': 1, 'repository': 'imantzio/ghostfolio',
            'source_sha': 'a' * 40, 'image': 'ghcr.io/imantzio/ghostfolio@sha256:' + 'b' * 64,
            'platform': 'linux/arm64', 'run_id': 123, 'run_attempt': 1,
            'workflow': '.github/workflows/build-code.yml', 'event': 'workflow_dispatch'}


def candidate():
    b = build()
    return {'schema_version': 1, 'build': b,
            'qa': {'source_sha': b['source_sha'], 'image': b['image'],
                   'verified_at': '2026-12-11T12:00:00Z', 'accepted_by': 'imantzio',
                   'checks': {name: True for name in release.QA_CHECKS}},
            'expected_production': {'source_sha': 'c' * 40,
                                    'image': 'ghcr.io/imantzio/ghostfolio@sha256:' + 'd' * 64}}


class CandidateTests(unittest.TestCase):
    def test_exact_qa_candidate_validates(self):
        release.validate_candidate(candidate())

    def test_unverified_or_different_qa_image_rejected(self):
        for field in ('image', 'source_sha'):
            c = candidate()
            c['qa'][field] = 'unexpected'
            with self.assertRaises(ValueError):
                release.validate_candidate(c)
        c = candidate()
        c['qa']['checks']['saved_documents'] = False
        with self.assertRaises(ValueError):
            release.validate_candidate(c)

    def test_wrong_repository_tag_platform_and_unknown_fields_rejected(self):
        for field, value in (('repository', 'other/repo'), ('image', 'ghcr.io/imantzio/ghostfolio:latest'),
                             ('platform', 'linux/amd64'), ('run_id', True), ('extra', 'value')):
            c = candidate()
            c['build'][field] = value
            with self.assertRaises(ValueError, msg=field):
                release.validate_candidate(c)

    def test_hash_detects_changed_candidate(self):
        c = candidate()
        digest = release.candidate_hash(c)
        release.check_hash(c, digest)
        c['expected_production']['source_sha'] = 'e' * 40
        with self.assertRaises(ValueError):
            release.check_hash(c, digest)

    def test_duplicate_json_keys_rejected(self):
        with self.assertRaises(ValueError):
            release.read_json(b'{"schema_version":1,"schema_version":2}')

    def test_failed_or_wrong_ci_run_rejected(self):
        b = build()
        run = {'id': 123, 'run_attempt': 1, 'head_sha': b['source_sha'],
               'head_branch': 'develop', 'event': 'workflow_dispatch', 'conclusion': 'success',
               'path': b['workflow'], 'repository': {'full_name': b['repository']}}
        release.validate_build_run(b, run)
        for field, value in (('conclusion', 'failure'), ('head_sha', 'e' * 40),
                             ('event', 'pull_request'), ('run_attempt', 2), ('path', 'other.yml')):
            changed = copy.deepcopy(run)
            changed[field] = value
            with self.assertRaises(ValueError, msg=field):
                release.validate_build_run(b, changed)

    def test_stale_production_rejected(self):
        c = candidate()
        release.validate_current_production(c, c['expected_production'])
        with self.assertRaises(ValueError):
            release.validate_current_production(c, dict(c['expected_production'], source_sha='e' * 40))

    def test_apply_stays_blocked_even_if_workflow_is_armed(self):
        for armed in ('', 'false', 'true'):
            with self.assertRaisesRegex(ValueError, 'backend|armed'):
                release.require_backend(armed)

    def test_prepare_writes_hash_named_candidate_without_overwrite(self):
        with tempfile.TemporaryDirectory() as directory:
            c = candidate()
            destination = release.write_candidate(c, Path(directory))
            self.assertEqual(destination.name, release.candidate_hash(c) + '.json')
            self.assertEqual(release.read_json(destination.read_bytes()), c)
            with self.assertRaises(FileExistsError):
                release.write_candidate(c, Path(directory))


if __name__ == '__main__':
    unittest.main()
