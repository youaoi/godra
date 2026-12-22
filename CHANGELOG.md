# Changelog

## 0.1.0 — 2026-12-22 (planned)

First feature-complete version (milestones M0–M4 in [docs/design.md](docs/design.md)).

- `start` / `stop` / `ps` / `doctor` / `clean` / `config`: one supervisor per worktree, nothing left in the project (`override.cfg` and a symlink exist only until the game says hello; `git status` stays clean).
- `state` / `find` / `exec` / `logs` / `freeze` / `thaw` / `step` / `input`: read and drive the running game, with exact frame stepping and injected input.
- `start --gui`, `shot`, GUI lease with scenario timing and stealing (`--scenario`, `--expect`, `--grace`, `--wait`, `--no-steal`).
- Hang detection (`--hang-after`), idle TTL (`--ttl`), crash recovery after `kill -9`.
- `godra mcp`: a thin stdio MCP server over the same commands. `exec` is off unless `GODRA_MCP_ALLOW_EXEC=1`.
- Safe defaults with explicit opt-outs (flag > environment > `config.json`): see `godra config` and design §8.
- Requires Node 20+ and Godot 4.5+ (checked by `godra doctor`).
- A final audit by Claude Fable 5.2 found and fixed: supervisor crash on unauthenticated JSON `null`, `step` hanging when the game pauses itself (now `STEP_TIMEOUT` / `STEP_INTERRUPTED`), `--path-format` needing git 2.31+, and stale GUI leases after a headless restart.
- Independent security audits (three rounds) are reflected in design §7.2–7.3 and `test/m5.test.mjs`, `test/m6.test.mjs`.
