# Release Management & Publishing Runbook

## Versioning Policy

`@stridectl/cli` follows **Semantic Versioning** (`MAJOR.MINOR.PATCH`):
- `0.x.y` minor bumps introduce new Co-CLI stages, commands, or adapter capabilities.
- Patch bumps cover bug fixes, security hardening, and documentation/packaging corrections.

## Pre-Release Verification Checklist

Every release candidate must pass all checks locally before tagging or pushing:

1. **Typecheck:** `npm run typecheck` (`tsc --noEmit` — zero errors).
2. **Build & Offline Test Suite:** `npm test` runs the `tsup` build followed by `node --import tsx --test` over the explicitly listed suites in `package.json`, including `test/verify-adapter.test.mjs` (zero network calls or paid inference).
3. **Package Contents Audit:** `npm pack --dry-run` — verify tarball contains only `dist/index.js`, `dist/index.js.map`, `package.json`, `README.md`, and `LICENSE` (zero source, secrets, or dev artifacts).
4. **Clean Consumer Install Verification:**
   - Pack `.tgz` into a temporary directory, run `npm install <tgz>` in an isolated consumer directory with an isolated `HOME`.
   - Verify both `stridectl --version` and `stride --version`.
   - Run `stridectl doctor --json`, `stride telemetry --json`, and `stridectl session list --json`.
5. **Changelog & Version Alignment:** Update `CHANGELOG.md`, `package.json`, and `src/index.tsx` version string.

## Gated Publication Workflow

**Git pushes, tags, GitHub Releases, and `npm publish` are explicitly gated operator actions.**

1. **GitHub Release (when authorized):**
   ```bash
   git add package.json src/index.tsx CHANGELOG.md
   git commit -m "chore(release): bump @stridectl/cli to vX.Y.Z"
   git tag -a vX.Y.Z -m "Release vX.Y.Z"
   git push origin main --follow-tags
   gh release create vX.Y.Z --title "vX.Y.Z" --notes "..."
   ```
2. **npm Publication (separately gated, interactive auth):**
   ```bash
   npm login
   npm publish --access public
   ```

## Automated Release Workflow (`.github/workflows/release.yml`)

Pushing a tag matching `vX.Y.Z` (the gated operator action above) triggers the release workflow:

1. **verify:** fails unless the tag, `package.json` version, the `.version("...")` string in `src/index.tsx`, and a `## [X.Y.Z]` entry in `CHANGELOG.md` all agree, then runs typecheck, `npm test`, and `npm pack --dry-run`.
2. **github-release:** creates the GitHub Release from the matching `CHANGELOG.md` section, and skips if the release already exists (for example, one created manually with `gh release create`).
3. **npm-publish:** runs `npm publish --provenance --access public` inside the `npm-publish` GitHub Environment, and skips if that version is already on npm.

One-time setup (repository settings, not stored in git):
- Create an environment named `npm-publish` and add **required reviewers**, so every npm publication needs human approval.
- Add an `NPM_TOKEN` secret (a granular access token scoped to `@stridectl/cli`) to that environment.

The manual path in "Gated Publication Workflow" remains valid. Provenance requires the `repository` field in `package.json` to match this GitHub repository.
