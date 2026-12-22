// leaks の後段: 時間の経過で増え続けるものを選ぶ。終了時の警告を godot.log から拾う。

const COUNTERS = ['objects', 'nodes', 'resources', 'orphans', 'memory_static_bytes'];

// samples の列の中で、一度も減らず、最初より増えたもの = 増え続けている。
// 増えたが途中で減ったもの（出して消す敵など）は、growing にしない
export function trend(values) {
  const delta = values.at(-1) - values[0];
  let drops = 0;
  let rises = 0;
  for (let i = 1; i < values.length; i++) {
    if (values[i] < values[i - 1]) drops += 1;
    if (values[i] > values[i - 1]) rises += 1;
  }
  return { first: values[0], last: values.at(-1), delta, growing: delta > 0 && drops === 0 && rises >= 2 };
}

export function analyzeWatch(samples) {
  const counters = {};
  for (const k of COUNTERS) if (samples.every((s) => s[k] !== null && s[k] !== undefined)) counters[k] = trend(samples.map((s) => s[k]));
  const classes = (key) => {
    const names = new Set(samples.flatMap((s) => Object.keys(s[key] ?? {})));
    return [...names].map((name) => ({ class: name, ...trend(samples.map((s) => s[key]?.[name] ?? 0)) }))
      .filter((r) => r.delta !== 0).sort((a, b) => Number(b.growing) - Number(a.growing) || b.delta - a.delta);
  };
  const tree = classes('treeClasses');
  const orphan = classes('orphanClasses');
  const growing = [
    ...tree.filter((r) => r.growing).map((r) => ({ where: 'tree', ...r })),
    ...orphan.filter((r) => r.growing).map((r) => ({ where: 'orphan', ...r })),
  ];
  return { samples: samples.length, counters, tree, orphan, growing };
}

// 終了時にエンジンが出す警告。クラス名と ID は、--verbose で起動したときだけ出る
export function exitLeaks(log) {
  const out = { objects: 0, resources: 0, rids: [], stringNames: 0, instances: [], lines: [] };
  for (const line of log.split('\n')) {
    let m;
    if ((m = /(\d+) ObjectDB instances? (?:were|was)? ?leaked at exit/.exec(line)) || (m = /ObjectDB instances leaked at exit()/.exec(line))) out.objects += Number(m[1] || 1);
    else if ((m = /(\d+) resources? still in use at exit/.exec(line))) out.resources += Number(m[1]);
    else if ((m = /(\d+) RIDs? of type "([^"]+)" (?:were|was) leaked/.exec(line))) out.rids.push({ type: m[2], count: Number(m[1]) });
    else if ((m = /(\d+) unclaimed string names? at exit/.exec(line))) out.stringNames += Number(m[1]);
    else if ((m = /^Leaked instance: ([^:]+):(\d+)(?: - (.*))?/.exec(line))) out.instances.push({ class: m[1], id: m[2], info: m[3] ?? '' });
    else continue;
    out.lines.push(line.trim());
  }
  return out;
}
