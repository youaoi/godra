extends RefCounted
# godra 拡張「ops」: wait_for / emit / call / type_into / press / monkey。
# 説明は docs/features/ops.md。bridge.gd の関数（_eval / _make_evaluator / _start_step / _queue_input / _ser など）は、読んで使うだけで、書き換えない。

const COMMANDS := ["wait_for", "wait_for_expr", "emit", "call", "type_into", "press", "monkey"]

# 自分で動かす step / input の応答 id。supervisor は、待っていない id の応答を無視するので、結果は自分で（本物の id で）返す。
const STEP_ID := "godra-ops"
# call で直接は呼ばせない（private を呼ぶ制限や、ここの検査を迂回できてしまう）メソッド
const CALL_BLOCKED := ["call", "callv", "call_deferred", "call_thread_safe", "rpc", "rpc_id", "set_script"]
const MONKEY_CHARS := "abcXYZ019 -_あいう漢"
const MONKEY_KEY_RATE := 0.3   # --keys があるとき、そのステップがキーになる確率

var _b                      # ブリッジ（bridge.gd のノード）
var _jobs: Array = []       # 実行中の wait_for / monkey
var _watch := _Watch.new()  # monkey 中のゲームのエラーを集める


# monkey 中にゲームが出したエラー（push_error・スクリプトのエラー。警告は除く）を集めるロガー。
class _Watch extends Logger:
	var mutex := Mutex.new()
	var errors: Array = []
	var on := false
	func _log_error(function, file, line, code, rationale, editor_notify, error_type, script_backtraces) -> void:
		if error_type == Logger.ERROR_TYPE_WARNING:
			return
		mutex.lock()
		if on and errors.size() < 50:
			var msg := str(rationale) if str(rationale) != "" else str(code)
			var e := {"file": str(file), "line": int(line), "function": str(function), "message": msg}
			if script_backtraces is Array and script_backtraces.size() > 0 and script_backtraces[0] != null and script_backtraces[0].has_method("format"):
				e["backtrace"] = str(script_backtraces[0].format()).strip_edges().left(400)
			errors.append(e)
		mutex.unlock()
	func begin() -> void:
		mutex.lock(); errors = []; on = true; mutex.unlock()
	func take() -> Array:
		mutex.lock(); var out := errors.duplicate(); errors = []; mutex.unlock()
		return out
	func stop() -> void:
		mutex.lock(); on = false; mutex.unlock()


# bridge の step の「until」に差し込む条件。_eval(obj) が obj.run() を呼ぶので、毎フレーム、ここから job を 1 フレーム進める。
class _Cond extends RefCounted:
	var owner
	var job: Dictionary
	func run():
		return owner._tick(job)


func setup(b) -> void:
	_b = b
	OS.add_logger(_watch)
	# 終了時に外さないと、リーク検出に godra 自身のロガーが混ざる
	b.tree_exiting.connect(func() -> void: OS.remove_logger(_watch))


func handle(b, id, cmd: String, args: Dictionary) -> void:
	match cmd:
		"wait_for", "wait_for_expr":
			_wait_for(id, cmd, args)
		"emit":
			_emit(id, args)
		"call":
			_call(id, args)
		"type_into":
			_type_into(id, args)
		"press":
			_press(id, args)
		"monkey":
			_monkey(id, args)


# 毎フレーム、ゲームのノードより先に呼ばれる。凍結せずに待っているものは、ここで 1 フレームずつ進める。
func on_frame(b, completed: bool) -> void:
	if _jobs.is_empty():
		return
	var rest: Array = []
	for job in _jobs:
		if _job_over(job, completed):
			_finish(job)
		else:
			rest.append(job)
	_jobs = rest


func _job_over(job: Dictionary, completed: bool) -> bool:
	if job["step_driven"]:
		# bridge の step が動いている間は続ける。終わった（満たした・上限・期限・ゲームが pause した）ら、ここで返す
		if _b._step.get("id", null) == STEP_ID:
			return false
		if job["status"] == "":
			job["status"] = "timeout" if _wall(job) >= int(job["timeout_ms"]) else "interrupted"
		return true
	if completed and _tick(job):
		return true
	if _wall(job) >= int(job["timeout_ms"]):
		job["status"] = "timeout"
		return true
	return false


func _wall(job: Dictionary) -> int:
	return Time.get_ticks_msec() - int(job["t0"])


func _game_ms(job: Dictionary) -> int:
	if int(_b._fps) > 0:
		return int(round(float(job["frames"]) * 1000.0 / float(_b._fps)))
	return _wall(job)


