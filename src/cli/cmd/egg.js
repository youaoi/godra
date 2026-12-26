// Egg の待ち受け。Godot は起動せず、端末側のブリッジが逆接続してくるのを待つ。説明は docs/features/egg.md。
// supervisor は src/supervisor/main.js（p.remote があるとき）。ここでは引数を確かめて、supervisor を起動し、接続先とトークンを画面に出す。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse, parseDuration } from '../main.js';
import { EXIT, GodraError } from '../../core/errors.js';
import { findProject } from '../../core/project.js';
import { sessionDir } from '../../core/paths.js';
import { isAlive, readSession, reapStale } from '../../core/session.js';
import { gitInfo } from '../../core/fleet.js';
import { intOf, setting } from '../../core/config.js';
import { loadOrCreateToken } from '../../core/egg-token.js';
import { DEFAULT_PORT, VIEWER_ENCRYPTION_NOTICE, VIEWER_RUN_NOTICE, authFailureLine, bannerLines, checkHost, classifyHost, isAnyAddress, hostWarnings, legacyAuthFailureLine, legacyModeFrom, maxRunFrom, maxViewersFrom, runEnvFrom, runIntervalFrom, runTimeoutFrom, pairName, pairNameWanted, pairQrFallbacks, pairUri, pairingLines, pickHosts, pickPairHost, parseViewerRuns, pickPairHosts, preAuthPerIpFrom, resolveToken } from '../../core/egg-serve.js';
import { CALL_TIMEOUT_MS, pickEggSession } from '../../core/egg-call.js';
import { DEFAULT_TIMEOUT_MS, eggPush } from '../../core/egg-push.js';
import { eggLs, eggPlay, eggStop, recordStart, recordStop, scenarioLs, scenarioPlay, scenarioPull, scenarioPush, scenarioRm } from '../../core/egg-ops.js';
import { isWildcard } from '../../core/egg-http.js';
import { sq } from '../../core/shellquote.js';
import { createPairFile, createServePairFile, readSavedToken } from '../../core/egg-pairfile.js';
import { decide as decideBonjour, displayName, startAdvertise } from '../../core/egg-bonjour.js';
import { loadOrCreateId } from '../../core/egg-id.js';

