# QA release preparation

## Browser release flow

Commit and push application changes to `develop` with GitHub Desktop. In Actions,
run **Deploy QA** from `main`. That trusted workflow builds `develop` through the
existing CI/ARM64 workflow and deploys its exact digest to QA, preserving the QA
database. Its summary links to QA and to the next release action.

After testing QA, run **Request production release** from `main`, select the QA
acceptance checkbox, and leave verification-only unchecked. It reads the image
actually installed on the Pi, registers and verifies its candidate artifact, and
links to the protected production approval. Select **Review deployments ->
production -> Approve and deploy** there. No terminal commands or artifact IDs
are needed for this flow.

The separate `qa` environment permits only trusted `main` workflows and holds a
QA-only forced-command SSH identity. It reuses the SSH-only Tailscale network
credential but never receives the production deployment SSH key. The QA backend
cannot invoke production deployment; it can only deploy staging or return public
source/image metadata. Production retains its existing independent approval gate.

Verification-only prepares and checks a candidate without requesting a production
deployment. This is the safe end-to-end configuration test after QA setup.

## Operator shortcut on the Pi

After the existing QA deployment command finishes and you have tested login,
portfolio, Market Analysis, saved documents and cancellation, run:

```sh
python3 scripts/release/prepare-qa-release.py --build-run-id <successful-QA-CI-run-ID> --accept-qa --publish
```

Run this from a clean, current `main` tooling checkout on the Pi, with the existing
operator GitHub CLI authentication and Docker access. It checks that the build's
immutable digest is actually installed in QA, records current production,
registers a hash-named candidate on `main`, waits for candidate preparation,
verifies its immutable artifact and opens a protected production promotion run.
It prints the exact approval URL. It never directly deploys or migrates a database.

`--accept-qa` is your explicit acceptance of the listed tests, not an automated
claim that the script ran them. Omit `--publish` for a read-only preview. An already
live candidate is refused. If interrupted after dispatch, inspect Actions before
retrying; never create competing approvals blindly. The detailed preparation
steps below remain available for operators who want to inspect each input.

This toolkit prepares and validates an exact QA candidate and includes the future
approval-aware promotion command. **Production is disabled until a separately
authorized bootstrap and rehearsal.** Nothing here installs software, creates
GitHub environments, sets arm variables or changes the live Pi.

## Prepare a candidate

The manually dispatched `build-code.yml` publishes `build-manifest-<run_attempt>`
after successful CI and ARM64 publication. Download its `build-manifest.json`.
Older builds without this artifact cannot enter this flow.

Deploy that exact digest to QA using the existing QA procedure. Record the
installed source/image and completed checks in `qa.json`:

```json
{
  "source_sha": "<exact 40-character build SHA>",
  "image": "ghcr.io/imantzio/ghostfolio@sha256:<exact tested digest>",
  "verified_at": "2026-12-11T12:00:00Z",
  "accepted_by": "imantzio",
  "checks": {
    "login": true,
    "portfolio": true,
    "market_analysis": true,
    "saved_documents": true,
    "cancellation": true
  }
}
```

This file records the operator's QA acceptance; it is not an automated or signed
QA attestation. Complete the checks against the installed image before recording
acceptance. Store screenshots and private evidence separately; never commit
credentials, portfolio data, database dumps or private logs.

Record the expected current production source SHA and digest in `production.json`:

```json
{
  "source_sha": "<current production source SHA>",
  "image": "ghcr.io/imantzio/ghostfolio@sha256:<current production digest>"
}
```

With GitHub CLI authenticated for repository/Actions read access:

```sh
python3 scripts/release/release.py prepare --build build-manifest.json --qa qa.json --production production.json
python3 -B -m unittest discover -s scripts/release -p 'test_*.py'
```

Preparation checks the successful GitHub build run, its repository, source SHA,
workflow, event, attempt and published manifest. It derives the candidate image
from that manifest, requires matching QA evidence, and creates
`releases/candidates/<canonical-SHA256>.json` without overwriting existing files.
The hash covers canonical JSON, so formatting alone does not change it.

