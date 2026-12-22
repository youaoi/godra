# Changelog

## 0.2.0 — 2026-12-22

- `input click_node <nodepath>` (also `kind: click_node` in `seq` and MCP): click the centre of a Control by node path. Errors with a reason for a missing / hidden / non-`CanvasItem` / SubViewport node; warns for disabled buttons and `mouse_filter=IGNORE`.
- `data export` now writes a slim seed by default (skips `shader_cache`, `vulkan` and `logs`, which are rebuilt on demand); `--full` keeps everything.
- `godra doctor` shows the godra version.
- `godra run <scenario.json>` and `godra record start|stop|status`: replay a JSON scenario (a list of godra CLI invocations) with automatic start/stop, `allowFail` and failure artifacts; record the state-changing commands of a session into a scenario. MCP: `godra_run`, `godra_record` (`godra_run` always runs with `--no-exec` unless `GODRA_MCP_ALLOW_EXEC` is set).
- `input` gains `double_click`, `long_press`, `mouse_move`, `drag`, `scroll`, `touch`/`touch_down`/`touch_move`/`touch_up`, `swipe`, `pinch`, `joy_button`, `joy_axis`, and `*_node` variants. `*_node` also works for nodes inside a `SubViewport`. Invalid values are rejected up front with exit 2.
- `godra expect '<expr>'` (waits with `--timeout`/`--frames`, steps a frozen game) and `godra expect node <path>` (exists/missing/visible/hidden/prop/text/count). Expression asserts are refused under `--no-exec`.
- `godra shot --compare <baseline.png>` (`--tolerance`, `--pixel-tolerance`, `--mask`, `--update`, `--diff-out`) with a dependency-free PNG decoder/encoder. MCP: `godra_expect`.
- `godra snapshot save|ls|rm|show`, `godra diff <A> <B>` and `godra state --diff <name>`; `godra ui` (operable Controls with screen-space centers and `blocked_by`) and `godra why <path>` (why a Control cannot be clicked). MCP: `godra_snapshot`, `godra_diff`, `godra_ui`, `godra_why`.
- `godra wait_for`, `emit`, `call`, `type_into`, `press` and `monkey` (seeded, reproducible random UI testing that saves a replayable `input seq`). `emit`, `call` and `wait_for --expr` count as exec (refused under `--no-exec`, logged in `exec.log`).
- `godra test`: run `*.scenario.json` in bulk with `--jobs`, `--retries`, `--bail`, `--filter`, and JUnit / TAP / JSON reports. A composite GitHub Action (`action.yml`, see `docs/ci.md`). MCP: `godra_test` (only with `GODRA_MCP_ALLOW_EXEC=1`).

## 0.1.2 — 2026-12-22

- **Behavior change**: `input click x,y` now takes viewport coordinates (the numbers `godra state` prints) and converts them to window pixels, including the stretch scale. Previously the values were used as raw window pixels, which missed the target in headless runs (64×64 window, 1920×1080 base). `--space window` (or `space: "window"` in `seq` / MCP) restores the old behavior.
- A click that lands outside the window now returns a `warning` (window size, viewport size, scale) instead of failing silently.
- MCP: `godra_start` accepts `seed`, `godra_input` accepts `space`.

## 0.1.1 — 2026-12-22

- `start --seed <dir>` / `godra data export <dir> [--force]` / `godra data path`: start from a prepared `user://` state (e.g. consent already given, a save file). The seed is only read; every start begins from a clean copy. Only valid with the default `--data isolated`. Seeds are OS-specific (they hold the isolated `HOME`).
- `state /` now means the root node (`/root`).
- `godra <command> --help` prints just that command's usage.
- `exec` no longer writes a `Parse Error` to `godot.log` for every statement (it detects statements up front instead of trying an expression first).
- Hang reports now show the real hang location (`at run (…) = exec の N 行目`): the report waits up to 15s for Godot's crash dump (slow on macOS) and reads its GDScript backtrace. Before, the location could come from an unrelated parse-error trace.

## 0.1.0 — 2026-12-22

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