# 1 フレーム進んだあとの判定。true なら終わり（job["status"] に理由）
func _tick(job: Dictionary) -> bool:
	if job["type"] == "monkey":
		return _monkey_tick(job)
	job["frames"] += 1
	if _wait_check(job):
		if job["status"] == "":
			job["status"] = "met"
		return true
	if int(job["max_frames"]) > 0 and int(job["frames"]) >= int(job["max_frames"]):
		job["status"] = "timeout"
		return true
	if _wall(job) >= int(job["timeout_ms"]):
		job["status"] = "timeout"
		return true
	return false


func _finish(job: Dictionary) -> void:
	_cleanup(job)
	if job["type"] == "monkey":
		_watch.stop()
		var errs: Array = _watch.take()
		(job["errors"] as Array).append_array(errs)
		_b._send({"id": job["id"], "ok": true, "result": {
			"seed": job["seed"], "status": job["status"], "steps": job["steps_done"], "frames": job["frames"],
			"clicks": job["clicks"], "keys": job["keys_n"], "texts": job["texts"], "idle": job["idle"], "skipped": job["skipped"],
			"errors": job["errors"], "seq": job["seq"], "wall_ms": _wall(job), "ms_per_step": job["k"],
		}})
		return
	if job["status"] == "error":
		return _b._err(job["id"], "RUNTIME_ERROR", str(job["detail"]))
	_b._send({"id": job["id"], "ok": true, "result": {
		"met": job["status"] == "met", "status": job["status"], "kind": job["kind"], "frames": job["frames"], "ms": _game_ms(job),
		"wall_ms": _wall(job), "frozen": job["step_driven"], "detail": job["detail"],
	}})


func _cleanup(job: Dictionary) -> void:
	if job.has("node") and is_instance_valid(job["node"]) and job["node"].is_connected(job["sig"], job["callable"]):
		job["node"].disconnect(job["sig"], job["callable"])


# bridge の step を、自分の条件（until）で動かす。凍結中は、これで 1 フレームずつ進める（step と同じ仕組み）。
func _start_driver(job: Dictionary, max_frames: int) -> bool:
	_b._start_step(STEP_ID, {"n": {"f": 1}, "until": "true", "max": {"f": max_frames + 2}, "deadlineMs": int(job["timeout_ms"]) + 500})
	if _b._step.get("id", null) != STEP_ID:
		return false
	var c := _Cond.new()
	c.owner = self
	c.job = job
	_b._step["until"] = c
	return true


# ゲームの側で出たエラーを、file:line つきで読めるようにする（bridge の _fmt_errors は exec のヘッダ行を引くので、ここでは使わない）
func _fmt(errs: Array) -> String:
	var lines: Array = []
	for e in errs:
		lines.append("%s（%s:%d）" % [e["message"], e["file"], int(e["line"])])
	return "\n".join(lines)


func _node(id, path: String) -> Node:
	var n: Node = _b.get_tree().root.get_node_or_null(path) if path != "" else null
	if n == null:
		_b._err(id, "NODE_NOT_FOUND", "ノードが見つかりません: %s" % path, "godra find <pattern> で探せます")
	return n


# ---------------------------------------------------------------- 引数（JSON → Variant）

# JSON の数値は、すべて float で届く。整数の値は int に直す（int の引数にも、float の引数にも渡せる）。
# {"$": "Vector2", "v": [x, y]} のように書くと、Vector2 / Vector2i / Vector3 / Color / NodePath に直す。
func _conv(v):
	match typeof(v):
		TYPE_FLOAT:
			if is_finite(v) and v == floorf(v) and absf(v) < 9.0e15:
				return int(v)
			return v
		TYPE_ARRAY:
			var out: Array = []
			for x in v:
				out.append(_conv(x))
			return out
		TYPE_DICTIONARY:
			if v.has("$"):
				return _typed(v)
			var d := {}
			for k in v:
				d[k] = _conv(v[k])
			return d
	return v


func _typed(d: Dictionary):
	var a = d.get("v", [])
	match str(d["$"]):
		"Vector2":
			if a is Array and a.size() == 2:
				return Vector2(float(a[0]), float(a[1]))
		"Vector2i":
			if a is Array and a.size() == 2:
				return Vector2i(int(a[0]), int(a[1]))
		"Vector3":
			if a is Array and a.size() == 3:
				return Vector3(float(a[0]), float(a[1]), float(a[2]))
		"Color":
			if a is String:
				return Color(str(a))
			if a is Array and (a.size() == 3 or a.size() == 4):
				return Color(float(a[0]), float(a[1]), float(a[2]), float(a[3]) if a.size() == 4 else 1.0)
		"NodePath":
			return NodePath(str(a))
	return d