Review and commit only that candidate record together with the approved release
source changes. Make the release workflow and reviewed candidate available on
`main` through the repository's normal review process. This does not move the
`production` branch. In Actions, run **Release tested QA candidate -> prepare** with
the committed candidate path. The successful run publishes `qa-candidate`; retain
its run ID, artifact ID and candidate SHA256. These identify one immutable artifact;
no moving image tag or arbitrary image input is accepted by promotion.

## Promotion after bootstrap

**Release tested QA candidate -> promote** accepts those three identifiers. It
checks the candidate publisher, exact candidate hash and current CI provenance.
It fails before requesting approval while `GHOSTFOLIO_PRODUCTION_ARMED` is absent.
After explicit enablement, its protected `production` job requests approval,
re-fetches the same candidate and connects an ephemeral runner to the existing
private tailnet. It sends a small authorization request over SSH using a dedicated
release key and a pinned Ed25519 host key. It sends no image input or credentials
in that request.

The Pi command independently checks the active GitHub workflow/run/attempt, the
run title binding the exact candidate artifact/hash, the protected production
environment and the operator's approval. It re-fetches the candidate and build
provenance. Under the existing shared production lock it verifies the expected
current source/image and available ARM64 images, and consumes the authorization.
It durably saves approval, candidate, previous release settings, image and backup
identity before stopping only Ghostfolio. It takes a fresh backup, fully restores
it into an isolated verification database, records its hash, runs candidate Prisma
migrations, updates only the Ghostfolio image setting and recreates only that
service. Health, exact image, fresh authenticated login, portfolio/documents API
and unchanged unrelated container identities must pass. Private API responses are
not included in release records. The workflow retains the result and then
fast-forwards the GitHub production branch, checking its expected old source.
Branch-update failure means the application deployed but source promotion needs
review; it does not trigger database recovery.

Every release phase is recorded before its operation. An interrupted or failed
release leaves `active.json`, blocking subsequent apply until inspection. A used
run/attempt cannot be replayed. Promotion reruns are rejected: create a fresh
workflow dispatch to obtain a new environment approval; run-wide approval history
is never accepted for attempt 2 or later. Recovery is never automatic; database restoration
still requires separate authorization. The command ignores SSH hangup signals so
an ordinary connection loss can finish locally; operators must inspect durable
state before retrying. Dry runs perform read-only checks without lock/state,
permission or service changes.

## Bootstrap prerequisites - not performed by this change

Configure the GitHub `production` environment with `imantzio` required, administrator
bypass disabled, and only the `main` branch permitted. A sole operator needs
self-review allowed. Make the reviewed release workflow available on `main`.

Install reviewed source copies only after separate authorization. The backend
expects `approved-release.py`, `release.py` and `production-common.sh` together in
the existing deployment-kit directory, beside its trusted `deploy.env`. Keep code
and configuration protected from the restricted SSH identity. The corrected
legacy deploy/recovery scripts remain separately apply-blocked; they are reference
sources for the reviewed manual recovery procedure, not the automated entry point.

The backend reads a private, mode-600 `approved-release-config.json`:

```json
{
  "schema_version": 1,
  "armed": false,
  "rehearsal_record": "/absolute/private/rehearsal.json",
  "github_token_file": "/absolute/private/github-read-token",
  "smoke_token_file": "/absolute/private/production-smoke-access-token",
  "smoke_base_url": "https://your-existing-production-host"
}
```

The GitHub token must read this repository's Actions, artifacts and environment
protection/review metadata; it needs no source-write permission on the Pi. The
smoke token is a dedicated production user's stable access token; the backend logs
in to obtain a fresh short-lived bearer token. No token is written to release
records or command arguments. Preserve the existing production environment and
existing backup directory. At least 1 GiB free backup space is required; the full
restore still checks actual backup usability. Confirm enough total space during
rehearsal for the real database size.

