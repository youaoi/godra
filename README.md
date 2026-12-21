<p align="center">
  <img src="./assets/icon.svg" width="96" alt="godra icon" />
</p>

# godra

**GOD**ot worktree hyd**RA** debugger — editor-less, worktree-aware runtime debugger CLI for Godot 4.

## Concept

- **Headless by default, GUI on demand**: Run game logic, deterministic time stepping, input injection, state inspection, and `exec` headlessly in parallel; switch to a real window only when capturing screenshots or inspecting visuals.
- **Zero `project.godot` pollution**: Inject a lightweight reverse-WebSocket bridge at runtime via temporary `override.cfg` instead of modifying tracked project files or requiring editor plugins.
- **Multi-worktree isolation**: Manage multiple Git worktrees concurrently without editor port collisions, `user://` bleed, or upstream `godot-mcp` dependencies.

## Status

Status: Under active development (PoC in progress).

## License

[MIT](LICENSE) © 2026 Yuki AOI
