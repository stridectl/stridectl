# Release Management & Publishing Runbook

## Versioning Policy

`@stridectl/cli` follows **Semantic Versioning** (`MAJOR.MINOR.PATCH`):
- `0.x.y` minor bumps introduce new Co-CLI stages, commands, or adapter capabilities.
- Patch bumps cover bug fixes, security hardening, and documentation/packaging corrections.

## Pre-Release Verification Checklist

Every release candidate must pass all checks locally before tagging or pushing:

1. **Typecheck:** `npm run typecheck` (`tsc --noEmit` — zero errors).
2. **Build & Offline Test Suite:** `npm test` (`tsup` build + `node --test test/*.test.mjs` — all tests passing, zero network or paid inference).
3. **Package Contents Audit:** `npm pack --dry-run` — verify tarball contains only `dist/index.js`, `dist/index.js.map`, `package.json`, and `README.md` (zero source, secrets, or dev artifacts).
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
