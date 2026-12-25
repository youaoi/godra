// godra egg serve の Bonjour（mDNS）広告。同じ LAN の iPhone（Egg）が、Mac を見つけられるようにする。説明は docs/features/egg.md。
// ・広告するのは `godra egg serve` が動いている間だけ。サービスは `_godra-egg._tcp`（ローカルドメイン、ポートは待ち受けのポート）
// ・TXT は `v=1` / `id=<Mac ごとの固定 ID>` / `name=<表示用の名前>` の 3 つだけ。トークンは入れない（LAN の誰にでも読める）
// ・新しい依存は足さない。macOS 標準の `dns-sd -R` を子プロセスとして動かす（Linux は `avahi-publish-service`、Windows は広告しない）。
//   引数はシェルを通さず、配列のまま spawn に渡す（名前に特殊文字が入っても、コマンドとして読まれない）
// ・広告に失敗しても serve は止めない（理由を返すだけ）。呼ぶ側が、serve の終了（正常・SIGINT・SIGTERM・supervisor の死）で stop する
import os from 'node:os';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { EXIT, GodraError } from './errors.js';
import { isLoopback, isTailscaleAddress } from './egg-serve.js';

export const SERVICE_TYPE = '_godra-egg._tcp';
export const SERVICE_PREFIX = 'godra-';
export const TXT_VERSION = '1';
export const NAME_MAX_BYTES = 63; // DNS のラベル（サービス名・TXT の name）の上限
export const REGISTER_WAIT_MS = 2000; // 「登録できた」の表示をここまで待つ。出なくても、動いていれば広告中として進む
export const RESTART_DELAY_MS = 300;

// 途中で切らないよう、UTF-8 の文字の境目で n バイトに収める
export function truncateBytes(text, n) {
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > n) break;
    out += ch;
    bytes += b;
  }
  return out;
}

// 表示用の名前（TXT の name）。os.hostname() から、`.local` と制御文字（と、dns-sd が escape として読む `\`）を除き、63 バイト以内にする
export function displayName(hostname = os.hostname()) {
  let s = String(hostname ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\\]/g, '').trim();
  s = s.replace(/\.local\.?$/i, '').trim();
  s = truncateBytes(s, NAME_MAX_BYTES).trim();
  return s === '' ? 'mac' : s;
}

// サービス名（インスタンス名）。`godra-<name>`。同じ名前が LAN にあれば、macOS が自動で数字を付ける
export const instanceName = (name) => truncateBytes(`${SERVICE_PREFIX}${name}`, NAME_MAX_BYTES).trim();

export const txtRecords = ({ id, name }) => [`v=${TXT_VERSION}`, `id=${id}`, `name=${name}`];

// 広告に使う外部コマンド。戻り値: { cmd, args } | { reason }
export function buildCommand({ platform = process.platform, port, instance, txt }) {
  if (platform === 'darwin') return { cmd: 'dns-sd', args: ['-R', instance, SERVICE_TYPE, 'local', String(port), ...txt] };
  if (platform === 'linux') return { cmd: 'avahi-publish-service', args: [instance, SERVICE_TYPE, String(port), ...txt] };
  if (platform === 'win32') return { reason: 'Windows では Bonjour の広告をしません' };
  return { reason: `${platform} では Bonjour の広告をしません` };
}

// ---- 広告するかどうか ----

// LAN のアドレスか: プライベート IPv4（10/8、172.16/12、192.168/16）とリンクローカル（169.254/16、fe80::/10）、IPv6 の ULA（fc00::/7）
export function isLanAddress(host) {
  const h = String(host).trim().toLowerCase();
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const o = m.slice(1).map(Number);
    if (o.some((n) => n > 255)) return false;
    return o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168) || (o[0] === 169 && o[1] === 254);
  }
  if (net.isIPv6(h)) return /^fe[89ab][0-9a-f]:/.test(h) || /^f[cd][0-9a-f]{2}:/.test(h);
  return false;
}
const isAnyAddress = (host) => host === '0.0.0.0' || host === '::'; // 全アドレス。LAN の側にも出る

const TRUE = /^(1|true|yes|on)$/i;
const FALSE = /^(0|false|no|off)$/i;

