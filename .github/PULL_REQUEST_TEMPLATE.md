## Summary

<!-- Describe what this PR changes and why. -->

## Verification

- [ ] `npm run typecheck` passes
- [ ] `npm test` passes (offline, zero network/paid inference)
- [ ] `npm pack --dry-run` shows only intended release files

## Co-CLI Trust-Boundary Checklist

- [ ] Preserves delegated native provider authentication (no credential extraction or sign-in impersonation)
- [ ] No native AI CLI forks or modifications
- [ ] No automatic backend daemon spawning
- [ ] No secrets or tokens logged in CLI output or committed to the repository
