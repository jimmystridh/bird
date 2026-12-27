# Changelog

## Unreleased

### Added
- `bookmarks` command with `-n`, `--all` and `--json`.
- `bookmarks`, `search` and `mentions` return X's English translation of posts that are not in English or Swedish.

### Fixed
- An unreadable Firefox profile folder no longer crashes every command; Chrome is tried next.
- All commands now honor `allowChrome`/`allowFirefox` and the configured browser profiles.
- `search` and `mentions` work with X's new web client.
- `replies` and `thread` include replies nested in conversation modules.
- `whoami` works with X's new web client.
- `read`, `replies` and `thread` show the full text of long posts.
- `graphql:update` finds query IDs again, using X Pro's bundles, and no longer pairs operations with the wrong IDs.

## 0.1.0 — 2025-12-05

### Added
- Core command set: `tweet`, `reply`, `read`, `replies`, `thread`, `search`, `mentions`, and `whoami`.
- Dual transports: GraphQL (cookie-based) and Sweetistics (API key); `auto` engine switches to Sweetistics when a key is present.
- Sweetistics features: media uploads (images or single video), 15s request timeouts, and conversation fetch with `force=true` so threads/replies are always fresh.
- Browser credential sourcing: Firefox (`--firefox-profile`) and Chrome (`--chrome-profile`) alongside env/CLI; JSON5 configs (`~/.config/bird/config.json5`, `./.birdrc.json5`) with `allowChrome`/`allowFirefox` toggles and engine defaults.
- `whoami` works with both transports and prefers Sweetistics when available; colorized help banner plus example block.
- CI coverage: push/PR workflow (Node 22, pnpm 10, Go stable) running `pnpm test`; test suite expanded (≥70% coverage).