// 環境変数 GODRA_EGG_BONJOUR（0 / 1）。未指定は undefined。読めない値は USAGE
// godra.toml や config.json からは変えられない（リポジトリに入るファイルで、LAN への広告を勝手に変えさせないため）
export function bonjourFromEnv(env = process.env) {
  const v = env.GODRA_EGG_BONJOUR;
  if (v === undefined || v === '') return undefined;
  if (TRUE.test(v)) return true;
  if (FALSE.test(v)) return false;
  throw new GodraError('USAGE', `環境変数 GODRA_EGG_BONJOUR が読めません: ${JSON.stringify(v)}`, { exit: EXIT.USAGE, hint: '0（広告しない）か 1（広告する）で指定してください' });
}

// フラグ（--bonjour / --no-bonjour）> 環境変数 > 既定（アドレスで決める）。
// 戻り値: { advertise: bool, reason?, warning?, source }。reason は広告しない理由、warning は広告するが届かない見込みのとき
export function decide({ host, flagOn = false, flagOff = false, env = process.env } = {}) {
  if (flagOn && flagOff) throw new GodraError('USAGE', '--bonjour と --no-bonjour は、いっしょに使えません', { exit: EXIT.USAGE });
  let want; // true | false | undefined
  let source = 'default';
  if (flagOn) { want = true; source = 'flag'; } else if (flagOff) { want = false; source = 'flag'; } else {
    want = bonjourFromEnv(env);
    if (want !== undefined) source = 'env';
  }
  const turnedOff = source === 'flag' ? '--no-bonjour が指定されているので、広告しません' : 'GODRA_EGG_BONJOUR=0 なので、広告しません';
  if (want === false) return { advertise: false, reason: turnedOff, source };
  const reach = classify(host);
  if (want === true) return { advertise: true, source, ...(reach.reachable ? {} : { warning: `${reach.why}。Bonjour は、同じ LAN の端末には届きません（--bonjour は検証用です）` }) };
  return reach.reachable ? { advertise: true, source } : { advertise: false, reason: reach.reason, source };
}

// 待ち受けアドレスが、mDNS の届く LAN か
function classify(host) {
  if (isAnyAddress(host) || isLanAddress(host)) return { reachable: true };
  if (isLoopback(host)) {
    return { reachable: false, why: `待ち受けが ${host}（ループバック）です`, reason: `ループバック（${host}）では Bonjour は届きません。同じ Wi-Fi でつなぐなら --host <LAN のアドレス>` };
  }
  if (isTailscaleAddress(host)) {
    return { reachable: false, why: `待ち受けが ${host}（Tailscale）です`, reason: 'Tailscale では Bonjour は使えません。同じ Wi-Fi でつなぐなら `--host <LAN のアドレス>`' };
  }
  return { reachable: false, why: `待ち受けが ${host} で、LAN のアドレスではありません`, reason: `${host} は LAN のアドレス（10.x / 172.16〜31.x / 192.168.x / リンクローカル）ではないので、広告しません。広告するなら --bonjour` };
}

// ---- 広告の子プロセス ----

const REGISTERED = /registered and active|Established under name/i; // dns-sd / avahi-publish-service が「登録できた」ときに出す行
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastLine = (s) => String(s).split('\n').map((x) => x.trim()).filter(Boolean).pop() ?? '';

