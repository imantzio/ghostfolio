import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from test_release import candidate, release

SPEC = importlib.util.spec_from_file_location('ssh_promote', Path(__file__).with_name('ssh-promote.py'))
client = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(client)


class TransportTests(unittest.TestCase):
    def test_backend_rejection_is_reported_without_unrelated_stderr(self):
        stderr = b'private unrelated diagnostics\nRelease refused: Production environment approval is missing\n'
        self.assertEqual(client.failure_message(stderr),
                         'Production backend rejected release: Production environment approval is missing')
        self.assertNotIn('private unrelated', client.failure_message(stderr))

    def test_unknown_ssh_failure_does_not_expose_raw_stderr(self):
        self.assertEqual(client.failure_message(b'unknown private SSH diagnostic'),
                         'Release command failed or disconnected; inspect durable Pi state before retrying')

    def test_pinned_host_stdin_authorization_and_result_binding(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            c = candidate()
            manifest = release.write_candidate(c, root)
            output = root / 'result.json'
            response = {'status': 'success', 'release_id': 'fixture', 'candidate_sha256': release.candidate_hash(c),
                        'source_sha': c['build']['source_sha'], 'image': c['build']['image']}
            paths = []
            def ssh(args, **kwargs):
                self.assertIn('StrictHostKeyChecking=yes', args)
                self.assertIn('IdentitiesOnly=yes', args)
                self.assertIn('-T', args)
                self.assertEqual(args[-1], 'promote')
                key = Path(args[args.index('-i') + 1])
                self.assertTrue(key.is_file())
                paths.append(key)
                request = release.read_json(kwargs['input'])
                self.assertEqual(request['candidate_sha256'], release.candidate_hash(c))
                self.assertEqual(request['run_id'], 900)
                self.assertNotIn('image', request)
                self.assertNotIn('token', request)
                return subprocess.CompletedProcess(args, 0, release.canonical(response), b'')
            environment = {'GHOSTFOLIO_PRODUCTION_ARMED': 'true', 'GHOSTFOLIO_BACKEND_PROTOCOL': '1',
                           'RELEASE_SSH_HOST': '100.81.41.77', 'RELEASE_SSH_USER': 'release',
                           'RELEASE_SSH_KEY': '-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n-----END OPENSSH PRIVATE KEY-----',
                           'RELEASE_SSH_KNOWN_HOSTS': '100.81.41.77 ssh-ed25519 fixture',
                           'GITHUB_RUN_ID': '900', 'GITHUB_RUN_ATTEMPT': '1', 'GITHUB_SHA': 'f' * 40}
            arguments = ['ssh-promote.py', '--candidate', str(manifest), '--candidate-run', '789',
                         '--candidate-artifact', '456', '--sha256', release.candidate_hash(c), '--output', str(output)]
            with patch.dict(os.environ, environment), patch('sys.argv', arguments), \
                 patch.object(client.subprocess, 'run', side_effect=ssh), patch('builtins.print'):
                client.main()
            self.assertEqual(release.read_json(output.read_bytes()), response)
            self.assertFalse(paths[0].exists())

    def test_read_only_probe_uses_no_arming_gate_or_candidate(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / 'probe.json'
            environment = {'RELEASE_SSH_HOST': '100.81.41.77', 'RELEASE_SSH_USER': 'release',
                           'RELEASE_SSH_KEY': '-----BEGIN OPENSSH PRIVATE KEY-----fixture',
                           'RELEASE_SSH_KNOWN_HOSTS': '100.81.41.77 ssh-ed25519 fixture'}
            response = {'protocol': 1, 'armed': False, 'toolkit_sha256': 'a' * 64}
            def ssh(args, **kwargs):
                self.assertEqual(args[-1], 'ghostfolio-release-probe')
                self.assertEqual(kwargs['input'], b'')
                self.assertIn('StrictHostKeyChecking=yes', args)
                return subprocess.CompletedProcess(args, 0, release.canonical(response), b'')
            with patch.dict(os.environ, environment), patch('sys.argv', ['ssh-promote.py', '--probe', '--output', str(output)]), patch.object(client.subprocess, 'run', side_effect=ssh), patch.object(client.release, 'require_backend', side_effect=AssertionError('probe entered apply gate')), patch('builtins.print'):
                client.main()
            self.assertEqual(release.read_json(output.read_bytes()), response)

    def test_source_ready_flag_is_explicit(self):
        release.require_backend('true', '1')
        for armed, protocol in (('', '1'), ('false', '1'), ('true', ''), ('true', '2')):
            with self.assertRaises(ValueError):
                release.require_backend(armed, protocol)


if __name__ == '__main__':
    unittest.main()