func _conv_list(raw) -> Array:
	var out: Array = []
	if raw is Array:
		for x in raw:
			out.append(_conv(x))
	return out


# ---------------------------------------------------------------- wait_for

func _wait_for(id, cmd: String, args: Dictionary) -> void:
	var kind := str(args.get("kind", ""))
	# 式を評価するのは wait_for_expr だけ（supervisor が exec 扱いにする）。wait_for に式が紛れても評価しない
	if (cmd == "wait_for_expr") != (kind == "expr"):
		return _b._err(id, "BAD_ARGS", "式（--expr）は wait_for_expr でだけ待てます")
	var job := {
		"id": id, "type": "wait", "kind": kind, "frames": 0, "status": "", "detail": "", "t0": Time.get_ticks_msec(),
		"timeout_ms": maxi(1, int(args.get("waitMs", 10000))), "max_frames": int(args.get("maxFrames", 0)), "step_driven": false,
	}
	var root: Node = _b.get_tree().root
	match kind:
		"node":
			var mode := str(args.get("mode", "exists"))
			if not ["exists", "missing", "visible", "hidden"].has(mode):
				return _b._err(id, "BAD_ARGS", "不明な条件: %s" % mode, "exists | missing | visible | hidden")
			job["path"] = str(args.get("path", ""))
			job["mode"] = mode
		"signal":
			var path := str(args.get("path", ""))
			var sig := str(args.get("signal", ""))
			var node: Node = _node(id, path)
			if node == null:
				return
			if not node.has_signal(sig):
				return _b._err(id, "SIGNAL_UNKNOWN", "%s にシグナル %s がありません（%s）" % [path, sig, node.get_class()], "シグナル名を確かめてください")
			var argc := 0
			for s in node.get_signal_list():
				if str(s["name"]) == sig:
					argc = (s["args"] as Array).size()
					break
			# シグナルの引数は捨てる（待つだけ）
			var c := Callable(self, "_on_signal").bind(job).unbind(argc)
			node.connect(sig, c)
			job["node"] = node
			job["sig"] = sig
			job["callable"] = c
			job["fired"] = false
			job["path"] = path
		"expr":
			var ev: Dictionary = _b._make_evaluator(str(args.get("expr", "")))
			if ev.has("error"):
				return _b._err(id, "COMPILE_ERROR", "--expr: " + str(ev["error"]))
			job["obj"] = ev["obj"]
		"idle":
			job["n"] = maxi(1, int(args.get("n", 1)))
			job["idle_sig"] = null
			job["idle_count"] = 0
		_:
			return _b._err(id, "BAD_ARGS", "待つ条件がありません（node / signal / expr / idle）")
	var frozen: bool = _b.get_tree().paused
	if frozen and not _b._step.is_empty():
		_cleanup(job)
		return _b._err(id, "STEP_BUSY", "別の step が実行中です")
	if _wait_check(job):
		if job["status"] == "":
			job["status"] = "met"
		return _finish(job)
	if job["status"] == "error":
		return _finish(job)
	if frozen:
		# 凍結中は、時間が進まない。上限は「フレーム数」で見る（--frames、なければ --timeout をゲームの時間に直す）
		if int(job["max_frames"]) <= 0:
			var fps: int = int(_b._fps) if int(_b._fps) > 0 else 60
			job["max_frames"] = maxi(1, int(ceil(float(job["timeout_ms"]) * fps / 1000.0)))
		job["step_driven"] = true
		if not _start_driver(job, int(job["max_frames"])):
			_cleanup(job)
			return _b._err(id, "STEP_BUSY", "凍結中のゲームを進められませんでした", "godra step の実行中ではないか確かめてください")
	_jobs.append(job)


func _on_signal(job: Dictionary) -> void:
	job["fired"] = true