// 広告を始める。広告できなければ { advertised: false, reason }（投げない）。
// 戻り値（成功）: { advertised: true, name, displayName, id, service, port, command, pid(), beginStop(), stop() }
//   beginStop: 止める合図を受けたとき・process の exit イベントの中から（同期だけで SIGTERM を送り、勝手に再起動しないようにする）
//   stop: 止めて、終わるのを待つ（2 秒で SIGKILL）
// onNotice: 始まったあとに起きたこと（再起動・断念）を 1 行で知らせる
export async function startAdvertise({
  port, id, name = displayName(), platform = process.platform, spawnFn = spawn, env = process.env,
  onNotice = () => {}, waitMs = REGISTER_WAIT_MS, restartDelayMs = RESTART_DELAY_MS,
}) {
  const instance = instanceName(name);
  const built = buildCommand({ platform, port, instance, txt: txtRecords({ id, name }) });
  if (built.reason) return { advertised: false, reason: built.reason };
  const { cmd, args } = built;
  const childEnv = { ...env };
  delete childEnv.GODRA_TOKEN; // 渡す必要がない
  let child = null;
  let stopping = false;
  let restarted = false;

  // 1 回起動して、「登録できた」「終了した」「起動できなかった」「待ちきれなかった（動いてはいる）」のどれかで返る
  const launch = () => new Promise((resolve) => {
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
    let c;
    try { c = spawnFn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv, shell: false }); } catch (e) {
      return resolve({ ok: false, fatal: true, reason: `${cmd} を起動できません（${e.code ?? e.message}）` });
    }
    child = c;
    let seen = '';
    const onData = (d) => { seen = (seen + d).slice(-2000); if (REGISTERED.test(seen)) done({ ok: true }); };
    c.stdout?.on('data', onData);
    c.stderr?.on('data', onData); // 読み捨てるだけでも、パイプを詰まらせないために要る
    const timer = setTimeout(() => done({ ok: true, pending: true }), waitMs);
    c.once('error', (e) => done({ ok: false, fatal: true, reason: e.code === 'ENOENT' ? `${cmd} が見つかりません` : `${cmd} を起動できません（${e.code ?? e.message}）` }));
    c.once('exit', (code, sig) => done({ ok: false, reason: `${cmd} が終了しました（${sig ? `シグナル ${sig}` : `コード ${code}`}${lastLine(seen) ? `: ${lastLine(seen)}` : ''}）` }));
  });

  let r = await launch();
  if (!r.ok && !r.fatal && !stopping) { // 起動の途中で終わった: 1 回だけ、やり直す
    restarted = true;
    await sleep(restartDelayMs);
    r = await launch();
  }
  if (!r.ok) { try { child?.kill('SIGTERM'); } catch { /* 既に終わった */ } return { advertised: false, reason: `広告できません（${r.reason}）` }; }

  // 始まったあとに、子が勝手に終わったとき: 1 回だけ再起動を試み、だめなら 1 行出して諦める
  const watch = (c) => {
    const died = (code, sig) => {
      // Ctrl-C は、端末が dns-sd にも直接届ける。止める合図の処理（beginStop）が先に走るよう、少し待ってから判断する
      setTimeout(() => {
        if (stopping || c !== child) return;
        const why = sig ? `シグナル ${sig}` : `コード ${code}`;
        if (restarted) { onNotice(`Bonjour: 広告が止まりました（${cmd} が終了しました: ${why}）。iPhone からは、手入力か QR でつないでください`); return; }
        restarted = true;
        onNotice(`Bonjour: ${cmd} が終了しました（${why}）。1 回だけ、やり直します`);
        sleep(restartDelayMs).then(() => {
          if (stopping) return;
          return launch().then((x) => {
            if (stopping) return;
            if (x.ok) watch(child);
            else onNotice(`Bonjour: 広告を再開できませんでした（${x.reason}）。iPhone からは、手入力か QR でつないでください`);
          });
        });
      }, 100);
    };
    if (c.exitCode !== null || c.signalCode !== null) died(c.exitCode, c.signalCode); else c.once('exit', died);
  };
  watch(child);

  const alive = () => !!child && child.exitCode === null && child.signalCode === null;
  const adv = {
    advertised: true, name: instance, displayName: name, id, service: SERVICE_TYPE, port, command: [cmd, ...args],
    pid: () => child?.pid,
    beginStop() { stopping = true; if (alive()) { try { child.kill('SIGTERM'); } catch { /* 既に終わった */ } } },
    async stop() {
      stopping = true;
      const c = child;
      if (!c || c.exitCode !== null || c.signalCode !== null) return;
      await new Promise((resolve) => {
        const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* 既に終わった */ } }, 2000);
        c.once('exit', () => { clearTimeout(t); resolve(); });
        try { c.kill('SIGTERM'); } catch { clearTimeout(t); resolve(); }
      });
    },
  };
  return adv;
}
