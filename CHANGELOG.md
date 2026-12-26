# Changelog

## Unreleased

### Added

- `godra input look dx,dy [--steps N]`: relative mouse motion for camera control, also in `seq`, scenarios, `save`/`restore` and MCP. Headless Godot cannot capture the mouse, so games that only look around while captured need `--gui` (a warning says so).
- `godra space` / MCP `godra_space` (read-only): global transform, bounds, and camera view (screen position, distance, angle, blocking collider) of 3D nodes, filterable by class and region.
- `click_node` and the other `*_node` inputs accept 3D nodes: they press the centre of the node's bounds as seen by the current camera, fail with `OFFSCREEN` when it is not on screen, and warn when another collider is in front.

- `godra egg serve --viewer` / `--viewer-control`: lets the Egg app's "Remote" tab list, view (still screenshots) and, with `--viewer-control`, drive other godra sessions on the Mac. A viewer connects with `role:"viewer"` (its own proof labels, advertised through `caps:["viewer"]` in the challenge) and is handled separately from the game's bridge connection: it never replaces the bridge or touches `session.json`. Only `sessions`, `shot` and `input` are answered; `exec`, `stop` and extension commands are refused. Disabled by default, cannot be enabled from `godra.toml`; the number of viewers is capped (`GODRA_EGG_MAX_VIEWERS`, default 2). Viewer traffic is not encrypted (use Tailscale or a trusted network).
- Bridge `shot` accepts `inline` (return the image as base64 instead of saving a file), `format` (`png`/`jpeg`) and `quality`; inline results also carry `view` (the covered rect in input coordinates), `drawn` and `frozen`. `godra shot` and MCP `godra_shot` are unchanged.
- `egg serve` pairing URIs (QR / `--show-uri` / `.godraegg`) now carry every listening Tailscale/LAN address as repeated `host=` params (up to 4, loopback excluded; the first is the default). `--qr-host <addr|kind>` keeps a single host, `--qr-host all` lists them all (the default when several listeners are active); old Eggs read only the first host. When the QR is too large, parts are dropped in this order: `name`, `id`, then extra hosts from the back (the first host and token are never dropped); `--show-uri` and `.godraegg` always keep the full URI. `egg serve --json` gains `pairHosts`.
- `godra egg serve --viewer-control --viewer-run <name>=<path>` (repeatable, up to 16, CLI-only): the Egg "Remote" tab can launch only the projects you registered on the Mac (viewer requests `projects` / `run`, which run `godra start --gui --realtime --no-exec`). The phone sends a registered name only — never a path, argument or flag — and paths are never returned. Limits: one launch at a time, a server-wide spacing between launches (`GODRA_EGG_VIEWER_RUN_INTERVAL_MS`, default 2000, backing off 2→4→8 s up to 30 s after consecutive failures; `BUSY` carries `retryAfterMs`), `GODRA_EGG_VIEWER_MAX_RUN` (default 2) viewer-started sessions. The launched `godra start` only receives an allowlist of `GODRA_*` variables (`GODRA_EGG_VIEWER_RUN_ENV=NAME1,NAME2` adds more), never takes over another GUI session's lease (`godra start --no-takeover`, internal), re-verifies the registered folder right before spawning, and a launch that times out (or an `egg serve` that closes) stops the half-started session it created.

### Changed

- ctl requests with `passive:true` (viewer browsing) no longer count as activity for `--ttl` auto-stop; viewer `input` still does.

### Fixed

