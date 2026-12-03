# BrowserDeck Factory State

> Durable session state. Keep this under one screen. The queue is
> `docs/ROADMAP.md`; detailed evidence is `docs/PHASE_REPORTS.md`. Chat history
> is not a state store.

- Last updated: 2026-12-03
- Current focus: BrowserDeck 1.2.0 is released (BD-001 done) and the dependency warning cleanup is complete (BD-023 done). No codeable `NEXT` remains; BD-003 needs a human profiling run.
- Next up: BD-003 (manual profiling). BD-002 is owner-blocked; BD-009 needs Apple Developer credentials.
- Blockers: BD-003 needs a human profiling run; BD-002 manual VoiceOver pass deprioritized; BD-009 needs a paid Apple Developer account; BD-010 is deferred by `SPEC.md` §19.
- Last recorded verification: 2026-12-03 — fresh `npm ci` has no deprecation/install-script warnings; `npm audit` is 1 high build-only `tar` (runtime 0); `make check` PASS (202 unit tests); `npm run test:e2e` PASS (5 tests, 39.1 s); arm64/universal packaging and a packaged launch PASS.
- Last docs change: 2026-12-03 — recorded BD-023 and ADR-084 (patched build-dependency overrides, tar 7 exception).

## Working rules

- Read `AGENTS.md`, this file, `docs/ROADMAP.md`, the relevant `SPEC.md` sections, and the relevant skills before editing.
- Work one roadmap task at a time. `BLOCKED` and `IDEA` tasks are not eligible for `/next`.
- Update the roadmap status/evidence and this file after each slice. Keep `docs/PHASE_REPORTS.md` as the detailed log.
- Never publish, sign, commit, or push without explicit approval.
- Native-view, IPC, session, and workspace changes require a running-app check; pure logic changes require unit tests first.

## Session notes

- 2026-11-23: Merged `main` (`cac3e26`, 1.2.0) into `dev` (`7cd15b9`, 1.1.0 plus agent workflow). The only conflict was `docs/PHASE_REPORTS.md`; both tails were kept.
- 2026-11-23: `make check`, `npm run build`, and `npm run test:e2e` passed after the merge. The e2e run covers the accessibility/axe suite, the main integration path, and the many-pane Canvas menu coverage.
- 2026-11-23: `origin/dev` includes the 1.2.0 merge and BD-004 through BD-008. `dev` with BD-019 through BD-022 is pushed to `origin/dev`. 1.2.0 is published (GitHub `v1.2.0`, Homebrew cask 1.2.0).
- 2026-11-23: BD-004 added `addressSecurityState`, a persistent **Not secure** warning for remote HTTP panes, accessible label/tooltip, narrow-width icon fallback, URL unit tests, and targeted e2e.
- 2026-11-23: BD-002 was deprioritized by the owner. The manual VoiceOver spoken-order pass remains unverified and is recorded as blocked rather than silently removed.
- 2026-11-23: BD-005 added a trusted-shell notice for unexpected self-closed panes, with normal close kept silent. Targeted e2e covers normal close, notice text/dismissal, and cleanup.
- 2026-11-23: BD-006 compacted the inline custom viewport editor at 320 px, hid redundant load-error text at the narrowest width, and added a 720 × 520 / 320 px e2e check for overflow, focus order, and light/dark rendering.
- 2026-11-23: BD-007 re-checked the dependency tree. The runtime audit is clean; the six moderate `minimatch` advisories remain build-only with no stable non-breaking upstream fix. ADR-080 accepts the risk with a release-time review trigger, and `package:dir` still succeeds.
- 2026-11-23: BD-008 added the Workspaces dialog transfer note and accessible description, updated the README capability copy, and verified the dialog in light/dark plus all local README links.
- 2026-11-23: BD-019 added quiet Star and Sponsor toolbar actions with a fixed repository/sponsor allowlist, main-process external open, unit/e2e/accessibility coverage, and a 720 px containment check.
- 2026-12-02: BD-020 made Fit all avoid the Overview minimap and canvas bar, balanced margins, and removed the duplicate Responsive caption. E2E in-pane clicks now use native input because Playwright CDP input ignores pane emulation scale. Committed and pushed on `dev`.
- 2026-12-02: BD-021 wraps new panes into an aspect-matched grid (16 bulk panes fit at ~30%), keeps last good snapshots for hidden views, auto-collapses the overview, keeps header targets ≥ 24 px at low zoom (compact/label chrome), and tightens the bottom bar. Committed and pushed on `dev`.
- 2026-12-02: BD-022 parks native views beneath the shell until they have rendered at the current size/scale (zoom-end flicker and unfitted first paint fixed); same-document navigations stay live. Committed and pushed on `dev`.
- 2026-12-02: Released 1.2.0. PR #57 merged `dev` to `main` (`775039d`); GitHub release `v1.2.0`; tap commit `310a423`; brew fetch/install verified. Build-only audit advisories accepted in ADR-083.
- 2026-12-03: BD-023 removed all four install deprecations and the six `minimatch` advisories with tested overrides. `tar` stays 7.5.24 because forcing 8.1.0 breaks `node-gyp` streaming extraction; that single high build-only advisory is accepted in ADR-084. Added `allowScripts` approvals for npm 11.21+.