export const help = [
  '  egg serve [--port 47600] [--host <addr>] [--token <T>] [--rotate-token] [--no-exec | --allow-exec] [--no-qr] [--show-uri] [--pair-file] [--no-pair-name] [--bonjour | --no-bonjour] [--lan] [--legacy-auth | --no-legacy-auth] [--qr-host tailscale|lan|<addr>|all] [--viewer | --viewer-control [--viewer-run <名前>=<パス>]…]   端末の Godot（Egg）の接続を待ち受ける（Godot は起動しない。接続後は state / exec / input / step などが、普通のセッションとして使える）',
  '        --host の既定は Tailscale のアドレス（100.64.0.0/10。無ければ 127.0.0.1）。トークンはどの host でも必須。--host a,b（カンマ区切り）で、複数のアドレスを同時に待ち受けられます（4 つまで）。認証前の接続の枠・失敗の回数・接続の置き換えは、すべてのアドレスで共有します',
  '        --lan（または GODRA_EGG_LAN=1）: 既定の待ち受けに、LAN のアドレス（プライベート IPv4。複数あれば既定の経路のもの 1 つ）を足す。既定は足さない（LAN の接続では、トークンは送られませんが、通信の内容は暗号化されません。Tailscale は暗号化される）。godra.toml からは変えられません。QR / .godraegg の host は、待ち受けている Tailscale / LAN のアドレスを全部（最大 4。loopback は入れません。先頭が既定の接続先: Tailscale、無ければ LAN）。--qr-host <待ち受けているアドレス> | tailscale | lan | loopback で 1 つに絞れます。--qr-host all で全経路を明示します。QR に入りきらないときは、name → id → 追加の host（後ろから）の順に QR から外します（--show-uri と .godraegg は、いつも全部）。古い Egg は、先頭の host だけを読みます',
  '        認証: チャレンジ応答（proto 2）。トークンは ws:// に流れません（サーバーとブリッジが、お互いにトークンを知っていることを HMAC で証明し合います。偽の Mac にトークンは渡りません）。認証後の通信は ws:// のままで、暗号化も改ざんの検出もしません（能動的な中間者による認証後の乗っ取り・盗聴は防げません）',
  '        --legacy-auth / --no-legacy-auth（または GODRA_EGG_LEGACY_AUTH=allow|deny。godra.toml からは変えられません）: トークンを平文で送る旧方式（proto 1）の扱い。既定は、127.0.0.1 と Tailscale のリスナーでだけ受け（起動中 1 回、警告を出す）、LAN・0.0.0.0・ほかのアドレスでは断る（4401）。--legacy-auth はどのリスナーでも受け、--no-legacy-auth はどのリスナーでも断る',
  '        トークンの決め方: --token > 環境変数 GODRA_TOKEN > 保存済みのトークン > 新しく生成して保存。指定したトークン（--token / GODRA_TOKEN）は 24 文字以上（短いものは USAGE。proof を盗聴されたときの総当たりを防ぐため。指定しなければ強い乱数を生成します）で、保存しません。保存先は <GODRA_HOME>/egg-token（0600。1 台の Mac に 1 つ）なので、再起動しても同じトークンが使え、Egg のペアリングをやり直さずに済みます（保存済みのときは、トークンの文字を画面に出しません。QR には入ります）',
  '        --rotate-token: 保存済みのトークンを捨てて、新しく生成して保存します（ペアリングが無効になります。端末をなくしたときなどに。--token / GODRA_TOKEN とは併用できません）',
  '        端末（TTY）には、接続先とトークンの QR コードを出します（端末のカメラで読むと Egg が開く）。--no-qr で止める。--show-uri で、QR の下に URI（トークンを含む）も出す。--json では、QR の代わりに result.pairUri（トークンを含む。ログに残さないこと）',
  '        --viewer（または GODRA_EGG_VIEWER=1）: 閲覧者（Egg の「リモート」タブ）を受けて、Mac で動いているほかのセッション（godra start）の一覧と画面（静止画）を見せる。--viewer-control（または GODRA_EGG_VIEWER_CONTROL=1。--viewer を含む）は、入力（クリック・ドラッグ・キー）も受ける。既定は無効で、godra.toml からは有効にできません。閲覧者の通信は暗号化されません（画面と入力が同じネットワークの人に見えうる。Tailscale 経由なら Tailscale が暗号化します）。受けるのは sessions / shot / input だけ（exec や stop は通しません）。同時に受ける数は GODRA_EGG_MAX_VIEWERS（1〜8、既定 2）。ブリッジ（ゲームの接続）には影響しません',
  '        --viewer-run <名前>=<パス>（--viewer-control が要ります。繰り返せる。16 件まで。godra.toml・config.json からは登録できません）: 閲覧者（iPhone の「リモート」タブ）が、Mac で事前に登録したプロジェクトだけを、godra で起動できるようにします。パスの直下に project.godot が要ります。名前は英小文字・数字・. _ - の 1〜32 文字。iPhone から渡せるのは登録名だけで、パス・引数・シーン・フラグは渡せません。起動は godra start --gui --realtime --no-exec --no-takeover 固定で、プロジェクトのコードが、この Mac で動きます。パスは iPhone に返しません。同時に走る起動は 1 件、起動の間隔はサーバー全体で既定 2 秒（失敗が続くと伸びる。GODRA_EGG_VIEWER_RUN_INTERVAL_MS）、viewer から起動したセッションの同時数は GODRA_EGG_VIEWER_MAX_RUN（1〜8、既定 2）まで。要求は projects / run です',
  '        認証前の接続（hello を送る前）は、1 つの相手（IP）につき同時 4 本まで（全体で 16 本）。環境変数 GODRA_EGG_MAX_PRE_AUTH_PER_IP（1〜64）で変えられます',
  '        --token はプロセス一覧（ps）に見えるので、環境変数 GODRA_TOKEN で渡すことを勧めます。Ctrl-C か godra stop で止まる。詳しくは docs/features/egg.md',
  '        Bonjour: 同じ LAN の Egg が Mac を見つけられるよう、待ち受けの間だけ `_godra-egg._tcp` を広告します（TXT は v=1 / id=<Mac ごとの固定 ID> / name=<Mac の名前> だけ。トークンは入れません。macOS は dns-sd、Linux は avahi-publish-service を使う。Windows は広告しません）。既定は、--host が LAN のアドレス（10.x / 172.16〜31.x / 192.168.x / リンクローカル）か 0.0.0.0 のときだけ。127.x と Tailscale では広告しません（mDNS が届かないため）。--no-bonjour で常に止める、--bonjour でアドレスに関係なく出す（検証用）。環境変数 GODRA_EGG_BONJOUR=0/1 でも指定できます（フラグが優先。godra.toml では変えられません）。広告に失敗しても待ち受けは続けます。ホスト名が同じ LAN の全員に見えます',
  '        ペアリング URI（QR / --show-uri / --json の pairUri / .godraegg）の形: godra-egg://pair?host=…[&host=…]&token=…&name=<Mac の名前>&id=<この Mac の ID>（host= は経路の数だけ繰り返す）。name と id は省略可で、表示と、同じ Mac を見分けるためだけに使い、認証には使いません（秘密ではありません）。name は Bonjour の TXT の name と同じ値（ホスト名から .local と制御文字を除き、60 文字まで）、id は Bonjour の TXT の id と同じ値（<GODRA_HOME>/egg-id の 32 文字の hex。ランダムで、ホスト名などは含みません。作れなければ付けずに続けます）。--no-pair-name（または GODRA_EGG_PAIR_NAME=0。godra.toml からは変えられません）で、name だけを外します（Bonjour とは独立）',
  '        --pair-file: AirDrop 用のファイル（.godraegg。中身は QR と同じ URI = トークンを含む）を、0700 の一時フォルダに 0600 で作る。止めると消える。パスだけを画面と --json に出す。既定では作りません',
  '  egg push [<プロジェクトのパス>] [--name <名前>] [--play] [--scene res://x.tscn] [--session <名前>] [--timeout 5m] [--host <addr>] [--godot <path>] [--preset <名前>] [--include <glob,…>] [--show-url]',
  '        プロジェクトを pck にして、使い捨ての HTTP サーバー（egg serve と同じアドレス。1 回限りの乱数のパス。pck と project.godot の 2 つだけ。取得されたら閉じる）で端末に取りに来てもらい、sha256 を確かめて入れる。--play で、そのまま再生',
  '        --no-exec のセッションでは使えません（端末のメソッドを呼ぶため）。URL は画面にも --json にも出さない（--show-url のときだけ）。--preset: プロジェクトの export_presets.cfg のプリセットを使う（無指定は、iOS 向けの一時のプリセット）',
  '        配信の接続は、通信が 30 秒進まなければ切り（GODRA_EGG_HTTP_IDLE_MS、0 で無効）、同じ相手（IP）から同時に 4 本まで（GODRA_EGG_HTTP_PER_IP、0 で無効）',
  '  egg play <名前> [--scene res://x.tscn]   端末に入っているプロジェクト（同梱の alpha / beta を含む）を再生する（実行中なら入れ替える）',
  '  egg stop   端末で再生中のゲームを止める',
  '  egg ls   端末の状態（実行中のもの、プロジェクト、シナリオ、取り込み）',
  '  egg scenario ls | pull <名前> [--out <ファイル>] [--force] | push <ファイル> [--name <名前>] | rm <名前> | play <名前> [--speed 1.0] | record start <名前> --project <p> --scene <s> | record stop',
  '        端末の中で再生するシナリオ（{"egg":1,…}。godra の *.scenario.json とは別物）の操作。pull は --out なしなら標準出力へ、--out は既存のファイルを --force なしで上書きしない。push は長い JSON もそのまま渡す',
  '  egg pair --file [--out <フォルダ>] [--force] [--host <addr> | --qr-host tailscale|lan|<addr>|all] [--port N] [--no-pair-name]   AirDrop 用の .godraegg を作る（保存済みのトークンで。無ければ先に egg serve。動いているときは、待ち受けている全経路を入れる。--host / --qr-host <アドレス|種類> なら 1 つだけ）。--out なしは新しい一時フォルダ（消すのは自分。消し方を表示）',
  '        play / stop / ls / scenario / push には、共通で [--session <id|名前>]（egg serve のセッション。1 つだけ動いていれば省略可）と [--timeout 10s]（1 回の呼び出しの待ち時間）が使えます。端末がつながらないときは、Egg を前面にして待機の画面にしてください',
];

