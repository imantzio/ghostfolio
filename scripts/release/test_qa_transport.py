import unittest
from test_release import build, candidate
import qa_transport as client


class QaTransportTests(unittest.TestCase):
    def test_state_response_allows_only_public_release_identity(self):
        b = build()
        value = {'qa': {'build_run_id': b['run_id'], 'source_sha': b['source_sha'], 'image': b['image']},
                 'production': candidate()['expected_production']}
        client.validate_response('state', value)
        value['token'] = 'must not be returned'
        with self.assertRaises(ValueError):
            client.validate_response('state', value)

    def test_deploy_response_must_match_requested_build(self):
        b = build()
        value = {'status': 'success', 'build_run_id': b['run_id'], 'source_sha': b['source_sha'], 'image': b['image']}
        client.validate_response('deploy', value, b['run_id'])
        with self.assertRaisesRegex(ValueError, 'different build'):
            client.validate_response('deploy', value, b['run_id'] + 1)

    def test_request_contains_only_dispatch_identity(self):
        env = {'GITHUB_RUN_ID': '123', 'GITHUB_RUN_ATTEMPT': '1', 'GITHUB_SHA': 'a' * 40}
        self.assertEqual(set(client.request_data('state', None, env)), {'schema_version', 'run_id', 'run_attempt', 'workflow_sha'})
        self.assertEqual(client.request_data('deploy', 456, env)['build_run_id'], 456)
        with self.assertRaises(ValueError):
            client.request_data('deploy', None, env)


if __name__ == '__main__':
    unittest.main()