- Viewer hardening: caps on `drag` steps / press length / expanded events per `input`, fixed warning texts, a single deadline covering ctl connect + reply, idle ctl links are evicted when the 16-link pool is full, async branch lookup (no event-loop stalls), and send-buffer limits (`BUSY` at 16 MiB, disconnect at 32 MiB, one `shot` per viewer).
- Bridge `shot`: `ENCODE_FAILED` when the viewport image is null/empty, `null` `node`/`path` handled, and oversized replies (>16 MiB) now return a small `TOO_LARGE` error instead of timing out.
- Pairing: the QR fallback notice follows `--no-pair-name`, host dedupe is case-insensitive, and `parsePairUri` rejects URIs over 4096 bytes or with user/port/path/fragment.
- Hardened `godra space` against large scenes (single iterative scan capped at 50,000 nodes, at most 200 occlusion rays, `truncated` + `notes`), validated `region`/`max` in the bridge, and handled NaN/inf transforms and scaled nodes correctly (`rotation_deg`).
- Capped `input` expansion (`steps` 1–1000, `look` `dx`/`dy`, 50,000 events per request, 100,000 queued) in both the CLI and the bridge, and fixed replay of malformed `look` journal entries and the duplicate `drag_node` capture warning.
- Allowed `space` in MCP scenario steps; `godra space` gained `--timeout` and now rejects empty `--type`/`--region`.
- `determinism --steps`, the bridge's `_trace_tick` and `type_into` now enforce the staged/queued event limits; `queue_input` rejects a non-array `events`, out-of-range coordinates and non-numeric `pinch` values with `BAD_ARGS`.
- A node with a non-finite position no longer poisons `space` bounds of its parents and the root; `rotation_deg` guards near-zero determinants; the `space` hint distinguishes "raise --max" from "scan limit reached".
- Viewer `sessions` shows the registered name (not the folder name) for registered projects; `projects` / `sessions` are cached for ~300 ms (dropped after every `run`).

## 0.6.0 — 2026-12-25

### Added