Rehearse backup restore, candidate migrations/normal startup, old-image recovery,
failed phases and interruption on disposable data while preserving regular QA.
The private rehearsal record must contain `status: "passed"` and the exact
`toolkit_sha256` printed by `approved-release.py --toolkit-sha256`. Editing the
installed backend/common/candidate-validator code invalidates this binding. No
record or arm switch is generated automatically by this source change.

Use a new restricted SSH key. Its authorized-key entry must force the root-owned
release dispatcher, disable shell/PTY/forwarding and accept only the two exact
commands described below. Do not reuse the operator's SSH key. A representative entry
for later operator review is:

```text
restrict,command="/usr/local/sbin/ghostfolio-release-dispatch" ssh-ed25519 <dedicated-release-public-key>
```

Configure tailnet OAuth access for an ephemeral `tag:ghostfolio-release` runner,
with ACL access only to the intended Pi's SSH port. This uses the existing tailnet
and adds no persistent Pi service or public self-hosted runner. Store
`RELEASE_TAILSCALE_CLIENT_ID`, `RELEASE_TAILSCALE_CLIENT_SECRET`, `RELEASE_SSH_KEY`
and the pinned `RELEASE_SSH_KNOWN_HOSTS` as production-environment secrets. Set
`RELEASE_SSH_HOST` and `RELEASE_SSH_USER` there as variables. Verify actual host-key
identity through the existing trusted connection, never unverified key scanning.

After the exact installed toolkit passes rehearsal and the environment/SSH/ACL
checks pass, an explicitly authorized operator may set backend `armed: true`,
`GHOSTFOLIO_BACKEND_PROTOCOL=1` and `GHOSTFOLIO_PRODUCTION_ARMED=true`. These settings
are absent by default and this source does not configure them. A missing backend,
credential, approval, candidate or rehearsal fails closed.

The Python tests run offline with mocked GitHub artifacts and deployment commands,
including mutation-before-approval rejection, stale images, no-write dry runs,
early recovery metadata on migration failure and no automatic database restore.
On Linux they additionally use isolated shell fixtures. The quick Linux test job
in `build-code.yml` must pass before publishing an ARM64 staging image. These tests
do not replace the required live recovery rehearsal.

## Protected installation and connectivity probe

For the installed backend, code and parent directories live under root-owned
`/opt/ghostfolio-release`. A root-owned `production-paths.env` explicitly sets the
existing Compose root, source checkout, backup directory and shared production
state path; installation location never changes the Compose project. The installed
dispatcher wrappers are also covered by `toolkit_sha256`.

The dedicated SSH account has no Docker group and cannot modify backend code,
configuration or authorized keys. The forced dispatcher accepts exactly `promote`
and `ghostfolio-release-probe`; fixed sudo commands select the corresponding
backend mode. The read-only probe reports protocol, armed state and toolkit hash,
without reading credentials, verifying approval or entering the engine.

The workflow's `probe` operation uses the same protected environment, private
runner connection and pinned SSH key as promotion, but invokes only this probe.
It works while production is disarmed and is the connectivity check before
arming. It does not prepare a candidate or change production services.

The runner probe also checks only the configured Pi: TCP 22 must connect and TCP
3333/3334 must not connect. A closed or loopback-bound port alone is not proof of
an ACL restriction; the QA port is the meaningful denial test while QA is listening
on the tailnet. Confirm that endpoint is running when interpreting the result.

Source promotion uses a separate production-environment secret,
`RELEASE_SOURCE_PROMOTION_TOKEN`: a fine-grained GitHub token restricted to this
repository with Contents read/write and Workflows write permission. This supports
fast-forwarding a candidate that also changes workflow files. The built-in
`GITHUB_TOKEN` does not provide that workflow permission. The Pi's read credential
remains separate. Renew this environment secret before its configured expiry.

Both `probe` and the approved promotion job require the source token and verify
its GitHub read access. Promotion checks it before changing the application.
That read check detects missing, expired or invalid credentials; the configured
write permissions are still required for the final branch update. If that final
update fails after the application succeeds, do not redeploy: inspect the saved
production result and repair only the source ref by a verified non-force update.