const usage = (message, hint) => new GodraError('USAGE', message, { exit: EXIT.USAGE, hint });

// サブコマンドごとの、使えるオプション（--json / --session はどれでも受ける）
const OPTIONS = {
  serve: ['port', 'host', 'token', 'rotate-token', 'no-exec', 'allow-exec', 'no-qr', 'show-uri', 'pair-file', 'no-pair-name', 'bonjour', 'no-bonjour', 'lan', 'legacy-auth', 'no-legacy-auth', 'qr-host', 'viewer', 'viewer-control', 'viewer-run'],
  push: ['name', 'play', 'scene', 'timeout', 'godot', 'preset', 'include', 'host', 'show-url'],
  play: ['scene', 'timeout'],
  stop: ['timeout'],
  ls: ['timeout'],
  pair: ['file', 'out', 'force', 'host', 'port', 'qr-host', 'no-pair-name'],
  scenario: ['out', 'force', 'name', 'speed', 'project', 'scene', 'timeout'],
};
const SUBCOMMANDS = Object.keys(OPTIONS);
const COMMON = new Set(['json', 'session']);

export const commands = {
  // 改名の案内だけ（補完とヘルプには出さない。互換の別名ではない）
  ios: async () => {
    throw usage('`godra ios` は `godra egg` に改名しました', 'godra egg serve [--port N] [--host H] [--token T] [--rotate-token] [--no-qr] [--show-uri]（詳しくは godra egg --help）');
  },
  egg: async (args) => {
    const { values, positionals } = parse(args, {
      port: { type: 'string' }, host: { type: 'string' }, token: { type: 'string' },
      'rotate-token': { type: 'boolean' }, 'no-exec': { type: 'boolean' }, 'allow-exec': { type: 'boolean' }, 'no-qr': { type: 'boolean' }, 'show-uri': { type: 'boolean' },
      'pair-file': { type: 'boolean' }, 'no-pair-name': { type: 'boolean' }, bonjour: { type: 'boolean' }, 'no-bonjour': { type: 'boolean' }, lan: { type: 'boolean' }, 'legacy-auth': { type: 'boolean' }, 'no-legacy-auth': { type: 'boolean' }, 'qr-host': { type: 'string' }, viewer: { type: 'boolean' }, 'viewer-control': { type: 'boolean' }, 'viewer-run': { type: 'string', multiple: true }, name: { type: 'string' }, play: { type: 'boolean' }, scene: { type: 'string' }, timeout: { type: 'string' }, godot: { type: 'string' },
      preset: { type: 'string' }, include: { type: 'string' }, 'show-url': { type: 'boolean' }, file: { type: 'boolean' }, out: { type: 'string' }, force: { type: 'boolean' },
      speed: { type: 'string' }, project: { type: 'string' },
    }, true);
    const [sub, ...rest] = positionals;
    if (!SUBCOMMANDS.includes(sub)) throw usage(`egg のコマンドは ${SUBCOMMANDS.join(' / ')} です（godra egg serve で、端末の接続を待ち受けます）`, 'godra egg --help');
    for (const k of Object.keys(values)) {
      if (!COMMON.has(k) && !OPTIONS[sub].includes(k)) throw usage(`--${k} は egg ${sub} では使えません`, 'godra egg --help');
    }
    if (sub === 'serve') {
      if (rest.length) throw usage('egg serve に位置引数はありません（godra egg serve [--port N] [--host H] [--token T] [--rotate-token] [--no-qr] [--show-uri] [--pair-file] [--no-pair-name] [--bonjour | --no-bonjour] [--lan] [--legacy-auth | --no-legacy-auth] [--qr-host tailscale|lan|<addr>|all] [--viewer | --viewer-control [--viewer-run <名前>=<パス>]…]）', 'godra egg --help');
      return serve(values);
    }
    return control(sub, rest, values);
  },
};

