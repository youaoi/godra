import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { GodraError, EXIT } from './errors.js';
import { projectId } from './paths.js';

// cwd から上へ project.godot を探す（git のトップまで。なければファイルシステムの根まで）。
export function findProject(dir0) {
  // 場所の指定が無いときは cwd。シナリオの step は、cwd（シナリオの置き場所）ではなく、指定されたプロジェクトを使う（determinism）
  const startDir = dir0 ?? (process.env.GODRA_SCENARIO_PROJECT || process.cwd());
  let top = null;
  try {
    top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: startDir, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    // git の外
  }
  let dir = fs.realpathSync(path.resolve(startDir));
  for (;;) {
    if (fs.existsSync(path.join(dir, 'project.godot'))) {
      const real = fs.realpathSync(dir);
      return { dir: real, id: projectId(real), name: path.basename(real) };
    }
    const parent = path.dirname(dir);
    if (parent === dir || (top && dir === fs.realpathSync(top))) break;
    dir = parent;
  }
  throw new GodraError('NO_PROJECT', `project.godot が見つかりません（${startDir} から上へ探しました）`, {
    exit: EXIT.USAGE,
    hint: 'Godot プロジェクトの中で実行するか、-s <id|名前> を使ってください',
  });
}
