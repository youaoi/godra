import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { GodraError, EXIT } from './errors.js';
import { projectId } from './paths.js';

// godra start の内部指定: 環境変数 GODRA_START_PIN=<dev>:<ino>（viewer の run が、登録したフォルダの dev:ino を渡す）。
// あれば cwd の直下の project.godot だけを見る（親へ遡らない）。cwd が、渡された dev:ino のフォルダでなく、project.godot が通常のファイルでなければ NO_PROJECT。
export const PIN_ENV = 'GODRA_START_PIN';

// 登録したフォルダが、登録したときのままか（dev:ino の一致・直下の project.godot が通常のファイル）。パスは、メッセージに出さない
function findPinned(pin) {
  const none = () => new GodraError('NO_PROJECT', '登録したプロジェクトが見つかりません（フォルダが入れ替わった可能性があります）', { exit: EXIT.USAGE });
  let real;
  let st;
  try {
    real = fs.realpathSync(process.cwd());
    st = fs.statSync(real, { bigint: true });
    if (!fs.lstatSync(path.join(real, 'project.godot')).isFile()) throw new Error('not a file');
  } catch { throw none(); }
  if (`${st.dev}:${st.ino}` !== pin) throw none();
  return { dir: real, id: projectId(real), name: path.basename(real) };
}

// cwd から上へ project.godot を探す（git のトップまで。なければファイルシステムの根まで）。
export function findProject(dir0) {
  if (dir0 === undefined && process.env[PIN_ENV]) return findPinned(process.env[PIN_ENV]); // 内部指定: 親を遡らない（GODRA_SCENARIO_PROJECT より優先）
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