# 条件を、いまの状態で判定する。式の実行エラーのときは job["status"] = "error"（true を返して終える）
func _wait_check(job: Dictionary) -> bool:
	var root: Node = _b.get_tree().root
	match str(job["kind"]):
		"node":
			var n: Node = root.get_node_or_null(str(job["path"]))
			var vis := false
			if n != null:
				if n is CanvasItem:
					vis = (n as CanvasItem).is_visible_in_tree()
				elif n is Window:
					vis = (n as Window).visible
				else:
					vis = true
			job["detail"] = "%s: 存在=%s 表示=%s" % [job["path"], n != null, vis]
			match str(job["mode"]):
				"exists":
					return n != null
				"missing":
					return n == null
				"visible":
					return n != null and vis
				"hidden":
					return n == null or not vis
		"signal":
			job["detail"] = "%s の %s: %s" % [job["path"], job["sig"], "発火した" if job["fired"] else "まだ発火していません"]
			return bool(job["fired"])
		"expr":
			var r: Dictionary = _b._eval(job["obj"])
			if r.has("error"):
				job["status"] = "error"
				job["detail"] = "--expr: " + str(r["error"])
				return true
			job["detail"] = "式の値: %s" % JSON.stringify(_b._ser(r["value"], 0))
			return bool(r["value"])
		"idle":
			# state（watch しているノードの状態とノード数）が、n フレーム続けて変わらない
			var sig := JSON.stringify([_b._watched(["godra_watch", "mcp_watch"], [], 40), _b.get_tree().get_node_count()])
			if job["idle_sig"] != null and job["idle_sig"] == sig:
				job["idle_count"] += 1
			else:
				job["idle_count"] = 0
			job["idle_sig"] = sig
			job["detail"] = "state が変わらないフレーム: %d / %d" % [job["idle_count"], job["n"]]
			return int(job["idle_count"]) >= int(job["n"])
	return false


# ---------------------------------------------------------------- emit / call

func _signal_argc(node: Node, sig: String) -> int:
	for s in node.get_signal_list():
		if str(s["name"]) == sig:
			return (s["args"] as Array).size()
	return -1


func _emit(id, args: Dictionary) -> void:
	var path := str(args.get("path", ""))
	var sig := str(args.get("signal", ""))
	var node := _node(id, path)
	if node == null:
		return
	if not node.has_signal(sig):
		return _b._err(id, "SIGNAL_UNKNOWN", "%s にシグナル %s がありません（%s）" % [path, sig, node.get_class()])
	var argv := _conv_list(args.get("args", []))
	var want := _signal_argc(node, sig)
	if want >= 0 and argv.size() != want:
		return _b._err(id, "ARGS_MISMATCH", "シグナル %s は引数 %d 個ですが、%d 個渡されました" % [sig, want, argv.size()], "--arg を、シグナルの引数の数だけ付けてください")
	var recv := node.get_signal_connection_list(sig).size()
	_b._cap.begin()
	node.callv("emit_signal", [sig] + argv)
	var errs: Array = _b._cap.end()
	if not errs.is_empty():
		return _b._err(id, "RUNTIME_ERROR", "シグナルを受けた側でエラーが出ました: " + _fmt(errs))
	_b._send({"id": id, "ok": true, "result": {"emitted": true, "receivers": recv}})


func _method_info(node: Node, m: String) -> Dictionary:
	for info in node.get_method_list():
		if str(info["name"]) == m:
			return info
	return {}


func _call(id, args: Dictionary) -> void:
	var path := str(args.get("path", ""))
	var m := str(args.get("method", ""))
	var re := RegEx.new()
	re.compile("^[A-Za-z_][A-Za-z0-9_]*$")
	if re.search(m) == null:
		return _b._err(id, "BAD_METHOD", "メソッド名は識別子だけです（式は書けません）: %s" % m, "式を評価したいときは godra exec を使ってください")
	if m.begins_with("_") and not bool(args.get("allowPrivate", false)):
		return _b._err(id, "PRIVATE_METHOD", "%s は private（_ で始まる）です" % m, "呼ぶには --allow-private を付けてください")
	if CALL_BLOCKED.has(m):
		return _b._err(id, "METHOD_BLOCKED", "%s は call では呼べません" % m, "呼びたいメソッドを直接指定してください")
	var node := _node(id, path)
	if node == null:
		return
	if not node.has_method(m):
		return _b._err(id, "METHOD_NOT_FOUND", "%s にメソッド %s がありません（%s）" % [path, m, node.get_class()])
	var argv := _conv_list(args.get("args", []))
	var info := _method_info(node, m)
	if not info.is_empty() and (int(info["flags"]) & METHOD_FLAG_VARARG) == 0:
		var total := (info["args"] as Array).size()
		var least := total - (info["default_args"] as Array).size()
		if argv.size() < least or argv.size() > total:
			return _b._err(id, "ARGS_MISMATCH", "%s は引数 %s 個ですが、%d 個渡されました" % [m, str(total) if least == total else "%d〜%d" % [least, total], argv.size()], "--arg を引数の数だけ付けてください")
	_b._cap.begin()
	var v = node.callv(m, argv)
	var errs: Array = _b._cap.end()
	if not errs.is_empty():
		return _b._err(id, "RUNTIME_ERROR", _fmt(errs))
	_b._send({"id": id, "ok": true, "result": {"value": _b._ser(v, 0)}})


