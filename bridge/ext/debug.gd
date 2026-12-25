extends RefCounted
# godra の拡張: デバッガで止まっている間の受け答え（相手は src/core/debug-hub.js）と、ホットリロード。
# 設計は docs/features/debug.md。止まっている間は _process が回らないので、hub からの知らせ（capture）で動く。

const COMMANDS := ["reload"]
const PAUSED_CMDS := ["state", "find"]   # 止まっている間も答えられるもの（ほかは PAUSED_AT_BREAKPOINT）

var _b
var _where := ""
var _paused_ms := 0
var _shim := ""                          # debug_shim.gd の実際のパス
var _checks := 0
var _applied := {}                       # シーン・リソースのパス → 読み直したときの更新時刻


func setup(b) -> void:
	_b = b
	if OS.get_environment("GODRA_DEBUG") == "1" and EngineDebugger.is_active():
		EngineDebugger.register_message_capture("godra", _on_message)


func handle(b, id, _cmd: String, args: Dictionary) -> void:
	b._send({"id": id, "ok": true, "result": _reload(args)})


# ---------------------------------------------------------------- 止まっている間

func _on_message(message: String, data: Array) -> bool:
	match message:
		"paused":
			_on_paused(str(data[0]))
		"resumed":
			_on_resumed()
		"poll":
			_b._break_beats += 1
			if _b._at_break:
				_poll()
			# 処理し終えた番号を返す。hub は、これで次を送り、捨てられた命令を見つける
			EngineDebugger.send_message("godra:polled", [data[0]])
		"tree":
			_reply(data[0], _b._state({"path": str(data[1]), "depth": int(data[2]), "max": int(data[3])}))
		"describe":
			var names := {}
			for i in data[1]:
				names[str(i)] = _describe(instance_from_id(str(i).to_int()))
			_reply(data[0], names)
		"rearm":
			_b._rearm = true
		"note":
			print(data[0])
		_:
			return false
	return true


func _reply(id, value) -> void:
	EngineDebugger.send_message("godra:reply", [id, JSON.stringify(value)])


func _describe(o) -> String:
	if o == null:
		return "<freed>"
	if o is Node:
		return "%s(%s)" % [o.get_class(), o.get_path() if o.is_inside_tree() else NodePath(o.name)]
	if o is Resource and o.resource_path != "":
		return "%s(%s)" % [o.get_class(), o.resource_path]
	var sc = o.get_script()
	if sc != null and sc.get_global_name() != &"":
		return "%s(%s)" % [o.get_class(), sc.get_global_name()]
	return o.get_class()


func _on_paused(where: String) -> void:
	_where = where
	_paused_ms = Time.get_ticks_msec()
	_b._at_break = true
	# 途中の exec / step には、待たせずに知らせる（残りは再開後に進む。そのときの応答は、もう相手がいない）
	if _b._handling != null:
		_refuse(_b._handling)
	if not _b._step.is_empty():
		_refuse(_b._step["id"])


func _on_resumed() -> void:
	_b._at_break = false
	if not _b._step.is_empty():
		_b._step["started_ms"] = int(_b._step["started_ms"]) + Time.get_ticks_msec() - _paused_ms


func _refuse(id) -> void:
	_b._err(id, "PAUSED_AT_BREAKPOINT", "ブレークポイントで止まっています: %s" % _where, "godra locals で変数、godra continue で再開（止まっている間に使えるのは state / find / stop）")


func _poll() -> void:
	_b._ws.poll()
	match _b._ws.get_ready_state():
		WebSocketPeer.STATE_OPEN:
			_b._say_hello()
			# bridge.gd と同じ約束: 認証が確立する（proto 2 は welcome を検証できる）まで、ready を送らず、受け取ったものはゲームへ渡さない
			if not _b._said_ready and _b._auth.established():
				# 起動の途中（_ready など）で止まった。start を待たせない
				_b._said_ready = true
				var scene: Node = _b.get_tree().current_scene
				_b._send({"ev": "ready", "scene": scene.scene_file_path if scene != null else ""})
			while _b._ws.get_available_packet_count() > 0:
				var text: String = _b._ws.get_packet().get_string_from_utf8()
				if _b._auth.consume(text):
					continue  # challenge / welcome。認証が済むまで、サーバーからのコマンドは、受け付けない
				_answer(text)
		WebSocketPeer.STATE_CLOSED:
			_quit()  # supervisor が居なくなった


func _answer(text: String) -> void:
	var req = JSON.parse_string(text)
	if typeof(req) != TYPE_DICTIONARY or not req.has("id"):
		return
	var cmd := str(req.get("cmd", ""))
	if cmd == "quit":
		_b._send({"id": req["id"], "ok": true, "result": {}})
		_quit()
	elif cmd in PAUSED_CMDS:
		_b._handle(text)
	else:
		_refuse(req["id"])


