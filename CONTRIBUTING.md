# Contributing

- Requirements: Node 20+, Godot 4.5+ (set `GODRA_GODOT` or `--godot` if it is not on `PATH` or in `/Applications`).
- `npm install`, then `npm test`. The suite starts real Godot processes (about 3 minutes). GUI tests open a window; set `GODRA_SKIP_GUI=1` to skip them. `GODRA_KILL_N=100` runs the kill -9 loop 100 times.
- Design and decisions live in [docs/design.md](docs/design.md). Keep behavior and that document in sync, and update `CHANGELOG.md` before a version bump.
- Safety rule: the default must be the safe behavior; if it is inconvenient, add an explicit opt-out (flag, environment variable or `config.json`, see `src/core/config.js`) and document it in design §8.

## Releasing

1. Update `CHANGELOG.md` (replace "unreleased" with the date), README and `docs/design.md`; bump `version` in `package.json`.
2. `npm test` locally (real Godot), and check that CI on `main` is green.
3. `npm pack --dry-run` should list only the intended files.
4. Tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`. The `release` workflow re-runs the fast tests, checks that the tag matches `package.json`, publishes to npm with provenance (authenticated by npm trusted publishing; no token is stored), and creates the GitHub release.