# ---------------------------------------------------------------- type_into

func _type_into(id, args: Dictionary) -> void:
	var path := str(args.get("path", ""))
	var node := _node(id, path)
	if node == null:
		return
	if not (node is LineEdit or node is TextEdit):
		return _b._err(id, "NOT_TEXT_INPUT", "%s は LineEdit / TextEdit ではありません（%s）" % [path, node.get_class()], "文字を入れられるのは LineEdit・TextEdit（CodeEdit を含む）です")
	var c := node as Control
	if c.get_viewport() != _b.get_tree().root:
		return _b._err(id, "NOT_IN_ROOT_VIEWPORT", "%s は SubViewport の中にあります" % path)
	if not c.is_visible_in_tree():
		return _b._err(id, "NOT_VISIBLE", "%s は表示されていません（自分か親が visible=false）" % path, "表示されてから、もう一度")
	if not bool(node.get("editable")):
		return _b._err(id, "NOT_EDITABLE", "%s は editable=false です（入力できません）" % path)
	if c.focus_mode == Control.FOCUS_NONE:
		return _b._err(id, "NOT_FOCUSABLE", "%s は focus_mode=None で、フォーカスできません" % path)
	var text := str(args.get("text", ""))
	c.grab_focus()
	if bool(args.get("clear", false)):
		node.call("clear")
	elif node is LineEdit:
		(node as LineEdit).deselect()
		(node as LineEdit).caret_column = (node as LineEdit).text.length()
	else:
		var te := node as TextEdit
		te.deselect()
		te.set_caret_line(te.get_line_count() - 1)
		te.set_caret_column(te.get_line(te.get_line_count() - 1).length())
	# 文字は unicode つきのキーイベントで送る（IME は使わない。ASCII も日本語も同じ）。全部、同じフレームで届く
	var at: int = _b._clock
	var staged: Array = []
	for i in text.length():
		var ch := text.substr(i, 1)
		if ch == "\n":
			staged.append({"at": at, "ev": _b._key_event("Enter", true)})
			staged.append({"at": at, "ev": _b._key_event("Enter", false)})
			continue
		var k := InputEventKey.new()
		k.unicode = ch.unicode_at(0)
		k.keycode = OS.find_keycode_from_string(ch) & KEY_CODE_MASK
		k.pressed = true
		var k2 := InputEventKey.new()
		k2.unicode = k.unicode
		k2.keycode = k.keycode
		k2.pressed = false
		staged.append({"at": at, "ev": k})
		staged.append({"at": at, "ev": k2})
	if bool(args.get("submit", false)):
		staged.append({"at": at, "ev": _b._key_event("Enter", true)})
		staged.append({"at": at, "ev": _b._key_event("Enter", false)})
	_b._queue.append_array(staged)
	_b._send({"id": id, "ok": true, "result": {"path": path, "type": node.get_class(), "chars": text.length(), "queued": staged.size(), "frozen": _b.get_tree().paused, "warnings": []}})


# ---------------------------------------------------------------- press

func _text_of(n: Node) -> String:
	if not (n is Control) or not ("text" in n):
		return ""
	var t = n.get("text")
	return t if typeof(t) == TYPE_STRING else ""


func _type_ok(n: Node, type: String) -> bool:
	if type == "":
		return true
	var sc = n.get_script()
	return n.is_class(type) or (sc != null and str(sc.get_global_name()) == type)


func _collect_text(n: Node, out: Array) -> void:
	if n is Control and (n as Control).is_visible_in_tree() and n.get_viewport() == _b.get_tree().root and _text_of(n) != "":
		out.append(n)
	for ch in n.get_children():
		_collect_text(ch, out)


func _visible_controls(n: Node, out: Array) -> void:
	if n is Control and (n as Control).is_visible_in_tree() and n.get_viewport() == _b.get_tree().root:
		out.append(n)
	for ch in n.get_children():
		_visible_controls(ch, out)


# 見えている文字のうち、query に合う候補。exact が真なら完全一致、偽なら部分一致
func _matches(t: String, query: String, exact: bool) -> bool:
	if exact:
		return t == query or t.strip_edges() == query
	return t.findn(query) >= 0


