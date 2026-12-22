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

Status: 0.1.0 (release candidate). All milestones in [docs/design.md](docs/design.md) (M0–M4) are implemented and tested on macOS with Godot 4.7; published to npm as `@youaoi/godra` (the command is still `godra`).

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

`input click x,y` takes **viewport coordinates** (the same numbers `godra state` prints, so `global_position`/`size` can be used as is). godra converts them to window pixels, which matters because headless windows are tiny (64×64) while the game is stretched to its base resolution. `input click_node /root/Main/PlayButton` clicks the centre of a Control by its node path, so you do not have to look up or convert coordinates (it fails with a reason if the node is missing, hidden, not a `CanvasItem`, or inside a SubViewport, and warns if it is disabled). Use `--space window` to pass raw window pixels, and read the `warning:` line when a click lands outside the window.

Seeds are OS-specific and may contain personal data from your game; keep them out of the repository. `--seed` only works with the default `--data isolated`.

Run `godra --help` for every command, and `godra doctor` if something looks wrong. `godra mcp` serves the same commands as a stdio MCP server.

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

- Input kinds: click, double click, long press, drag, scroll, touch, swipe, pinch, gamepad, and `*_node` variants — [docs/features/input-kinds.md](docs/features/input-kinds.md)
- Operations: `wait_for`, `emit`, `call`, `type_into`, `press`, `monkey` — [docs/features/ops.md](docs/features/ops.md)
- Assertions and image comparison: `expect`, `shot --compare` — [docs/features/expect.md](docs/features/expect.md)
- Snapshots, `diff`, `ui`, `why` — [docs/features/snapshot.md](docs/features/snapshot.md)
- Scenarios (`run`, `record`) — [docs/features/scenario.md](docs/features/scenario.md); `godra test` — [docs/features/test.md](docs/features/test.md); GitHub Action — [docs/ci.md](docs/ci.md)

## Safety

`exec` runs arbitrary GDScript in your game. Sessions are reachable only through a `0600` UNIX socket and a one-time loopback token, and every `exec` is logged to `exec.log`. Use `--no-exec` to turn it off.

Defaults are on the safe side, and each inconvenience can be switched off explicitly. For example, `godra mcp` does not expose `exec` unless `GODRA_MCP_ALLOW_EXEC=1`, an existing `override.cfg` needs `--merge-override`, and `shot -o` will not create folders unless `--mkdir`. Run `godra config` to list every setting (flag > environment > `config.json` > default).

## Tests

`npm test` (opens real Godot processes; GUI tests open a window — set `GODRA_SKIP_GUI=1` to skip them).

## License

[MIT](LICENSE) © 2026 Yuki AOI

The icon's central head silhouette is adapted from the Godot logo (CC BY 4.0, Andrea Calabrese).
