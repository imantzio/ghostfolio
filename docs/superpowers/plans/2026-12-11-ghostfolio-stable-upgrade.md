# Ghostfolio 3.104.0 upgrade plan

The user requests upgrading the existing QA application to the latest stable Ghostfolio while retaining Market Analysis and decimal customizations. Latest stable verified against upstream releases and tag 3.104.0 (4e66c42c9383a9781b0e8da830ac0f381cf8e1c6). Production remains unchanged. Execute inline under the existing autonomous development/deployment authorization.

- [x] Merge stable upstream into the custom develop history. Combine upstream OAuth consent security with the isolated chart policy. Preserve custom Docker ARM64 build stages, chart asset hook and staging-image workflow.
- [x] Preserve the existing zero-minimum/eight-maximum quantity precision and value component behavior. Use upstream Node v22.24.0 via .nvmrc in CI. Inspect the additive Access.oauthRefreshTokenHash migration; retain existing analysis documents and QA data with --no-refresh.
- [x] Resolve dependency lock using CI-compatible npm10; validate Linux clean install, regenerate Prisma, run the full suite, lint, formatting and compilation. Add a real PineTS regression test for Binance symbol metadata (missing tickerid caused weekly request.security to resolve undefined); preserve selected layout through the initial frame handshake.
- [ ] Review the merged customization boundaries, commit and push develop, then use the existing CI/ARM64/staging pipeline. Verify version 3.104.0, actual charts and weekly indicator values, saved scripts/layouts, login, portfolio API and unchanged production IDs. Capture final QA screenshots and report commit, CI and digest.