# 重ねた Label・tooltip で指す候補（{node, text, point, by}）。同じ Control は 1 回だけ
func _alt_candidates(labels: Array, controls: Array, query: String, type: String, scope: Node, by: String, exact: bool) -> Array:
	var out: Array = []
	var seen := {}
	if by == "label":
		for t in labels:
			var n: Control = t["target"]
			if seen.has(n) or not _type_ok(n, type) or not (scope == t["label"] or scope.is_ancestor_of(t["label"]) or scope == n or scope.is_ancestor_of(n)):
				continue
			if _matches(t["text"], query, exact):
				seen[n] = true
				out.append({"node": n, "text": t["text"], "point": t["center"], "by": by})
	else:
		for c in controls:
			var ctl := c as Control
			if ctl.mouse_filter == Control.MOUSE_FILTER_IGNORE or ctl.tooltip_text == "" or not _type_ok(ctl, type):
				continue
			if _matches(ctl.tooltip_text, query, exact):
				out.append({"node": ctl, "text": ctl.tooltip_text, "point": null, "by": by})
	return out


func _press(id, args: Dictionary) -> void:
	var query := str(args.get("text", ""))
	var type := str(args.get("type", ""))
	var index := int(args.get("index", -1))
	var within := str(args.get("within", ""))
	if query == "":
		return _b._err(id, "BAD_ARGS", "押す対象の表示テキストが空です")
	var scope: Node = _b.get_tree().root
	if within != "":
		scope = _node(id, within)
		if scope == null:
			return
	var all: Array = []
	_collect_text(scope, all)
	# 既定では、マウスを受けない Control（Label など）は押せないので、候補にしない。--type を付けたら、型で絞るだけ
	var exact: Array = []
	var partial: Array = []
	for n in all:
		if not _type_ok(n, type) or (type == "" and (n as Control).mouse_filter == Control.MOUSE_FILTER_IGNORE):
			continue
		var t := _text_of(n)
		if _matches(t, query, true):
			exact.append({"node": n, "text": t, "point": null, "by": "text"})
		elif _matches(t, query, false):
			partial.append({"node": n, "text": t, "point": null, "by": "text"})
	var list: Array = exact if not exact.is_empty() else partial
	var labels: Array = []
	if list.is_empty():
		# Control の文字に無ければ、重ねた Label の文字と tooltip で探す（完全一致 → 部分一致、Label → tooltip）
		var ui = _b._ext_cmds.get("ui_list")
		if ui != null:
			labels = ui.label_targets(_b)
		var controls: Array = []
		_visible_controls(_b.get_tree().root if within == "" else scope, controls)
		for attempt in [["label", true], ["tooltip", true], ["label", false], ["tooltip", false]]:
			list = _alt_candidates(labels, controls, query, type, scope, attempt[0], attempt[1])
			if not list.is_empty():
				break
	if list.is_empty():
		var seen: Array = []
		var shown: Array = []
		for n in all:
			shown.append("\"%s\"(%s)" % [_text_of(n).replace("\n", " "), n.get_class()])
		for t in labels:
			if scope == t["target"] or scope.is_ancestor_of(t["target"]):
				shown.append("\"%s\"(%s に重ねた Label)" % [(t["text"] as String).replace("\n", " "), (t["target"] as Node).get_class()])
		for x in shown:
			if seen.size() >= 20:
				seen.append("…")
				break
			seen.append(x)
		return _b._err(id, "NOT_FOUND", "表示テキスト \"%s\" の押せる Control が見つかりません%s" % [query, "（--type %s）" % type if type != "" else ""], "見えているテキスト: %s" % (", ".join(seen) if not seen.is_empty() else "（なし）"))
	var pick: Dictionary = {}
	if index >= 0:
		if index >= list.size():
			return _b._err(id, "BAD_ARGS", "--index %d は範囲外です（候補は %d 個）" % [index, list.size()])
		pick = list[index]
	elif list.size() > 1:
		var lines: Array = []
		for i in list.size():
			var node: Node = list[i]["node"]
			lines.append("  [%d] %s (%s) \"%s\"" % [i, node.get_path(), node.get_class(), (list[i]["text"] as String).replace("\n", " ")])
		return _b._err(id, "AMBIGUOUS", "表示テキスト \"%s\" の候補が %d 個あります:\n%s" % [query, list.size(), "\n".join(lines)], "--index N で選ぶか、--type / --within で絞ってください")
	else:
		pick = list[0]
	var c := pick["node"] as Control
	var warnings: Array = []
	if c is BaseButton and (c as BaseButton).disabled:
		warnings.append("%s は disabled です（押しても反応しません）" % c.get_path())
	var spec: Dictionary = {"kind": "click_node", "path": str(c.get_path())}
	if pick["point"] != null:
		# 重ねた Label で指したときは、その Label の中心を押す（利用者がその文字を押すのと同じ）
		var p: Vector2 = pick["point"]
		spec = {"kind": "click", "x": p.x, "y": p.y, "space": "viewport"}
	else:
		var center: Vector2 = _b.get_tree().root.get_final_transform() * (c.get_global_transform_with_canvas() * (c.size / 2.0))
		var wsz := Vector2(_b.get_tree().root.size)
		if center.x < 0.0 or center.y < 0.0 or center.x > wsz.x or center.y > wsz.y:
			warnings.append("%s の中心はウィンドウの外です" % c.get_path())
	var before: int = _b._queue.size()
	_b._queue_input(STEP_ID, {"events": [spec]})
	var queued: int = _b._queue.size() - before
	if queued == 0:
		return _b._err(id, "PRESS_FAILED", "%s を押す入力を積めませんでした" % c.get_path())
	var result := {
		"path": str(c.get_path()), "type": c.get_class(), "text": pick["text"], "matches": list.size(),
		"queued": queued, "frozen": _b.get_tree().paused, "warnings": warnings,
	}
	if pick["by"] != "text":
		result["matched_by"] = pick["by"]
	_b._send({"id": id, "ok": true, "result": result})