func _quit() -> void:
	_b.get_tree().quit()
	EngineDebugger.send_message("godra:quit", [])  # hub が、もう止めずに再開する


# ---------------------------------------------------------------- ホットリロード

const CLASS_NAME := "(?m)^[ \\t]*(?:@[^\\n]*[ \\t])?class_name[ \\t]+(\\w+)"


# files: [{path, mtime}]。explicit は、利用者が名指ししたとき（変わっていなくても読み直し、できない理由を出す）
func _reload(args: Dictionary) -> Dictionary:
	var out := {"reloaded": [], "failed": [], "skipped": [], "warnings": [], "scene_restarted": false}
	var explicit := bool(args.get("explicit", false))
	_shim = str(args.get("shim", ""))
	var scene: String = _b.get_tree().current_scene.scene_file_path if _b.get_tree().current_scene != null else ""
	var changed := {}   # パス → GDScript
	var loaded := {}    # 読み込み済みの .gd
	for p in args.get("scripts", []):
		if ResourceLoader.has_cached(p):
			var sc = load(p)
			if sc is GDScript:
				loaded[p] = sc
	for f in args.get("files", []):
		var p := str(f["path"])
		if p.ends_with(".gd"):
			if not loaded.has(p):
				if explicit:
					out["skipped"].append({"path": p, "reason": "まだ読み込まれていません（次に使うときに、新しい内容で読まれます）"})
			elif explicit or _is_changed(p, loaded[p]):
				changed[p] = loaded[p]
		elif explicit or _applied.get(p, 0) != f["mtime"]:
			_applied[p] = f["mtime"]
			if ResourceLoader.has_cached(p):
				_reload_resource(p, out)
			elif not bool(args.get("restartScene", false)) or p != scene:
				out["skipped"].append({"path": p, "reason": "いまのシーンです（--restart-scene で作り直すと反映されます。状態は消えます）" if p == scene else "まだ読み込まれていません（次に使うときに、新しい内容で読まれます）"})
	if not changed.is_empty():
		_quiet(true)
		_reload_scripts(changed, loaded, out)
		_quiet(false)
	if bool(args.get("restartScene", false)) and out["failed"].is_empty():
		out["scene_restarted"] = _b.get_tree().reload_current_scene() == OK
	return out


# 読み直しの文法エラーは結果で返すので、「エラーで止まる」の対象にしない
func _quiet(on: bool) -> void:
	if EngineDebugger.is_active():
		EngineDebugger.send_message("godra:quiet", [on])


# start --rng-seed / --clock は、起動のときにスクリプトの呼び出しを差し替えている（time.gd）。読み直すときも同じにする。
# 適用を試す順に返す（最後のものほど、差し替えが少ない）
func _sources(path: String) -> Array:
	var text := FileAccess.get_file_as_string(path)
	var t = _b._ext_cmds.get("rng_info")
	if t == null or not (t.s_patch_rng or t.s_patch_clock):
		return [text]
	var shim := "preload(%s)" % JSON.stringify(_shim)
	return [true, false].map(func(with_obj): return t._patch_source(text, t._patch_regex(with_obj)).replace(t.SHIM, shim)) + [text]


func _is_changed(path: String, sc: GDScript) -> bool:
	var t = _b._ext_cmds.get("rng_info")
	var now: String = sc.source_code
	if t != null:
		now = now.replace(t.SHIM, "preload(%s)" % JSON.stringify(_shim))
	return not (now in _sources(path))


func _inherits(sc: Script, bases: Array) -> bool:
	var s := sc
	while s != null:
		if s in bases:
			return true
		s = s.get_base_script()
	return false


func _depth(sc: Script) -> int:
	var n := 0
	while sc != null:
		n += 1
		sc = sc.get_base_script()
	return n


func _class_name_of(src: String) -> String:
	var m := RegEx.create_from_string(CLASS_NAME).search(src)
	return m.get_string(1) if m != null else ""


func _script_vars(n: Object) -> Dictionary:
	var out := {}
	for p in n.get_property_list():
		if (int(p["usage"]) & PROPERTY_USAGE_SCRIPT_VARIABLE) != 0:
			out[str(p["name"])] = true
	return out


# スクリプトを 1 つ適用する。{ok, errors: [{line, message}], cancelled: [関数名]}
func _apply(sc: GDScript, src: String) -> Dictionary:
	sc.source_code = src
	_b._cap.begin()
	var err := sc.reload(true)
	var errors: Array = []
	var cancelled: Array = []
	var re := RegEx.create_from_string("^Canceling suspended execution of \"([^\"]*)\"")
	for e in _b._cap.end():
		var m := re.search(str(e["message"]))
		if m != null:
			cancelled.append(m.get_string(1))
		else:
			errors.append({"line": e["line"], "message": e["message"]})
	return {"ok": err == OK, "errors": errors, "cancelled": cancelled}


