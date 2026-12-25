# Contributing

- Requirements: Node 20+, Godot 4.5+ (set `GODRA_GODOT` or `--godot` if it is not on `PATH` or in `/Applications`).
- `npm install`, then `npm test`. The suite starts real Godot processes (about 3 minutes). GUI tests open a window; set `GODRA_SKIP_GUI=1` to skip them. `GODRA_KILL_N=100` runs the kill -9 loop 100 times.
- Test safety valve: `npm test` runs through `scripts/test.mjs`, which limits how many test files run at once across the whole machine (several checkouts or projects share one slot pool), waits while the machine is overloaded, scales time-based waits with the load, and re-runs failed files once on their own (a file that passes only on re-run is listed as flaky and still fails the run). Everything is adjustable; flags win over environment variables, and `npm test -- <flags>` passes them through:

  | Flag | Environment variable | Default |
  | --- | --- | --- |
  | `--slots=N` | `GODRA_TEST_SLOTS` | half the CPUs (min 1) |
  | `--gate-wait=20m` | `GODRA_TEST_GATE_WAIT` | 20 min, then run anyway |
  | `--max-load=N` | `GODRA_TEST_MAX_LOAD` | 1.5 × CPUs (1-minute load average) |
  | `--load-wait=10m` | `GODRA_TEST_LOAD_WAIT` | 10 min, then run anyway |
  | `--min-free-mem=10%` | `GODRA_TEST_MIN_FREE_MEM` | 10% (`0` = ignore; `2G` also works) |
  | `--no-retry` | `GODRA_TEST_RETRY=0` | re-run failed files once |
  | `--retry-ok` | `GODRA_TEST_RETRY_OK=1` | flaky-only runs still exit 1 |
  | `--no-gate` | `GODRA_TEST_GATE=0` | off: no slots, no load wait, no scaling |
  | (none) | `GODRA_TEST_SCALE=N` | auto (1–4); `1` disables scaling |

  `npm run test:raw` is plain `node --test` with the gate off, for reproducing a failure without the safeguards. CI calls `node --test` directly.
- Design and decisions live in [docs/design.md](docs/design.md). Keep behavior and that document in sync, and update `CHANGELOG.md` before a version bump.
- Safety rule: the default must be the safe behavior; if it is inconvenient, add an explicit opt-out (flag, environment variable or `config.json`, see `src/core/config.js`) and document it in design §8.

## Releasing

1. Update `CHANGELOG.md` (replace "unreleased" with the date), README and `docs/design.md`; bump `version` in `package.json`.
2. `npm test` locally (real Godot), and check that CI on `main` is green.
3. `npm pack --dry-run` should list only the intended files.
4. Tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`. The `release` workflow re-runs the fast tests, checks that the tag matches `package.json`, publishes to npm with provenance (authenticated by npm trusted publishing; no token is stored), and creates the GitHub release.