# ---------------------------------------------------------------- monkey

func _monkey(id, args: Dictionary) -> void:
	for j in _jobs:
		if j["type"] == "monkey":
			return _b._err(id, "MONKEY_BUSY", "monkey が実行中です")
	var keys: Array = []
	for k in args.get("keys", []):
		if OS.find_keycode_from_string(str(k)) == KEY_NONE:
			return _b._err(id, "KEY_UNKNOWN", "不明なキー: %s" % str(k), "例: Space, Enter, A, Left")
		keys.append(str(k))
	var k_frames: int = _b._to_frames(args.get("msPerStep"), 6)
	if k_frames < 0:
		return _b._err(id, "NO_FIXED_FPS", "ms 指定には --fixed-fps（既定）が必要です", "--ms-per-step 6f のように、フレームで指定してください")
	k_frames = maxi(1, k_frames)
	var steps := int(args.get("steps", -1))
	var duration_ms := int(args.get("durationMs", 0))
	var limit_frames := 0
	var limit_ms := 0
	if duration_ms > 0:
		var df: int = _b._to_frames({"ms": duration_ms}, -1)
		if df > 0:
			limit_frames = df
		else:
			limit_ms = duration_ms
	if steps < 0 and duration_ms <= 0:
		steps = 100
	var rng := RandomNumberGenerator.new()
	rng.seed = int(args.get("seed", 0))
	var job := {
		"id": id, "type": "monkey", "frames": 0, "status": "", "t0": Time.get_ticks_msec(),
		"timeout_ms": maxi(1000, int(args.get("waitMs", 60000))), "step_driven": false,
		"rng": rng, "seed": int(args.get("seed", 0)), "k": k_frames, "steps": steps, "limit_frames": limit_frames, "limit_ms": limit_ms,
		"keys": keys, "only_buttons": bool(args.get("onlyButtons", false)), "stop_on_error": bool(args.get("stopOnError", true)),
		"steps_done": 0, "clicks": 0, "keys_n": 0, "texts": 0, "idle": 0, "skipped": 0, "errors": [], "seq": [],
	}
	var frozen: bool = _b.get_tree().paused
	if frozen and not _b._step.is_empty():
		return _b._err(id, "STEP_BUSY", "別の step が実行中です")
	_watch.begin()
	if steps != 0:
		_monkey_act(job)
	if frozen:
		var maxf := 1000000000
		if steps >= 0:
			maxf = steps * k_frames + k_frames + 10
		if limit_frames > 0:
			maxf = mini(maxf, limit_frames + k_frames + 10)
		if not _start_driver(job, maxf):
			_watch.stop()
			return _b._err(id, "STEP_BUSY", "凍結中のゲームを進められませんでした")
		job["step_driven"] = true
	_jobs.append(job)