# 適用せずに、読めるかだけを確かめる（同じフォルダの、存在しない名前のスクリプトとして読む）
func _check(path: String, src: String) -> Array:
	var probe := GDScript.new()
	_checks += 1
	probe.resource_path = "%s.godra-check%d.gd" % [path.get_basename(), _checks]
	var errors: Array = _apply(probe, src)["errors"]
	probe.resource_path = ""
	return errors


func _reload_scripts(changed: Dictionary, loaded: Dictionary, out: Dictionary) -> void:
	var src := {}
	for p in changed:
		src[p] = _sources(p)
		var was := _class_name_of(changed[p].source_code)
		var now := _class_name_of(src[p][-1])
		if was != now:
			out["warnings"].append("%s: class_name の変更（%s → %s）は、再起動するまで、ほかのスクリプトからは見えません" % [p, was if was != "" else "なし", now if now != "" else "なし"])
	# 1 つだけなら、動いているものを壊す前に文法を確かめられる（複数だと、互いの変更に頼っていて、単独では読めないことがある）
	if changed.size() == 1:
		var only: String = changed.keys()[0]
		if _class_name_of(src[only][-1]) == "":
			var errors := _check(only, src[only][-1])
			if not errors.is_empty():
				out["failed"].append({"path": only, "errors": errors, "kept": true})
				return
	var targets: Array = []   # [{path, sc}]。親 → 子の順
	for p in loaded:
		if _inherits(loaded[p], changed.values()):
			targets.append({"path": p, "sc": loaded[p]})
	targets.sort_custom(func(a, b): return _depth(a["sc"]) < _depth(b["sc"]))
	var all: Array = targets.map(func(t): return t["sc"])
	var nodes := {}           # ノード → 読み直す前の、スクリプトの変数
	_collect(_b.get_tree().root, all, nodes)
	var results := {}
	for t in targets:
		t["old"] = t["sc"].source_code
		results[t["path"]] = _apply(t["sc"], src.get(t["path"], [t["old"]])[0])
	# 互いに頼る変更は、相手が新しくなってからなら読める
	for t in targets:
		for text in src.get(t["path"], [t["old"]]):
			if results[t["path"]]["ok"]:
				break
			var r := _apply(t["sc"], text)
			r["cancelled"].append_array(results[t["path"]]["cancelled"])
			results[t["path"]] = r
	for t in targets:
		var p: String = t["path"]
		var r: Dictionary = results[p]
		if not r["ok"]:
			var back := _apply(t["sc"], t["old"])
			out["failed"].append({"path": p, "errors": r["errors"], "kept": back["ok"]})
			continue
		var fresh := {"initialized": {}, "uninitialized": {}}
		var count := 0
		for n in nodes:
			if n.get_script() == t["sc"]:
				count += 1
				_fill_new_vars(n, t["sc"], nodes[n], fresh)
		out["reloaded"].append({"path": p, "kind": "script", "nodes": count, "because_of_base": not changed.has(p),
			"initialized": fresh["initialized"].keys(), "uninitialized": fresh["uninitialized"].keys(), "cancelled": r["cancelled"]})


func _collect(n: Node, scripts: Array, into: Dictionary) -> void:
	if n.get_script() in scripts:
		into[n] = _script_vars(n)
	for c in n.get_children(true):
		_collect(c, scripts, into)


# 追加された変数は null のまま。新しく 1 つ作ったときの値を写す（_init があると副作用が読めないので、作らない）
func _fill_new_vars(n: Node, sc: GDScript, before: Dictionary, fresh: Dictionary) -> void:
	var missing := _script_vars(n).keys().filter(func(v): return not before.has(v) and n.get(v) == null)
	if missing.is_empty():
		return
	var model = null
	if not sc.get_script_method_list().any(func(m): return m["name"] == "_init"):
		model = sc.new()
	for v in missing:
		var d = model.get(v) if model != null else null
		if d == null:
			fresh["uninitialized"][v] = true
		else:
			n.set(v, d)
			fresh["initialized"][v] = true
	if model != null:
		model.free()


func _reload_resource(p: String, out: Dictionary) -> void:
	_b._cap.begin()
	var res: Resource
	if p.ends_with(".gdshader"):
		res = load(p)
		if res is Shader:
			res.code = FileAccess.get_file_as_string(p)
	else:
		res = ResourceLoader.load(p, "", ResourceLoader.CACHE_MODE_REPLACE)
	var errors: Array = _b._cap.end().map(func(e): return {"line": e["line"], "message": e["message"]})
	if res == null:
		out["failed"].append({"path": p, "errors": errors, "kept": true})
	else:
		out["reloaded"].append({"path": p, "kind": "scene" if res is PackedScene else "resource"})
