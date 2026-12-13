import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch
from test_release import build, candidate, release

SPEC = importlib.util.spec_from_file_location('prepare_qa', Path(__file__).with_name('prepare-qa-release.py'))
helper = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(helper)


class PrepareQaTests(unittest.TestCase):
    def test_versioned_dispatch_uses_exact_response_run_id(self):
        with patch.object(helper, 'mutate', return_value={'workflow_run_id': 900}), \
             patch.object(helper.release, 'api', side_effect=AssertionError('no discovery polling needed')):
            run = helper.dispatch({'operation': 'prepare'}, 'title')
        self.assertEqual(run, {'id': 900, 'html_url': 'https://github.com/imantzio/ghostfolio/actions/runs/900'})

    def test_records_only_exact_installed_qa_image_and_current_production(self):
        c = helper.make_candidate(build(), build()['image'], candidate()['expected_production'], '2026-12-12T22:00:00Z')
        release.validate_candidate(c)
        self.assertEqual(c['expected_production'], candidate()['expected_production'])

    def test_refuses_a_build_not_currently_installed_in_qa(self):
        with self.assertRaisesRegex(ValueError, 'installed QA image'):
            helper.make_candidate(build(), 'ghcr.io/imantzio/ghostfolio@sha256:' + 'e' * 64,
                                  candidate()['expected_production'], '2026-12-12T22:00:00Z')

    def test_refuses_redeploying_the_already_live_candidate(self):
        with self.assertRaisesRegex(ValueError, 'already in production'):
            helper.make_candidate(build(), build()['image'],
                                  {'source_sha': build()['source_sha'], 'image': build()['image']},
                                  '2026-12-12T22:00:00Z')

    def test_publish_is_hash_named_and_does_not_overwrite_existing_file(self):
        c = candidate()
        calls = []
        def mutate(endpoint, method, payload):
            calls.append((endpoint, method, payload))
            return {'commit': {'sha': 'f' * 40}}
        with patch.object(helper, 'mutate', side_effect=mutate):
            path, sha = helper.publish_candidate(c)
        self.assertEqual(path, 'releases/candidates/' + release.candidate_hash(c) + '.json')
        self.assertEqual(sha, 'f' * 40)
        self.assertEqual(calls[0][1], 'PUT')
        self.assertEqual(calls[0][2]['branch'], 'main')
        self.assertNotIn('sha', calls[0][2])

    def test_matching_run_requires_main_exact_title_time_and_dispatch(self):
        run = {'id': 42, 'head_branch': 'main', 'head_sha': 'f' * 40, 'display_title': 'prepare candidate path from /',
               'created_at': '2026-12-12T22:00:01Z', 'event': 'workflow_dispatch'}
        self.assertTrue(helper.matches_run(run, run['display_title'], '2026-12-12T22:00:00Z'))
        self.assertTrue(helper.matches_run(dict(run, head_sha='e' * 40), run['display_title'], '2026-12-12T22:00:00Z'))
        for field, value in [('head_branch', 'develop'), ('display_title', 'another candidate'),
                             ('event', 'push'), ('created_at', '2026-12-12T21:59:59Z')]:
            altered = dict(run, **{field: value})
            self.assertFalse(helper.matches_run(altered, run['display_title'], '2026-12-12T22:00:00Z'))

    def test_qa_acceptance_required_before_any_external_work(self):
        with patch('sys.argv', ['prepare-qa-release.py', '--build-run-id', '123']), \
             patch.object(helper.release, 'api', side_effect=AssertionError('unexpected network call')), \
             patch('sys.stderr'):
            with self.assertRaises(SystemExit) as result:
                helper.main()
        self.assertEqual(result.exception.code, 2)

    def test_prepared_artifact_is_bound_before_requesting_promotion(self):
        c = candidate()
        with patch.object(helper, 'publish_candidate', return_value=('path', 'f' * 40)), \
             patch.object(helper, 'dispatch', side_effect=[{'id': 42, 'html_url': 'prepare-url'}, {'html_url': 'approve-url'}]) as dispatch, \
             patch.object(helper.subprocess, 'run'), patch('builtins.print'), \
             patch.object(helper.release, 'api', side_effect=[{'artifacts': [{'id': 55, 'name': 'qa-candidate', 'expired': False}]}, {'object': {'sha': 'e' * 40}}]), \
             patch.object(helper.release, 'fetch_candidate', return_value=c) as fetch:
            helper.request_release(c)
        fetch.assert_called_once_with(42, 55, release.candidate_hash(c))
        self.assertEqual(dispatch.call_args_list[1].args[0], {
            'operation': 'promote', 'candidate_run_id': '42', 'candidate_artifact_id': '55',
            'candidate_sha256': release.candidate_hash(c)})

    def test_unverified_prepared_artifact_cannot_request_promotion(self):
        with patch.object(helper, 'publish_candidate', return_value=('path', 'f' * 40)), \
             patch.object(helper, 'dispatch', return_value={'id': 42, 'html_url': 'prepare-url'}) as dispatch, \
             patch.object(helper.subprocess, 'run'), patch('builtins.print'), \
             patch.object(helper.release, 'api', return_value={'artifacts': [{'id': 55, 'name': 'qa-candidate', 'expired': False}]}), \
             patch.object(helper.release, 'fetch_candidate', side_effect=ValueError('bad artifact')):
            with self.assertRaisesRegex(ValueError, 'bad artifact'):
                helper.request_release(candidate())
        self.assertEqual(dispatch.call_count, 1)

    def test_verification_mode_stops_before_production_dispatch(self):
        c = candidate()
        with patch.object(helper, 'publish_candidate', return_value=('path', 'f' * 40)), \
             patch.object(helper, 'dispatch', return_value={'id': 42, 'html_url': 'prepare-url'}) as dispatch, \
             patch.object(helper.subprocess, 'run'), patch('builtins.print'), \
             patch.object(helper.release, 'api', return_value={'artifacts': [{'id': 55, 'name': 'qa-candidate', 'expired': False}]}), \
             patch.object(helper.release, 'fetch_candidate', return_value=c):
            result = helper.request_release(c, request_promotion=False)
        self.assertEqual(dispatch.call_count, 1)
        self.assertNotIn('promotion_url', result)
        self.assertEqual(result['candidate_run_id'], 42)


if __name__ == '__main__':
    unittest.main()
