# CLAUDE.md

cross-port-kill (`pk`): a zero-dependency Node CLI that finds and frees ports held by processes on Linux, macOS and Windows.

Maintainer docs: [CONTRIBUTING.md](CONTRIBUTING.md) (release, branch protection), [TESTING.md](TESTING.md) (manual scenarios), [SECURITY.md](SECURITY.md) (safety checks).

## Commands

- No install step: `package.json` has no dependencies.
- `node bin/cli.js --help`: run the CLI from the checkout. `npm link` makes all ten bin names available.
- `npm test`: `node --test` over `test/` (parsers, picker and e2e). Last run: 54 pass, 1 skipped, 0 fail.
- `node scripts/make-demo.mjs`: regenerate `assets/demo.svg` after changing the picker, `--info` or result output.
- Release: `npm version patch && git push --follow-tags`. Publishing is done by `.github/workflows/publish.yml`, not by hand.

## Layout

- `bin/cli.js`, `bin/pk-udp.js`, `bin/pk-tcp.js`: entry points. `package.json` maps the ten command names to them.
- `src/`: `args.js` (argument parsing), `targets.js`, `listeners.js` (`lsof` / `ss` / `netstat` / `docker ps` parsers), `kill.js` (kill planning), `docker.js`, `tree.js`, `interactive.js`, `ui.js`, `colors.js`, `exec.js`.
- `test/parsers.test.js`, `test/picker.test.js`, `test/e2e.test.js`.
- `assets/`: logos, icons, demo SVGs. Not shipped: `package.json` `files` lists only `bin/` and `src/`.
- `.github/workflows/ci.yml`: `npm test` and `node bin/cli.js --help` on Ubuntu, macOS and Windows.

## Rules

- Zero dependencies: do not add a runtime or dev dependency.
- `engines` is Node >= 18. CI runs Node 22; the publish job runs Node 24 (npm trusted publishing needs npm 11.5.1+).
- A release tag `vX.Y.Z` must point at a commit on `main` and match `package.json` `version`. Prerelease versions publish under the `next` dist-tag.
- Never signal `pk` itself, its parent shells or session managers. Process names are untrusted and sanitized. Both are covered by tests.
- Markdown-only changes skip CI (`paths-ignore: **.md`).

## Done means

- `npm test` passes on all three OSes in CI.
- `node bin/cli.js --help` runs.
- Output changes: regenerate `assets/demo.svg` if the picker, `--info` or result lines changed.
