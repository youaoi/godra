<p align="center">
  <img src="./assets/icon.svg" width="96" alt="godra icon" />
</p>

# godra

**English** | [日本語](README.ja.md)

[![ci](https://github.com/youaoi/godra/actions/workflows/ci.yml/badge.svg)](https://github.com/youaoi/godra/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@youaoi/godra?logo=npm)](https://www.npmjs.com/package/@youaoi/godra)
[![release](https://img.shields.io/github/v/release/youaoi/godra?logo=github)](https://github.com/youaoi/godra/releases)
[![license: MIT](https://img.shields.io/github/license/youaoi/godra)](LICENSE)
[![node](https://img.shields.io/node/v/@youaoi/godra?logo=nodedotjs)](package.json)
[![Godot 4.5+](https://img.shields.io/badge/Godot-4.5%2B-478CBF?logo=godotengine&logoColor=white)](https://godotengine.org)

**GOD**ot worktree hyd**RA** debugger — editor-less, worktree-aware runtime debugger CLI for Godot 4.

## Concept

- **Headless by default, GUI on demand**: Run game logic, deterministic time stepping, input injection, state inspection, and `exec` headlessly in parallel; switch to a real window only when capturing screenshots or inspecting visuals.
- **Zero `project.godot` pollution**: Inject a lightweight reverse-WebSocket bridge at runtime via temporary `override.cfg` instead of modifying tracked project files or requiring editor plugins.
- **Multi-worktree isolation**: Manage multiple Git worktrees concurrently without editor port collisions, `user://` bleed, or upstream `godot-mcp` dependencies.

## Color Palette

| Role | Name | HEX | Usage |
| :--- | :--- | :--- | :--- |
| Base | Abyss Slate | `#11161D` | Dark background, terminal ground |
| Primary | Godot Blue | `#478CBF` | Logo outlines, headings, normal logs |
| Secondary | Venom Emerald | `#2DD4BF` | Worktree necks, branching, labels |
| Accent | Torch Amber | `#F59E0B` | Bug detection, `cauterize` emphasis |

> On light backgrounds (e.g., docs), darken Secondary to `#0F766E` for contrast.

## Status

Status: all milestones in [docs/design.md](docs/design.md) (M0–M4) and the features described in [docs/features/](docs/features/) are implemented, developed and tested on macOS with Godot 4.7 (CI also runs on Linux); published to npm as `@youaoi/godra` (the command is still `godra`). The current version and what changed are in [CHANGELOG.md](CHANGELOG.md) (`npm view @youaoi/godra version`).

## Quick start

```sh
# requires Node 20+ and Godot 4.5+
npm install -g @youaoi/godra      # (or, from a clone: npm install && npm link)
cd path/to/your/godot/worktree
godra start                       # headless, waits until the main scene is running
godra state /root/Main --depth 2  # read nodes and properties
godra exec 'get_tree().current_scene.name'   # or: tree.current_scene.name
godra freeze && godra step 10     # advance exactly 10 frames
godra input key Space --then-step 5
godra start --gui --scenario smoke --restart && godra shot -o out.png
godra stop
```

To start from a prepared game state (for example a first-run dialog already dismissed, or a save file), export the isolated user data once and reuse it:

```sh
godra start && …play through the first-run screens… && godra stop
godra data export ./seed          # copies the isolated HOME (includes user://)
godra start --seed ./seed         # every start begins from a clean copy of it
```

`input click x,y` takes **viewport coordinates** (the same numbers `godra state` prints, so `global_position`/`size` can be used as is). godra converts them to window pixels, which matters when the window and the game's base resolution differ (stretch). Headless runs use `--resolution`, or else the project's base viewport size. `input click_node /root/Main/PlayButton` clicks the centre of a Control by its node path, so you do not have to look up or convert coordinates (it fails with a reason if the node is missing, hidden, not a `CanvasItem`, or inside a SubViewport, and warns if it is disabled). Use `--space window` to pass raw window pixels, and read the `warning:` line when a click lands outside the window.

Seeds are OS-specific and may contain personal data from your game; keep them out of the repository. `--seed` only works with the default `--data isolated`.

Run `godra --help` for every command, and `godra doctor` if something looks wrong. `godra mcp` serves the same commands as a stdio MCP server.

Values whose names look secret (`key`, `token`, `password`, …) are redacted in `userdir --diff`, `bundle` and `crashes`; use `--show-secrets` to see them.

Nothing godra adds is left in your project: `override.cfg` and the bridge symlink exist only until the game says hello, and godra's own files never show up in `git status`. Two things to know:

- On a fresh worktree without `.godot/`, the first `start` runs Godot's `--import`, which can create files such as `*.gd.uid`. Those are Godot's, not godra's (use `--import never` to skip the import).
- The bridge changes a few engine settings while it runs: it sets `Engine.max_fps` (60 running, 10 frozen) and `Input.use_accumulated_input = false`, so injected input reaches `_input` immediately. godra adds `/override.cfg`, `/.godra_bridge` and `/override.cfg.godra-*.tmp` to the repository's `.git/info/exclude`; remove those lines if you later want to track your own `override.cfg`.

Platform: developed and tested on macOS with Godot 4.7. Linux is expected to work (it needs git, `ps` and Godot 4.5+) but is only exercised by the CI workflow (without the GUI tests); treat it as experimental. On Linux, `--gui` needs a display, and godra isolates `HOME` for Godot unless you pass `--data shared`.

## Testing your game with godra

Beyond poking at a running game, godra can record, assert and replay.

```sh
godra record start --name smoke
godra start --frozen && godra press 'Start' --then-step 5
godra expect node /root/Main/Hud --visible && godra expect 'get_tree().current_scene.score == 0'
godra shot --compare baseline/title.png --diff-out diff.png      # needs --gui
godra stop && godra record stop                                   # → ./smoke.scenario.json
godra test tests --jobs 2 --junit out/junit.xml --retries 1       # run every scenario, CI-friendly
```

- Input kinds: click, double click, long press, drag, `look` (relative mouse), scroll, touch, swipe, pinch, gamepad, and `*_node` variants (2D, UI and 3D nodes) — [docs/features/input-kinds.md](docs/features/input-kinds.md)
- Operations: `wait_for`, `emit`, `call`, `type_into`, `press`, `monkey` — [docs/features/ops.md](docs/features/ops.md)
- Assertions and image comparison: `expect`, `shot --compare` — [docs/features/expect.md](docs/features/expect.md)
- Snapshots, `diff`, `ui`, `why` — [docs/features/snapshot.md](docs/features/snapshot.md)
- Scenarios (`run`, `record`) — [docs/features/scenario.md](docs/features/scenario.md); `godra test` — [docs/features/test.md](docs/features/test.md); GitHub Action — [docs/ci.md](docs/ci.md)

### Observe

```sh
godra watch /root/Main/Player.hp && godra signals --on /root/Main/Player --only died
godra step 60 && godra watch --log && godra signals --log
godra perf --watch 5s
```

`watch`, `signals`, `focus`, `scenes`, `timers` ([watch.md](docs/features/watch.md)) and `perf`, `physics`, `audio`, `userdir`, `loads` ([perf.md](docs/features/perf.md)). For 3D games, `space` reports global positions, bounds and what the camera sees ([space.md](docs/features/space.md)).

### Screens

`crop`, `annotate`, `color`, `film`, `matrix` (sizes × locales × themes), `textcheck`, `demo`, `store` — [shotkit.md](docs/features/shotkit.md). Headless Godot cannot render, so anything that takes a picture needs `start --gui`; `textcheck` and `annotate --wireframe` work headless.

### Time and determinism

```sh
godra start --frozen --rng-seed 42 --clock 2026-12-31T23:59:00
godra save before && godra step 60 && godra restore before
```

`rng`, `clock`, `speed`, `determinism`, `save`, `restore`, `rewind`, `net` — [determinism.md](docs/features/determinism.md). `restore` and `rewind` restart the game and replay what godra did, then report whether the state matches; they are not exact memory snapshots.

### Test support

`unit` (runs GUT / gdUnit4 already in your project), `flaky`, `coverage` (function level), `crashes`, `minimize` — [testkit.md](docs/features/testkit.md). Sessions with isolated user data record input (including typed text) and errors to `events.jsonl`; set `GODRA_INPUT_LOG=0` to turn it off.

### MCP

`godra mcp` has three permission levels (`GODRA_MCP_PERMISSION=read|input|exec`, default `input`), an output budget (`godra_more`), resources, prompts and higher-level tools (`godra_act`, `godra_each`, `godra_ab`, `godra_save_scenario`) — [mcp-plus.md](docs/features/mcp-plus.md). `godra_shot` downscales to 1568 px wide and long results are trimmed at 24,000 characters by default.

### Worktrees and parallel runs

```sh
godra worktree new feat/x --label task=42   # git worktree add, copy .godot/, start
godra ps
godra worktree rm feat/x
```

`ps`, labels, `start --share-cache`, `worktree new|rm`, session/CPU/memory limits and multiple GUI windows (`GODRA_MAX_GUI`) — [parallel.md](docs/features/parallel.md).

### Debugging

```sh
godra debug start --frozen --break res://player.gd:42
godra step 60                  # stops at the breakpoint (PAUSED_AT_BREAKPOINT)
godra locals && godra stepover && godra continue
godra reload                   # replace changed scripts, scenes and resources
```

`debug start`, `break`, `continue`, `stepover` / `stepin` / `stepout`, `locals`, `--break-on-error` and `reload` — [debug.md](docs/features/debug.md). The debugger can only be attached at start. Conditional breakpoints and watches are not supported; Windows and C# are out of scope.

### Operations

```sh
godra profile run 3s
godra leaks --watch 30s
godra log-query --level error
godra bundle -o bug.zip
```

`profile`, `leaks`, `hang-check`, `log-query`, `node add|rm|set`, `bundle`, `prune` and `godot.log` rotation — [ops2.md](docs/features/ops2.md). Automatic cleanup is off by default (`GODRA_AUTO_CLEAN=1` enables it).

### Developer experience

```sh
godra init --sdk                         # godra.toml, CI workflow, smoke scenario, game-side SDK
godra --profile ci start                 # strict | dev | ci
source <(godra completion zsh)
godra marks --wait checkpoint
```

`init`, `godra.toml`, profiles, shell completion, project plugins and the game-side SDK (`Godra.mark` / `Godra.hook`, read with `marks` / `hook`) — [dx.md](docs/features/dx.md). `godra.toml` cannot loosen safety settings unless you set `GODRA_TRUST_PROJECT=1`.

### Egg (a Godot on a device)

```sh
godra egg serve                 # waits for a Godot on a device (Egg) to connect back; prints a QR code in a terminal
godra egg serve --show-uri      # also print the pairing URI under the QR
godra egg serve --rotate-token  # make a new token (the saved one is reused by default)
godra ps                        # the connected device is a normal session: state, exec, input, step, freeze …
```

`godra egg serve` starts no Godot; it only listens for the game on the device. Scan the QR with the device's camera to pair (the app fills in the address and token), or enter them by hand. The token is saved (`egg-token` under the state directory, `0600`) and reused on the next start, so you pair once; `--rotate-token` makes a new one. The token is shown only when it is newly generated, and it is never written to logs, `ps`, session files or `bundle`.

When pairing is rejected, the server closes the connection with a code the game can act on: `4401` (wrong token or malformed `hello`; the bridge stops retrying and signals `pairing_rejected`, and `retry_pairing(url, token)` resumes), `4408` (no `hello` within 5 s) and `4429` (too many failures from one address; both are temporary and retried with a longer interval). On the Mac, a rejected connection is reported once per peer on the `egg serve` screen. Details, the `--host` / `--token` / `--no-exec` options and the bridge-side API — [egg.md](docs/features/egg.md).

## Safety

`exec` runs arbitrary GDScript in your game. Sessions are reachable only through a `0600` UNIX socket and a one-time loopback token, and every `exec` is logged to `exec.log`. Use `--no-exec` to turn it off; `run` and `test` accept it too, and it then covers every `start` and step of the scenario. It does not make an untrusted scenario safe ([scenario.md](docs/features/scenario.md)).

Defaults are on the safe side, and each inconvenience can be switched off explicitly. For example, `godra mcp` does not expose `exec` unless `GODRA_MCP_PERMISSION=exec` (or `GODRA_MCP_ALLOW_EXEC=1`), an existing `override.cfg` needs `--merge-override`, and `shot -o` will not create folders unless `--mkdir`. Run `godra config` to list every setting and where each value comes from (flag > environment > profile > `godra.toml` > `config.json` > default; the profile and `godra.toml` layers apply only to project-level settings, and `godra.toml` cannot loosen safety settings unless `GODRA_TRUST_PROJECT=1`).

## Tests

`npm test` (opens real Godot processes; GUI tests open a window — set `GODRA_SKIP_GUI=1` to skip them; skipped tests are counted as skipped, not passed). CI always sets `GODRA_SKIP_GUI=1`, so the GUI tests run only on a developer's machine.

## License

[MIT](LICENSE) © 2026 Yuki AOI