# 1 フレーム進んだあとの monkey。K フレームごとに、次の操作を選ぶ
func _monkey_tick(job: Dictionary) -> bool:
	job["frames"] += 1
	var errs: Array = _watch.take()
	if not errs.is_empty():
		(job["errors"] as Array).append_array(errs)
		if bool(job["stop_on_error"]):
			job["status"] = "error"
			return true
	if _wall(job) >= int(job["timeout_ms"]):
		job["status"] = "timeout"
		return true
	if int(job["frames"]) % int(job["k"]) != 0:
		return false
	if int(job["steps"]) >= 0 and int(job["steps_done"]) >= int(job["steps"]):
		job["status"] = "steps"
		return true
	if int(job["limit_frames"]) > 0 and int(job["frames"]) >= int(job["limit_frames"]):
		job["status"] = "duration"
		return true
	if int(job["limit_ms"]) > 0 and _wall(job) >= int(job["limit_ms"]):
		job["status"] = "duration"
		return true
	_monkey_act(job)
	return false


# 操作できる Control の種類。BaseButton（disabled でないもの）。--only-buttons でなければ、入力欄・スライダ・一覧・タブも
func _monkey_kind(c: Control, only_buttons: bool) -> String:
	if c is BaseButton:
		return "" if (c as BaseButton).disabled else "button"
	if only_buttons:
		return ""
	if c is LineEdit or c is TextEdit:
		return "text" if bool(c.get("editable")) else ""
	if c is Range or c is ItemList or c is Tree or c is TabBar:
		return "area"
	return ""


func _cand_walk(n: Node, only_buttons: bool, out: Array) -> void:
	if n is Control:
		var c := n as Control
		var root: Window = _b.get_tree().root
		if c.is_visible_in_tree() and c.mouse_filter != Control.MOUSE_FILTER_IGNORE and c.get_viewport() == root and c.size.x >= 1.0 and c.size.y >= 1.0 and _monkey_kind(c, only_buttons) != "":
			if root.get_visible_rect().has_point(c.get_global_transform_with_canvas() * (c.size / 2.0)):
				out.append(c)
	for ch in n.get_children():
		_cand_walk(ch, only_buttons, out)


func _monkey_act(job: Dictionary) -> void:
	var rng: RandomNumberGenerator = job["rng"]
	var at := int(job["frames"])
	job["steps_done"] = int(job["steps_done"]) + 1
	var keys: Array = job["keys"]
	var cands: Array = []
	_cand_walk(_b.get_tree().root, bool(job["only_buttons"]), cands)
	var use_key := false
	if keys.size() > 0:
		use_key = cands.is_empty() or rng.randf() < MONKEY_KEY_RATE
	if use_key:
		var key := str(keys[rng.randi_range(0, keys.size() - 1)])
		if _monkey_queue(job, [{"kind": "key", "key": key}], [{"kind": "key", "key": key, "at": "%df" % at}]):
			job["keys_n"] += 1
		return
	if cands.is_empty():
		job["idle"] += 1
		return
	var c: Control = cands[rng.randi_range(0, cands.size() - 1)]
	var kind := _monkey_kind(c, bool(job["only_buttons"]))
	var local := c.size / 2.0
	if kind != "button":
		local = Vector2(rng.randf_range(0.1, 0.9) * c.size.x, rng.randf_range(0.1, 0.9) * c.size.y)
	var pos: Vector2 = c.get_global_transform_with_canvas() * local
	var x := snappedf(pos.x, 0.01)
	var y := snappedf(pos.y, 0.01)
	var specs: Array = [{"kind": "click", "x": x, "y": y, "space": "viewport"}]
	var rec: Array = [{"kind": "click", "x": x, "y": y, "at": "%df" % at, "note": str(c.get_path())}]
	var typed := ""
	if kind == "text":
		for i in rng.randi_range(1, 3):
			typed += MONKEY_CHARS.substr(rng.randi_range(0, MONKEY_CHARS.length() - 1), 1)
		specs.append({"kind": "text", "text": typed, "at": {"f": 1}})
		rec.append({"kind": "text", "text": typed, "at": "%df" % (at + 1), "note": str(c.get_path())})
	if _monkey_queue(job, specs, rec):
		job["clicks"] += 1
		if typed != "":
			job["texts"] += 1


# 入力を積んで、実際に積めたときだけ、seq（再現用の操作の列）に記録する
func _monkey_queue(job: Dictionary, specs: Array, rec: Array) -> bool:
	for s in specs:
		if not s.has("at"):
			s["at"] = {"f": 0}
	var before: int = _b._queue.size()
	_b._queue_input(STEP_ID, {"events": specs})
	if _b._queue.size() == before:
		job["skipped"] += 1
		return false
	(job["seq"] as Array).append_array(rec)
	return true