- **Behavior change**: the iPhone-app commands are now `godra egg …` (they were `godra ios …` while unreleased; `godra ios …` prints a rename notice). The saved token file is `<GODRA_HOME>/egg-token` (an old `ios-token` is migrated), the pre-auth env var is `GODRA_EGG_MAX_PRE_AUTH_PER_IP`, and the session mode is `egg`.
- `godra egg serve`: listen for the Egg app (the iPhone-side bridge), which connects back, without launching Godot. Binds to the Tailscale address by default (else 127.0.0.1), requires a token, and keeps the session alive across reconnects; state/exec/input/step etc. work as in a normal session.
  - Token: `--token` > `GODRA_TOKEN` > the saved token > a newly generated one, saved to `<GODRA_HOME>/egg-token` (0600, atomic). Explicit tokens must be at least 24 characters and are never saved; `--rotate-token` discards the saved token. A saved token is never printed (it is still in the QR); `--json` reports `tokenSource`.
  - Shows a QR code (`godra-egg://pair?host=…&token=…[&name=…][&id=…]`) on a TTY; `--no-qr` hides it, `--show-uri` also prints the URI, `--json` returns `result.pairUri` (it contains the token — keep it out of logs). `name` (the Mac's name) and `id` (a stable 32-hex id kept in `<GODRA_HOME>/egg-id`, 0600) let the app tell hosts apart; `--no-pair-name` / `GODRA_EGG_PAIR_NAME=0` drops the name. Self-contained QR encoder, no new dependency.
  - Challenge–response authentication (protocol 2): the token is never sent; both sides prove they know it with HMAC-SHA256 over fresh nonces, so a fake server can't collect it and replays fail. Protocol 1 (token in `hello`) is accepted only on loopback/Tailscale by default and refused on LAN unless `--legacy-auth`; `--no-legacy-auth` / `GODRA_EGG_PROTO2_ONLY=1` refuse it everywhere. The bridge reports `godra_pair_state` = `rejected` / `server_unverified` / `server_unsupported`.
  - Failed authentication is closed with WebSocket close codes (4401 unauthorized / 4408 hello timeout / 4429 too many failures) and a rate-limited one-line notice on the host terminal. The bridge stops auto-reconnecting on 4401, emits `pairing_rejected(code)`, and `retry_pairing(url, token)` resumes with new pairing info.
  - Pre-auth connections are limited per IP (default 4, `GODRA_EGG_MAX_PRE_AUTH_PER_IP`) and globally; unauthenticated frames are capped at 4 KB and `hello` must arrive within 5 s.
  - Several listeners at once (Tailscale + loopback; `--lan` / `GODRA_EGG_LAN` / `egg.lan` adds the LAN address). Bonjour advertising (`_godra-egg._tcp`, via `dns-sd`) is on whenever a LAN listener exists (`--bonjour` / `--no-bonjour`); it advertises only the name and id, never the token. `--qr-host` picks the host in the QR.
- `godra egg push <pck|dir>` / `play` / `stop` / `ls` / `scenario`: export a `.pck`, hand it to the Egg app over a one-time HTTP link (random path, bound to `serve`'s address only, sha256-checked, served once, expires), and run it; `egg scenario` runs a scenario file against the game on the device. Disabled for exec-style steps under `--no-exec`. `egg pair --file` / `egg serve --pair-file` write a `.godraegg` pairing file (0600, in a 0700 temp dir) that can be AirDropped to the device.
- The game-side bridge works in an exported game: it loads `bridge/ext/*.gd` even when only `.gd.remap` / `.gdc` files remain.
- `GODRA_KEEP_ALIVE=1`: when the supervisor is absent or goes away, the bridge no longer quits the game; it retries the connection every 2 seconds. Unset, the bridge still quits as before.
- MCP: `GODRA_MCP_ALLOW_PATHS` / `GODRA_MCP_UNRESTRICTED_PATHS=1` to widen where file-writing tools may write (see Security).

### Changed (internal)

- The CLI, supervisor and bridge are split into smaller modules (`src/cli/*`, `src/supervisor/*`, `bridge/lib/*`) with shared primitives in `src/core/{fsutil,bytes,subproc,shellquote,time}.js`; command output is unchanged. `journal.json` and `hang-report.txt` are now written 0600.
- Test infra: a machine-wide test gate (`test/helpers/gate.mjs`: slot files in the OS tmpdir, load/free-memory wait, load-scaled waits) and a retry-aware runner (`scripts/test.mjs`) that re-runs failed files once in isolation and reports flaky ones. Tunable with flags or `GODRA_TEST_*` variables (see `CONTRIBUTING.md`); `npm run test:raw` turns it off.

### Security

- The generated `godot-debug.sh` no longer evals the Godot path, so a `--godot` / `GODRA_GODOT` path containing `$(...)` or backticks can't run commands. Shell quoting now lives in one module.
- `[profile.__proto__]` (and `constructor` / `prototype`) in `godra.toml` is rejected with exit 2 instead of polluting `Object.prototype`; settings and profiles use prototype-less objects.
- Secret redaction no longer takes quadratic/cubic time on long alphanumeric input (1M chars now ~10 ms); redacted output is unchanged.
- `userdir --snapshot/--diff` verifies that the data directory reported by the game lies inside the session's data location (`USERDIR_OUTSIDE` otherwise; `GODRA_USERDIR_ALLOW` adds places) and is refused for `egg serve` sessions. Screenshot capture reads the requested path, not the one the bridge returns.
- MCP tools that write files (`out`, `wireframe`, `diffOut`, `artifacts`, …) now only write inside the project, the temp dir, or godra's artifact folders (symlink-resolved); the godra state dir (config, token, `exec.log`) is protected at every permission level.
- Scenarios run via MCP (`godra_run`/`demo`/`store`/`determinism`) below `exec` permission are limited to an allowlist of step commands; `--no-exec` now rejects `call`/`emit`/`reload`/`hook`/`plugin call`/`expect <expr>`/`wait_for --expr` before Godot starts.
- With `GODRA_MCP_SANDBOX=1`, every launching tool passes `--no-exec` (no plugin auto-load); `sandbox_eval` works in `--no-exec` sessions.
- MCP permissions: `sessions`/`limits`/`crashes`/`crop`/`color`/`annotate` are usable at `read`; mutating `watch`/`signals`/`loads` actions and `userdir snapshot` now need `input`.
- Supervisor commands and MCP resources no longer resolve inherited properties (`toString`, `__proto__`); they return `UNKNOWN_CMD` / `NOT_FOUND`. An oversized WebSocket frame, or a multi-byte token of the same length, could crash the supervisor (fixed).
- `egg serve` stops the supervisor and removes the token parameter file when interrupted during startup.
- Security (MCP): scenarios run under the MCP `input` permission can no longer reach internal subcommands (`coverage|profile __collect`, `debug __serve|__launch`) or bypass `--data isolated` / `--godot` restrictions through `debug start`, `profile launch` and `coverage start`; `debug`/`profile`/`coverage` are allow-listed, and the debug hub validates the session id.
- Security (MCP): the path guard resolves relative dangling symlinks from the real location of their parent directory (a write could escape into the state dir or out of the project). Default output locations (`godra_record`, `godra_test`, `godra_flaky`, `godra_minimize`) and `godra_save_scenario` refuse `.git` and the state directory.
- MCP permissions: `godra_unit` and `godra_init --force` require `exec`; `godra_snapshot` `action: save` requires `input`.
- `userdir`: with `--data shared`, only Godot's `user://` location is accepted (macOS `~/Library/Application Support/Godot/app_userdata`, Linux `$XDG_DATA_HOME|~/.local/share` + `godot/app_userdata`, Windows `%APPDATA%/Godot/app_userdata`, plus the single folder named by `custom_user_dir_name` when `use_custom_user_dir=true`), not the whole OS app-data directory. The state directory (`GODRA_HOME`) and its parents are always refused (except the session's own isolated data); `GODRA_USERDIR_ALLOW` still adds other locations.
- `egg` address classification: `127.example.com` is no longer treated as loopback, every spelling of the wildcard address (`::0`, `0::`, `::ffff:0.0.0.0`) is recognised, and non-canonical numeric hosts (`0`, `127.1`) are rejected.
- `egg serve` / `egg push` hardening: 426 responses close the connection with an absolute per-connection deadline; non-proto-1 JSON no longer triggers the `--legacy-auth` hint; the one-time HTTP link checks its secret in constant time first and has a per-connection idle timeout and per-IP limit (`GODRA_EGG_HTTP_IDLE_MS`, `GODRA_EGG_HTTP_PER_IP`; 0 disables); `egg pair --file --force` replaces the file atomically; `--qr-host tailscale` fails with USAGE when Tailscale is absent.
- `godra doctor` warns (without failing) when the state directory is group/world-accessible or owned by another user.

### Fixed

- The npm package no longer ships `docs/dev/` (internal working notes containing local paths); `scripts/check-pack.mjs` fails CI if internal files or any personal local path (`/Users/<name>`, `/home/<name>`, `C:\Users\<name>`) leak into the tarball.
- `socketPath` sizes the socket by its real file name, so `godra debug start` works with long `GODRA_HOME` paths (sockets fall back to `/tmp/godra-<uid>/`).
- `session.json` updates are serialized with a lock file, so concurrent writers (supervisor and debug hub) can't lose updates.
- `determinism` runs inherit the user's `config.json`; malformed ctl replies no longer crash the CLI (`DEAD`); `prune` no longer rescans the session directory per log file; the GUI slot check uses `>=`; `godra_bundle -o` with a leading `-`.
- Bridge: `retry_pairing` no longer waits for a half-open connection to close; the bridge's `OS.add_logger` loggers are removed on exit.
- Bridge: the reconnect back-off is no longer reset before authentication completes, and the breakpoint-poll path now performs the challenge/response check.
- The supervisor lock falls back to exclusive-create on filesystems without hard links, and any lock failure is reported as a structured error instead of a silent `DEAD`; the GUI lease lock only removes a lock it still owns.
- `godot.log`, `import.log` and `supervisor.log` are created `0600` and the isolated data directory `0700`; `--import` spawn failures are reported as `IMPORT_FAILED` instead of hanging.
- `save --force` no longer loses the previous save if replacing fails; `minimize` creates its temp file exclusively and removes its exit listener. `runGodra` does not spawn when given an already-aborted signal.

### CI / release / docs

- Publishing now requires the full CI matrix (Ubuntu + macOS, Node 20/22) and a package-content check to pass first; npm is pinned (11.6.2, installed with `--ignore-scripts`); `vX.Y.Z-rc.N`-style tags publish to the `next` dist-tag and a prerelease GitHub Release instead of `latest`.
- Action: every invocation writes JUnit/artifacts to its own temp directory, and `args` / `scenarios` accept quoted values with spaces (no `eval`).
- Tests: GUI tests are reported as skipped (not passed) under `GODRA_SKIP_GUI=1`; weak assertions and silent `unzip` checks were replaced; PTY tests also run on Linux; fewer `freePort` races.
- README (en/ja) documents `godra egg serve` and the correct config precedence (flag > env > profile > `godra.toml` > `config.json` > default).

## 0.5.1 — 2026-12-24

- New icon. The third-party attribution (CC BY 4.0) for the old icon was incorrect and has been removed from `README.md`, `README.ja.md` and `NOTICE`; `NOTICE` keeps the Godot trademark disclaimer.
- `docs/tobe.md` (the roadmap) and `docs/iphone-app.md` are not published; they are git-ignored and excluded from the npm package.

## 0.5.0 — 2026-12-23

- **Behavior change**: headless windows are no longer 64×64; the root window now takes `start --resolution`, or else the project's `display/window/size/viewport_width` / `viewport_height`.
- **Behavior change**: `press` (and `godra_act`) falls back to the text of a Label laid over a button and to tooltips when no Control text matches, so it can now match more.
- **Behavior change**: `userdir --diff`, `bundle` and `crashes` redact values whose names look secret (`key`, `token`, `password`, …) by default; `--show-secrets` shows them.
- **Behavior change**: MCP `godra_state` now rejects `depth` without `path`.
- `godra debug start` with `break`, `continue`, `stepover` / `stepin` / `stepout`, `locals` and `--break-on-error` (also reachable through `start --break…`): breakpoints and stepping without the editor. Errors save the stack and variables for `godra crashes`.
- `godra reload`: replace scripts, scenes and resources without restarting (refused under `--no-exec`).
- `profile`, `leaks`, `hang-check`, `log-query`: frame and function timings, orphan and leak checks, stall diagnosis, and structured logs.
- `node add|rm|set`: edit the running tree without `exec`; `godra bundle` packs a bug report into one zip.
- `godot.log` is rotated at 20 MB. `godra prune` deletes old data of stopped sessions; automatic cleanup is **off by default** (`GODRA_AUTO_CLEAN=1` enables it).
- `godra init` creates `godra.toml`, a CI workflow and a smoke scenario; `--sdk` adds the game-side SDK.
- `godra.toml` per project and `strict` / `dev` / `ci` profiles (`--profile`, `GODRA_PROFILE`). A project file cannot loosen safety settings unless `GODRA_TRUST_PROJECT=1`.
- `godra completion bash|zsh|fish`.
- Project plugins (`res://godra_plugins/*.gd`, `godra plugin`), and the game-side SDK `Godra.mark()` / `Godra.hook()` with `godra marks` / `godra hook`.
- `crashes` lists the engine's routine exit warnings separately (`exitWarnings`); `textcheck` no longer counts a Label over a button as overlap (`--strict` does).
- `thaw` hints that headless runs faster than real time (`start --realtime`).
- A `start` inside a scenario's `steps` now warns, and the session it started is stopped at the end of the run; `determinism` accepts scenarios outside the project.
- MCP: `godra_ui` `format: "compact"`.
- Fix: piping output into a command that exits early (e.g. `| head`) no longer fails with `EPIPE`.
- Fix: `debug stepout` on Godot 4.5.x (which has no step-out command) no longer stays paused; it steps over lines until the function returns (slower: about 30 ms per line).
- Fix: on Godot 4.5 and 4.6, the engine could silently drop `continue`, `step` or `locals` requests sent while another command (such as `state`) was reading the paused game; the game stayed paused and was later reported as `HUNG`. godra now resends them.
- Fix: hang detection keeps working when the debugger hub dies while paused, and only native stacks captured for the current hang are attached to its report.
- `bundle` and `crashes` redact more secrets and typed input (including nested variables and recorded command arguments); `crashes` also reads the rotated `godot.log.1`.
- `node set` checks component names before writing, rolls back on failure, and rejects non-numeric components with `PROP_FORBIDDEN`.

## 0.4.0 — 2026-12-23

Intermediate version, not published to npm (its contents are included in 0.5.0).

- **Security**: MCP permission levels `GODRA_MCP_PERMISSION=read|input|exec` (default `input`; `GODRA_MCP_ALLOW_EXEC=1` still means `exec`, the narrower of the two wins, and an unknown value stops the server), plus an opt-in allow-list expression sandbox for `godra_exec` (`GODRA_MCP_SANDBOX`).
- **Behavior change**: `godra_shot` downscales images to 1568 px wide by default (`maxWidth: 0` disables it; `compare` is never downscaled) and no longer returns a `path` when it returns only the image.
- **Behavior change**: MCP results longer than 24,000 characters are trimmed (still valid JSON) and continued with `godra_more`; set `GODRA_MCP_MAX_CHARS=0` to disable.
- **Behavior change**: sessions with isolated user data (the default) now log received input, including typed text, and errors to `events.jsonl` in the session folder; `GODRA_INPUT_LOG=0` turns it off.
- `unit` (GUT / gdUnit4), `flaky`, `coverage` (function level), `crashes`, `minimize`.
- MCP: `godra_act`, `godra_each`, `godra_ab`, `godra_save_scenario`, output modes, resources and prompts.
- `godra ps` shows branch, commit, uptime, CPU, memory and labels; `start --label` / `--name` and `godra label`.
- `start --share-cache` copies the `.godot/` import cache; `godra worktree new|rm` creates, starts and removes worktrees.
- Session/CPU/memory limits with a queue (`GODRA_MAX_SESSIONS` etc., `godra limits`) and several GUI windows at once (`GODRA_MAX_GUI`).
- Fix: intermittent CI failures (cleanup of work folders, the connection wait in `determinism`, atomic writes of state files).
- Fix: review findings in `net cut` recovery, `minimize`, GUT results in `unit`, JSON under the MCP output budget, `annotate` SVG and fractional `speed` values.

## 0.3.0 — 2026-12-23

Intermediate version, not published to npm (its contents are included in 0.5.0).

- **Security**: `--no-exec` now also applies to a `start` inside a scenario, to nested `test` / `flaky` runs and to requests sent to other sessions (`-s`). Scenarios that use `--godot` are refused in `--no-exec` runs. New flag: `godra test --no-exec`; `GODRA_NO_EXEC` / `exec.disable` also apply to `test` and `determinism`.
- `watch`, `signals`, `focus`, `scenes`, `timers`: observe properties, signals, input blockers, scene changes and timers/animations.
- `perf`, `physics`, `audio`, `userdir`, `loads`: read performance, contacts, audio playback, `user://` changes and resource loads.
- `crop`, `annotate`, `color`, `film`, `matrix`, `textcheck`, `demo`, `store`: screen tools (most need `--gui`; `textcheck` and `annotate --wireframe` work headless).
- `start --rng-seed` / `--clock`, and `rng`, `clock`, `speed`, `determinism`: control randomness and time, and check that runs are reproducible.
- `save`, `restore`, `rewind`: replay-based save states that report whether the result matches (not an exact memory snapshot).
- `net`: add latency, loss and disconnects to Godot's high-level multiplayer.
- `godra test --jobs` copies the project with APFS clones on macOS.
- Fix: `shot --node` was offset in stretched projects.
- Fix: `exec` no longer reports `RUNTIME_ERROR` for calls to methods without a return value, and handles assignments correctly.
- Fix: the MCP server no longer crashes with `EPIPE` when the CLI exits without reading stdin.
- Docs: `godra test --help` and [docs/ci.md](docs/ci.md) explain adding `godra-artifacts/` to `.gitignore`. Added tests for GUI scenarios.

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