// ---- 端末（Egg）の操作 ----

const eggSessionOf = (values) => {
  let project = null;
  try { project = findProject(); } catch { /* プロジェクトの外 */ }
  return pickEggSession(values.session, { project });
};
const callTimeout = (values) => (values.timeout === undefined ? CALL_TIMEOUT_MS : parseDuration(values.timeout, '--timeout'));
const need = (rest, n, text) => { if (rest.length !== n) throw usage(text, 'godra egg --help'); return rest; };

async function control(sub, rest, values) {
  if (sub === 'pair') return pair(rest, values);
  if (sub === 'push') {
    if (rest.length > 1) throw usage('egg push [<プロジェクトのパス>] [--name <名前>] [--play] [--scene res://x.tscn]', 'godra egg --help');
    let projectArg = rest[0];
    if (projectArg === undefined) projectArg = findProject().dir; // プロジェクトの外なら NO_PROJECT
    const quiet = !!values.json || process.env.GODRA_FORMAT === 'json';
    const line = (t) => { if (!quiet) process.stderr.write(`${t}\n`); };
    const data = await eggPush({
      projectArg, name: values.name, play: !!values.play, scene: values.scene, session: values.session,
      timeoutMs: values.timeout === undefined ? DEFAULT_TIMEOUT_MS : parseDuration(values.timeout, '--timeout'),
      godot: values.godot, preset: values.preset, include: values.include === undefined ? undefined : values.include.split(',').map((x) => x.trim()).filter(Boolean),
      host: values.host, showUrl: !!values['show-url'], log: line,
    }, { pickSession: () => eggSessionOf(values) });
    const text = `pushed ${data.name}（pck ${data.bytes} バイト、sha256 ${data.sha256.slice(0, 12)}…）→ ${data.session.name}${data.played ? '（再生しました）' : ''}`;
    return { data, text };
  }
  const timeoutMs = callTimeout(values);
  const session = eggSessionOf(values);
  if (sub === 'play') {
    const [name] = need(rest, 1, 'egg play <名前> [--scene res://x.tscn]');
    return eggPlay(session, name, { scene: values.scene, timeoutMs });
  }
  if (sub === 'stop') { need(rest, 0, 'egg stop に位置引数はありません'); return eggStop(session, { timeoutMs }); }
  if (sub === 'ls') { need(rest, 0, 'egg ls に位置引数はありません'); return eggLs(session, { timeoutMs }); }
  return scenario(session, rest, values, timeoutMs);
}

async function scenario(session, rest, values, timeoutMs) {
  const [op, ...args] = rest;
  const forbid = (...keys) => { for (const k of keys) if (values[k] !== undefined) throw usage(`--${k} は egg scenario ${op} では使えません`, 'godra egg --help'); };
  switch (op) {
    case 'ls': need(args, 0, 'egg scenario ls'); forbid('out', 'force', 'name', 'speed', 'project', 'scene'); return scenarioLs(session, { timeoutMs });
    case 'pull': forbid('name', 'speed', 'project', 'scene'); return scenarioPull(session, need(args, 1, 'egg scenario pull <名前> [--out <ファイル>] [--force]')[0], { out: values.out, force: !!values.force, timeoutMs });
    case 'push': forbid('out', 'force', 'speed', 'project', 'scene'); return scenarioPush(session, need(args, 1, 'egg scenario push <ファイル> [--name <名前>]')[0], { name: values.name, timeoutMs });
    case 'rm': forbid('out', 'force', 'name', 'speed', 'project', 'scene'); return scenarioRm(session, need(args, 1, 'egg scenario rm <名前>')[0], { timeoutMs });
    case 'play': {
      forbid('out', 'force', 'name', 'project', 'scene');
      const speed = values.speed === undefined ? 1 : Number(values.speed);
      if (!Number.isFinite(speed) || speed <= 0 || speed > 100) throw usage(`--speed が読めません: ${values.speed}`, '0 より大きく 100 以下の数（例: 0.5、2）');
      return scenarioPlay(session, need(args, 1, 'egg scenario play <名前> [--speed 1.0]')[0], { speed, timeoutMs });
    }
    case 'record': {
      forbid('out', 'force', 'name', 'speed');
      const [what, ...more] = args;
      if (what === 'start') {
        const [name] = need(more, 1, 'egg scenario record start <名前> --project <p> --scene <s>');
        if (!values.project || !values.scene) throw usage('egg scenario record start には --project と --scene が要ります', '例: godra egg scenario record start run1 --project alpha --scene res://main.tscn');
        return recordStart(session, name, { project: values.project, scene: values.scene, timeoutMs });
      }
      if (what === 'stop') { need(more, 0, 'egg scenario record stop'); forbid('project', 'scene'); return recordStop(session, { timeoutMs }); }
      throw usage('egg scenario record start <名前> --project <p> --scene <s> | record stop', 'godra egg --help');
    }
    default: throw usage('egg scenario ls | pull <名前> | push <ファイル> | rm <名前> | play <名前> | record start|stop', 'godra egg --help');
  }
}

// ---- AirDrop 用のファイル（.godraegg） ----

