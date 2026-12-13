import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch
from test_release import build, candidate, release

SPEC = importlib.util.spec_from_file_location('browser_release', Path(__file__).with_name('browser-release.py'))
browser = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(browser)


class BrowserReleaseTests(unittest.TestCase):
    def test_dispatch_uses_response_run_id_and_versioned_api(self):
        with patch.object(browser, 'mutate', return_value={'workflow_run_id': 123, 'html_url': 'https://github.com/imantzio/ghostfolio/actions/runs/123'}) as mutate:
            self.assertEqual(browser.dispatch_build(), 123)
        self.assertEqual(mutate.call_args.args[2], {'ref': 'develop'})

    def test_dispatch_without_run_id_fails_before_deployment(self):
        with patch.object(browser, 'mutate', return_value={}):
            with self.assertRaisesRegex(ValueError, 'run ID'):
                browser.dispatch_build()

    def test_candidate_requires_exact_backend_qa_identity(self):
        b = build()
        state = {'qa': {'build_run_id': b['run_id'], 'source_sha': b['source_sha'], 'image': b['image']},
                 'production': candidate()['expected_production']}
        with patch.object(browser, 'load_build', return_value=b), patch.object(browser.release, 'api', return_value={'object': {'sha': state['production']['source_sha']}}):
            release.validate_candidate(browser.from_state(state))
            state['qa']['source_sha'] = 'e' * 40
            with self.assertRaisesRegex(ValueError, 'QA source'):
                browser.from_state(state)

    def test_candidate_rejects_production_source_drift(self):
        b = build()
        state = {'qa': {'build_run_id': b['run_id'], 'source_sha': b['source_sha'], 'image': b['image']},
                 'production': candidate()['expected_production']}
        with patch.object(browser, 'load_build', return_value=b), patch.object(browser.release, 'api', return_value={'object': {'sha': 'e' * 40}}):
            with self.assertRaisesRegex(ValueError, 'Production source'):
                browser.from_state(state)

    def test_owner_qa_acceptance_required(self):
        with self.assertRaises(ValueError):
            browser.require_acceptance(False, 'imantzio')
        with self.assertRaises(ValueError):
            browser.require_acceptance(True, 'someone-else')
        browser.require_acceptance(True, 'imantzio')

    def test_request_metadata_is_public_and_bound_to_candidate(self):
        c = candidate()
        location = {'candidate_run_id': 123, 'candidate_artifact_id': 456,
                    'candidate_sha256': release.candidate_hash(c),
                    'promotion_url': 'https://github.com/imantzio/ghostfolio/actions/runs/789'}
        result = browser.request_metadata(c, location)
        self.assertEqual(result['source_sha'], c['build']['source_sha'])
        self.assertFalse(result['verify_only'])
        self.assertEqual(set(result), set(location) | {'source_sha', 'image', 'verify_only'})
        location['promotion_url'] = 'https://example.com/789'
        with self.assertRaises(ValueError):
            browser.request_metadata(c, location)

    def test_verification_metadata_cannot_claim_a_production_request(self):
        c = candidate()
        result = browser.request_metadata(c, {'candidate_run_id': 123, 'candidate_artifact_id': 456,
                                             'candidate_sha256': release.candidate_hash(c)})
        self.assertTrue(result['verify_only'])
        self.assertNotIn('promotion_url', result)


if __name__ == '__main__':
    unittest.main()
