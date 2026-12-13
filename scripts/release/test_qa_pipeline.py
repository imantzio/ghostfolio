"""Run only the QA pipeline's image gate, with no Docker daemon or network."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest


PIPELINE = Path(__file__).with_name('pi') / 'qa-pipeline.sh'
REPOSITORY = 'ghcr.io/imantzio/ghostfolio'
PIN = REPOSITORY + '@sha256:' + 'a' * 64
OTHER_PIN = REPOSITORY + '@sha256:' + 'b' * 64
SHA = 'c' * 40
TAG = REPOSITORY + ':staging-' + SHA


@unittest.skipIf(os.name == 'nt', 'Shell fixtures require Linux Bash')
class QaPipelineImageTests(unittest.TestCase):
    def run_image_gate(self, pin=None, *, resolved=PIN, architecture='arm64', pull_status=0):
        # These existing stage boundaries keep all backup/restore/deploy commands out
        # of the fixture. The real shell image gate is executed without rewriting it.
        source = PIPELINE.read_text(encoding='utf-8')
        start = source.index('step=2; stage=image;')
        end = source.index('step=3; stage=backup;', start)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            calls = root / 'docker-calls'
            result_file = root / 'verified-image'
            docker = root / 'docker'
            docker.write_text('''#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> "$DOCKER_CALLS"
if [[ "$1" == pull && "$#" == 2 ]]; then
  exit "$MOCK_PULL_STATUS"
elif [[ "$1 $2" == 'image inspect' && "$#" == 5 && "$4" == --format ]]; then
  case "$5" in
    '{{.Architecture}}') printf '%s\\n' "$MOCK_ARCHITECTURE";;
    '{{index .RepoDigests 0}}') printf '%s\\n' "$MOCK_RESOLVED_DIGEST";;
    *) exit 91;;
  esac
else
  echo 'Fixture refuses commands outside the image gate' >&2
  exit 92
fi
''', encoding='utf-8')
            docker.chmod(0o700)
            env = dict(os.environ, PATH=str(root) + os.pathsep + os.environ['PATH'],
                       STAGING_IMAGE_REPOSITORY=REPOSITORY, SHA=SHA,
                       STAGING_SECRET_FILE='/fixture/secret-not-read', DOCKER_CALLS=str(calls),
                       MOCK_ARCHITECTURE=architecture, MOCK_RESOLVED_DIGEST=resolved,
                       MOCK_PULL_STATUS=str(pull_status), RESULT_FILE=str(result_file))
            env.pop('STAGING_IMAGE_DIGEST', None)
            if pin is not None:
                env['STAGING_IMAGE_DIGEST'] = pin
            script = ('set -Eeuo pipefail\nreport() { :; }\n' + source[start:end] +
                      '\nprintf "%s\\n" "$STAGING_IMAGE" > "$RESULT_FILE"\n')
            result = subprocess.run(['bash', '-c', script], env=env, capture_output=True,
                                    text=True, timeout=10)
            return (result, calls.read_text().splitlines() if calls.exists() else [],
                    result_file.read_text().strip() if result_file.exists() else None)

    def assert_rejected(self, result, verified_image):
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIsNone(verified_image, 'An unverified image passed the deployment gate')

    def test_exact_pin_is_pulled_inspected_and_exported_without_using_tag(self):
        result, calls, image = self.run_image_gate(PIN)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(image, PIN)
        self.assertEqual(calls, ['pull ' + PIN,
                                'image inspect ' + PIN + ' --format {{.Architecture}}',
                                'image inspect ' + PIN + ' --format {{index .RepoDigests 0}}'])

    def test_absent_or_empty_pin_preserves_commit_tag_resolution(self):
        for pin in (None, ''):
            with self.subTest(pin=pin):
                result, calls, image = self.run_image_gate(pin)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual(image, PIN)
                self.assertEqual(calls, ['pull ' + TAG,
                                        'image inspect ' + TAG + ' --format {{.Architecture}}',
                                        'image inspect ' + TAG + ' --format {{index .RepoDigests 0}}'])

    def test_invalid_pin_is_rejected_before_any_docker_command(self):
        invalid = [
            'ghcr.io/another/ghostfolio@sha256:' + 'a' * 64,
            'ghcrXio/imantzio/ghostfolio@sha256:' + 'a' * 64,
            REPOSITORY + ':staging-' + SHA,
            REPOSITORY + ':latest',
            REPOSITORY + '@sha256:' + 'a' * 63,
            REPOSITORY + '@sha256:' + 'a' * 65,
            REPOSITORY + '@sha256:' + 'A' * 64,
            REPOSITORY + '@sha256:' + 'g' * 64,
            REPOSITORY + '@sha512:' + 'a' * 64,
            REPOSITORY + '@sha256:',
            PIN + '\n',
            ' ' + PIN,
            PIN + ':extra',
        ]
        for pin in invalid:
            with self.subTest(pin=pin):
                result, calls, image = self.run_image_gate(pin)
                self.assert_rejected(result, image)
                self.assertEqual(calls, [], 'Invalid pin reached Docker')

    def test_resolved_hash_must_match_exact_pin_before_deployment(self):
        result, calls, image = self.run_image_gate(PIN, resolved=OTHER_PIN)
        self.assert_rejected(result, image)
        self.assertEqual(calls[0], 'pull ' + PIN)

    def test_resolved_repository_must_match_before_deployment(self):
        resolved = 'ghcr.io/another/ghostfolio@sha256:' + 'a' * 64
        for pin in (None, PIN):
            with self.subTest(pin=pin):
                result, _, image = self.run_image_gate(pin, resolved=resolved)
                self.assert_rejected(result, image)

    def test_arm64_gate_applies_to_pin_and_tag(self):
        for pin in (None, PIN):
            with self.subTest(pin=pin):
                result, calls, image = self.run_image_gate(pin, architecture='amd64')
                self.assert_rejected(result, image)
                self.assertEqual(len(calls), 2, 'Non-arm64 image advanced past architecture gate')

    def test_failed_pull_cannot_reuse_local_image(self):
        result, calls, image = self.run_image_gate(PIN, pull_status=1)
        self.assert_rejected(result, image)
        self.assertEqual(calls, ['pull ' + PIN])


if __name__ == '__main__':
    unittest.main()