// URI に載せる Mac の名前と ID（どちらも Bonjour の TXT の name / id と同じ値。秘密ではなく、認証には使わない）。
//  ・name: --no-pair-name / GODRA_EGG_PAIR_NAME=0 なら載せない（id は、ランダムな値で個人の情報を含まないので、載せる）
//  ・id: <GODRA_HOME>/egg-id（無ければ作る）。作れない・読めないときは、id なしで続ける（warnings に 1 行。QR などは止めない）
// 戻り値の idError は、ID を作れなかったときの理由（Bonjour の広告も、同じ ID を使うので、ここで 1 回だけ読む。2 回呼ばない）
function pairExtrasOf(values) {
  const warnings = [];
  let id;
  let idError;
  try {
    const saved = loadOrCreateId();
    id = saved.id;
    warnings.push(...saved.warnings);
  } catch (e) {
    idError = e.code ?? e.message;
    warnings.push(`ペアリングの URI に id を載せられません（この Mac の ID を保存できません: ${idError}）。id なしで続けます`);
  }
  return { name: pairNameWanted({ flagOff: !!values['no-pair-name'] }) ? pairName(displayName()) : undefined, id, idError, warnings };
}

async function pair(rest, values) {
  if (rest.length) throw usage('egg pair に位置引数はありません', 'godra egg pair --file [--out <フォルダ>]');
  if (!values.file) throw usage('egg pair には --file が要ります（QR は、egg serve が端末に出します）', 'godra egg pair --file [--out <フォルダ>] [--force]');
  const token = readSavedToken(); // 作らない。無ければ「先に egg serve」
  let hosts;
  let port;
  if (values.host !== undefined) checkHost(values.host);
  if (values.host !== undefined && values['qr-host'] !== undefined) throw usage('--host と --qr-host は、いっしょに使えません', '--host は渡すアドレスをそのまま指定、--qr-host は待ち受けているアドレスから選びます');
  const explicitPort = values.port === undefined ? undefined : intOf(values.port, '--port', { min: 1, max: 65_535 });
  let running = null;
  try { running = eggSessionOf(values); } catch (e) { if (e.code !== 'NO_SESSION' || values.session) throw e; } // 動いていなければ、既定の決め方
  if (running?.listen) {
    // 待ち受けが複数なら（session の listeners）、QR と同じ決め方（既定は Tailscale、無ければ LAN。--qr-host で選ぶ）
    const ls = (running.listeners?.length ? running.listeners : [running.listen]).map((l) => ({ ...l, kind: l.kind ?? classifyHost(l.host) }));
    // 既定と all は、待ち受けている tailscale / lan の全経路（--host のときは、指定した 1 つ。--qr-host <アドレス|種類> も 1 つ）
    hosts = values.host !== undefined ? [values.host] : pickPairHosts(ls, values['qr-host']).map((l) => l.host);
    port = explicitPort ?? running.listen.port;
  } else {
    // 動いていないと、待ち受けの一覧が無いので、all も既定と同じ（1 つ）
    hosts = [(await pickPairHost({ host: values.host, want: values['qr-host'] === 'all' ? undefined : values['qr-host'] })).host];
    port = explicitPort ?? DEFAULT_PORT;
  }
  const host = hosts[0];
  if (isWildcard(host)) throw usage(`待ち受けが全アドレス（${host}）なので、端末に渡すアドレスを決められません`, '--host に、端末から届くこのマシンのアドレス（Tailscale など）を指定してください');
  const extras = pairExtrasOf(values);
  const f = createPairFile(pairUri({ hosts, port, token, name: extras.name, id: extras.id }), { out: values.out, force: !!values.force });
  const data = { file: f.file, dir: f.dir, bytes: f.bytes, host, ...(hosts.length > 1 ? { hosts } : {}), port, temporary: f.temporary }; // 中身（トークン）は出さない。hosts は経路が複数のときだけ（1 つのときの形は、これまでと同じ）
  const lines = [
    `ペアリングのファイルを作りました: ${f.file}`,
    '  AirDrop などで端末に送り、Egg で開いてください（接続先とトークンが入ります）',
    `  中にトークンが入っています（0600）。送り終えたら消してください: ${f.temporary ? `rm -r ${sq(f.dir)}` : `rm ${sq(f.file)}`}`,
    ...extras.warnings.map((w) => `  注意: ${w}`),
    ...(running ? [] : [`  注意: egg serve が動いていないので、接続先は ${host}:${port}（既定の決め方）にしました。違うときは --host / --port で指定してください`]),
  ];
  return { data, text: lines.join('\n') };
}

async function serve(values) {
  const port = values.port === undefined ? DEFAULT_PORT : intOf(values.port, '--port', { min: 0, max: 65_535 });
  // 待ち受けるアドレス（既定は Tailscale だけ。LAN は --lan / GODRA_EGG_LAN / egg.lan で明示したときだけ。--host a,b で複数）
  const lanOn = !!values.lan || !!setting('egg.lan');
  const plan = await pickHosts({ host: values.host, lan: lanOn });
  // QR / .godraegg に入れる経路。先頭（qr）が既定の接続先で、session の listen（互換の単数）もこれにする。
  // 既定と --qr-host all は、待ち受けている tailscale / lan の全経路（loopback は入れない。最大 4）、--qr-host <アドレス|種類> は、その 1 つだけ
  const pairListeners = pickPairHosts(plan.listeners, values['qr-host']);
  const qr = pairListeners[0];
  const listeners = [qr, ...plan.listeners.filter((l) => l !== qr)];
  const host = { host: qr.host, source: qr.source, notice: plan.notice };
  // godra.toml が安全側を緩められない決まりは、start と同じ（設定の読み方も同じ関数）
  // proto 1（トークンを平文で送る旧方式）を受けるか: フラグ > 環境変数 GODRA_EGG_LEGACY_AUTH > 設定 egg.legacyAuth > 既定（リスナーで決める）。読めない指定は、起動する前に USAGE
  const legacyAuth = legacyModeFrom({ allowFlag: !!values['legacy-auth'], denyFlag: !!values['no-legacy-auth'], setting: setting('egg.legacyAuth') });
  const noExec = values['allow-exec'] ? false : !!(values['no-exec'] || setting('exec.disable'));
  // 閲覧者（Egg の「リモート」タブ）を受けるか: フラグ > 環境変数 / 設定（egg.viewer / egg.viewerControl。godra.toml には書けない）。--viewer-control は --viewer を含む。既定は無効
  const viewerControl = !!values['viewer-control'] || !!setting('egg.viewerControl');
  const viewerOn = viewerControl || !!values.viewer || !!setting('egg.viewer');
  const maxViewers = viewerOn ? maxViewersFrom(process.env) : undefined; // 不正な値は、起動する前に USAGE で断る
  // 閲覧者から起動できるプロジェクト（--viewer-run <名前>=<パス>）。フラグだけ（設定ファイルからは登録できない）。--viewer-control が無ければ、起動する前に USAGE
  const runList = values['viewer-run'] ?? [];
  if (runList.length && !viewerControl) throw usage('--viewer-run には --viewer-control が要ります', '閲覧者に起動を許すには、godra egg serve --viewer-control --viewer-run <名前>=<パス>');
  const viewerRun = parseViewerRuns(runList); // 名前・パス・project.godot の確認と realpath 化。不正なら USAGE
  const maxRun = viewerRun.length ? maxRunFrom(process.env) : undefined;
  const runTuning = viewerRun.length ? { runIntervalMs: runIntervalFrom(process.env), runTimeoutMs: runTimeoutFrom(process.env), runEnv: runEnvFrom(process.env) } : {}; // 間隔・期限・引き継ぐ環境変数（不正な値は、起動する前に USAGE）
  // Bonjour を広告するか（フラグ > 環境変数 GODRA_EGG_BONJOUR > アドレスで決める）。読めない指定は、起動する前に USAGE で断る
  const bonjourPlan = decideBonjour({ hosts: listeners.map((l) => l.host), flagOn: !!values.bonjour, flagOff: !!values['no-bonjour'] });
  pairNameWanted({ flagOff: !!values['no-pair-name'] }); // URI に名前を載せる指定（GODRA_EGG_PAIR_NAME）も、読めなければ、起動する前に USAGE で断る

  // プロジェクトの中なら、そのセッション（godra state などを -s なしで使える）。外なら、ポートで決まる別のセッション
  let proj = null;
  try { proj = findProject(); } catch (e) { if (e.code !== 'NO_PROJECT') throw e; }
  const nonce = crypto.randomBytes(6).toString('hex');
  const id = proj?.id ?? crypto.createHash('sha1').update(`egg:${port || nonce}`).digest('hex').slice(0, 8);
  const name = proj?.name ?? `egg-${port || id}`;
  // このプロジェクトの中で egg serve を動かすと、セッションの id が godra start と同じになるので、同じプロジェクトは起動できない
  if (proj && viewerRun.some((r) => r.dir === proj.dir)) throw usage(`--viewer-run ${viewerRun.find((r) => r.dir === proj.dir).name} は、egg serve を動かしているプロジェクトです。登録できません`, '別のフォルダから egg serve を起動してください');
  reapStale(id);
  const existing = readSession(id);
  if (existing && isAlive(existing.pid)) {
    throw new GodraError('ALREADY_RUNNING', `${name} は既に起動しています（${id}）`, { exit: EXIT.CONFLICT, hint: 'godra stop で止めてから、やり直してください' });
  }

  // トークン: --token > GODRA_TOKEN > 保存済み > 生成して保存。待ち受けが重複していないと分かってから決める（--rotate-token の書き込みは、始まってから）
  const rotate = !!values['rotate-token'];
  const tok = resolveToken({ flag: values.token, env: process.env.GODRA_TOKEN, rotate, store: { load: loadOrCreateToken } });

  const sdir = sessionDir(id);
  fs.mkdirSync(sdir, { recursive: true, mode: 0o700 });
  const projectDir = proj?.dir ?? fs.realpathSync(process.cwd());
  const maxPreAuthPerIp = preAuthPerIpFrom(process.env); // 不正な値は、起動する前に USAGE で断る
  const pingMs = Number(process.env.GODRA_EGG_PING_MS) >= 100 ? Number(process.env.GODRA_EGG_PING_MS) : undefined; // テスト用。既定は 15 秒
  const params = {
    id, name, projectDir, nonce, git: gitInfo(projectDir), noExec,
    timeoutMs: 15_000, hangAfterMs: 0, ttlMs: 0, // 待ち受けは、操作が無くても止めない。固まりの判定もしない（心拍が無い）
    remote: { host: host.host, listen: listeners.map((l) => ({ host: l.host, kind: l.kind })), port, token: tok.token, pingMs, maxPreAuthPerIp, ...(legacyAuth === undefined ? {} : { legacyAuth }), ...(viewerOn ? { viewer: { control: viewerControl, max: maxViewers, ...(viewerRun.length ? { run: viewerRun, maxRun, ...runTuning } : {}) } } : {}) },
  };
  // トークンは ps に見えない 0600 のファイルで渡す（supervisor が読んですぐ消す）
  const paramFile = path.join(sdir, `start-${nonce}.json`);
  const resultFile = path.join(sdir, `result-${nonce}.json`);
  // 止める合図（Ctrl-C など）は、ファイルを書く前から受ける。待ち受けの開始を待つ間に中断されても、supervisor を孤児にせず、トークン入りのファイルを残さない。
  // 待機のあとは、同じ合図を supervisor に転送する（supervisor が止まれば、この前面も終わる）
  let child = null;
  let interrupted = null;
  let bonjour = null; // Bonjour の広告（dns-sd などの子プロセス）。どの経路で終わっても、必ず止める
  const removeParamFile = () => fs.rmSync(paramFile, { force: true });
  process.on('exit', () => { removeParamFile(); bonjour?.beginStop(); }); // どの経路で終わっても、トークン入りのファイルと広告の子を残さない
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      interrupted ??= sig;
      removeParamFile();
      bonjour?.beginStop();
      try { child?.kill(sig); } catch { /* 既に終わった */ }
    });
  }
  fs.writeFileSync(paramFile, JSON.stringify(params), { mode: 0o600 });
  const log = fs.openSync(path.join(sdir, 'supervisor.log'), 'a', 0o600);
  const env = { ...process.env };
  delete env.GODRA_TOKEN; // 子には渡さない（渡すのはファイル）
  // detached にしない: 前面で動かし、Ctrl-C が届くようにする
  child = spawn(process.execPath, [fileURLToPath(new URL('../../../bin/godra.js', import.meta.url)), '__supervise', paramFile], { stdio: ['ignore', log, log, 'ipc'], env });
  fs.closeSync(log);
  // supervisor からの知らせ（認証に失敗した接続があった）を、この端末に 1 行出す。stdout は --json の 1 行などに使うので、stderr に出す。
  // 知らせるのは相手のアドレスだけ（トークンは含まない）。同じ相手につき 1 分に 1 回までは、supervisor 側で絞っている
  child.on('message', (m) => {
    if (m && m.type === 'auth-failed' && typeof m.peer === 'string') process.stderr.write(`${m.why === 'legacy' ? legacyAuthFailureLine(m.peer) : authFailureLine(m.peer)}\n`);
    else if (m && m.type === 'legacy-auth' && typeof m.text === 'string') process.stderr.write(`godra egg serve: 注意: ${m.text.replace(/[\x00-\x1f\x7f]/g, '?').slice(0, 300)}\n`);
  });
  child.channel?.unref?.(); // この接続だけでは、終了を待たせない
  // supervisor の終了は、広告を始める待ち時間の間も取りこぼさないよう、ここで受けておく
  const exited = new Promise((resolve) => child.on('exit', (c, sg) => resolve(c ?? (sg ? 1 : 0))));
  if (interrupted) { try { child.kill(interrupted); } catch { /* 既に終わった */ } } // spawn の前に届いていた合図

  const readResult = () => { try { return JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch { return null; } };
  const deadline = Date.now() + params.timeoutMs;
  let result;
  for (;;) {
    if (interrupted) { // 開始を待つ間に中断された: supervisor の終了を待ち（5 秒で SIGKILL）、結果のファイルも消して、合図の終わり方で終わる
      await new Promise((r) => {
        if (child.exitCode !== null || child.signalCode !== null) return r();
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 既に終わった */ } }, 5000);
        child.once('exit', () => { clearTimeout(t); r(); });
      });
      fs.rmSync(resultFile, { force: true });
      process.exit(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[interrupted] ?? 0));
    }
    if ((result = readResult())) break;
    if (child.exitCode !== null || child.signalCode !== null) {
      await new Promise((r) => setTimeout(r, 200));
      if ((result = readResult())) break;
      fs.rmSync(paramFile, { force: true });
      throw new GodraError('DEAD', 'supervisor が結果を残さずに終了しました', { exit: EXIT.DEAD, hint: `ログ: ${path.join(sdir, 'supervisor.log')}` });
    }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      fs.rmSync(paramFile, { force: true });
      throw new GodraError('TIMEOUT', '待ち受けの開始を待ちきれませんでした', { exit: EXIT.TIMEOUT, hint: `ログ: ${path.join(sdir, 'supervisor.log')}` });
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  fs.rmSync(resultFile, { force: true });
  if (result.ok) tok.commit?.(); // --rotate-token: 待ち受けが始まったので、新しいトークンを保存する
  if (!result.ok) throw new GodraError(result.error.code, result.error.message, { exit: result.error.exit ?? EXIT.GAME, hint: result.error.hint });

  const listenPort = result.session.listen.port;
  const urlOf = (h) => `ws://${net.isIPv6(h) ? `[${h}]` : h}:${listenPort}`;
  const url = urlOf(host.host);
  const listen = listeners.map((l) => ({ host: l.host, port: listenPort, kind: l.kind }));
  // --lan で足した LAN は、トークンは送られないが通信は暗号化されないことを 1 行で知らせる。ほかは、これまでの注意（Tailscale・127.0.0.1 以外のアドレス）
  const hostNotices = [...new Set(listeners.flatMap((l) => (lanOn && l.kind === 'lan'
    ? [`LAN の接続では、トークンは送られませんが、通信の内容は暗号化されません。信頼できる Wi-Fi でだけ使ってください（${l.host}）`]
    : hostWarnings(l.host))))];
  const notices = [...(host.notice ? [host.notice] : []), ...hostNotices, ...(tok.warnings ?? [])];
  if (viewerOn) {
    notices.push(`閲覧者を受け付けます（${viewerControl ? '一覧・画面・入力' : '一覧と画面だけ。入力は受けません'}。同時に ${maxViewers} 人まで）`, VIEWER_ENCRYPTION_NOTICE);
    if (viewerRun.length) notices.push(`${VIEWER_RUN_NOTICE}（${viewerRun.map((r) => r.name).join(' / ')}。起動したセッションの同時数は ${maxRun} まで）`);
  }
  const shown = tok.source === 'generated' ? tok.token : undefined; // 指定されたトークンは、もう知っているので、また出さない
  // ペアリング URI（QR の中身）はトークンを含む。端末への表示と、--json の stdout の 1 行だけに使い、どこにも書かない。
  // 指定されたトークン（--token / GODRA_TOKEN）も入る（画面の文字としては、従来どおり、生成したときだけトークンを出す）
  const extras = pairExtrasOf(values);
  notices.push(...extras.warnings);
  const uriParts = { host: host.host, hosts: pairListeners.map((l) => l.host), port: listenPort, token: tok.token, name: extras.name, id: extras.id };
  const uri = pairUri(uriParts);
  // AirDrop 用のファイル（--pair-file のときだけ）。0700 の一時フォルダの中に 0600 で作り、どの経路で終わっても（SIGINT / SIGTERM を含む。
  // 上の合図の処理は、supervisor を止めて、最後の process.exit まで進む）消す。書けなかったときは、注意を 1 行出して続ける
  let pairFile = null;
  if (values['pair-file']) {
    try {
      pairFile = createServePairFile(uri);
      process.on('exit', () => { try { pairFile.remove(); } catch { /* 無視 */ } });
    } catch (e) { notices.push(`--pair-file: ${e.message}`); }
  }
  // Bonjour。広告に失敗しても、待ち受けは止めない（理由を 1 行出して続ける）。トークンは広告に入れない（id と name だけ）
  const bonjourInfo = { advertised: false, name: null, id: null, ...(bonjourPlan.advertise ? {} : { reason: bonjourPlan.reason }) };
  if (bonjourPlan.advertise) {
    const adId = extras.id ?? null; // ペアリング URI と同じ ID（上の pairExtrasOf で 1 回だけ読んだもの。警告も、そこで出し済み）
    if (!adId) bonjourInfo.reason = `広告できません（この Mac の ID を保存できません: ${extras.idError}）`;
    if (adId) {
      if (bonjourPlan.warning) notices.push(bonjourPlan.warning);
      const adv = await startAdvertise({ port: listenPort, id: adId, onNotice: (t) => process.stderr.write(`${t}\n`) });
      if (adv.advertised) {
        bonjour = adv;
        if (interrupted) adv.beginStop();
        Object.assign(bonjourInfo, { advertised: true, name: adv.name, id: adv.id, displayName: adv.displayName, service: adv.service });
      } else bonjourInfo.reason = adv.reason;
    }
  }
  const bonjourLine = `  Bonjour: ${bonjourInfo.advertised ? `広告中（${bonjourInfo.name}。${bonjourInfo.service}、ポート ${listenPort}）` : bonjourInfo.reason}`;
  if (values.json || process.env.GODRA_FORMAT === 'json') {
    process.stdout.write(`${JSON.stringify({ ok: true, result: {
      id, name, mode: 'egg', url, host: host.host, port: listenPort, listen, pairHosts: uriParts.hosts.map((h) => `${net.isIPv6(h) ? `[${h}]` : h}:${listenPort}`), hostSource: host.source, tokenSource: tok.source, ...(shown ? { token: shown } : {}), noExec, warnings: notices, pid: child.pid, bonjour: bonjourInfo,
      viewer: viewerOn ? { enabled: true, control: viewerControl, max: maxViewers, ...(viewerRun.length ? { run: { count: viewerRun.length, names: viewerRun.map((r) => r.name) } } : {}) } : { enabled: false, control: false }, // 登録したパスは入れない（名前だけ）
      ...(values['no-qr'] ? {} : { pairUri: uri }), // トークンを含む。ログに残さないこと
      ...(pairFile ? { pairFile: pairFile.file } : {}), // パスだけ（中身はトークンを含む）
    } })}\n`);
  } else {
    const color = !process.env.NO_COLOR && process.env.TERM !== 'dumb';
    const pairing = pairingLines({
      uri, qrFallbacks: pairQrFallbacks(uriParts), isTTY: !!process.stdout.isTTY, columns: process.stdout.columns, noQr: !!values['no-qr'], showUri: !!values['show-uri'], color,
      wildcard: isAnyAddress(host.host),
    });
    const pairFileLines = pairFile ? [
      `  AirDrop 用のファイル: ${pairFile.file}`,
      '    端末に送り、Egg で開くと、接続先とトークンが入ります（中身はトークンを含みます。この待ち受けを止めると消えます）',
      ...(isAnyAddress(host.host) ? ['    注意: --host が全アドレス（0.0.0.0 / ::）のままなので、ファイルの接続先は端末から届きません。--host にこのマシンのアドレスを指定してください'] : []),
    ] : [];
    process.stdout.write(`${[...bannerLines({ url, kind: qr.kind, extraUrls: listeners.slice(1).map((l) => ({ url: urlOf(l.host), kind: l.kind, host: l.host })), qrHosts: uriParts.hosts, token: shown, tokenSource: tok.source, tokenFile: tok.file, tokenSaved: !!tok.saved, rotated: rotate, sessionId: id, name, notices }), bonjourLine, ...pairing, ...pairFileLines].join('\n')}\n`);
  }

  // 前面で待つ。止める合図は、上で登録した処理が supervisor に転送する
  const code = await exited;
  await bonjour?.stop(); // process.exit の前に、広告の子が終わるのを待つ（exit のイベントでも、念のため止める）
  process.exit(code);
}
