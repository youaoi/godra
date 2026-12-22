extends Node
# godra のゲーム側ブリッジ。override.cfg の [autoload] から読み込まれる。
# class_name は付けない（symlink を消した後も、グローバルクラスのキャッシュを汚さないため）。

const PROTO := 1
const EXEC_HEADER_LINES := 6
const BUILTIN_PROPS := ["position", "global_position", "rotation", "scale", "visible", "text", "modulate", "z_index", "size", "disabled", "value"]

var _ws := WebSocketPeer.new()
var _said_hello := false
var _said_ready := false
var _hb_thread: Thread
var _hb_stop := false
var _cap := _Cap.new()
var _fps := 60                 # --fixed-fps の値。0 のときは実時間（ms 指定は使えない）
var _clock := 0                # 凍結していない状態で回ったイテレーションの数
var _queue: Array = []         # {at: int, ev: InputEvent}
var _step: Dictionary = {}     # 実行中の step
var _ext: Array = []           # 拡張（bridge/ext/*.gd）
var _ext_cmds: Dictionary = {} # コマンド名 → 拡張
var _last_ran := false         # 直前の process が凍結されずに回ったか


# exec のエラーを集めるロガー
class _Cap extends Logger:
	var mutex := Mutex.new()
	var errors: Array = []
	var capturing := false
	func _log_error(function, file, line, code, rationale, editor_notify, error_type, script_backtraces) -> void:
		mutex.lock()
		if capturing:
			errors.append({"file": str(file), "line": int(line), "message": str(rationale) if str(rationale) != "" else str(code)})
		mutex.unlock()
	func begin() -> void:
		mutex.lock(); errors = []; capturing = true; mutex.unlock()
	func end() -> Array:
		mutex.lock(); capturing = false; var out := errors.duplicate(); mutex.unlock()
		return out


func _enter_tree() -> void:
	var url := OS.get_environment("GODRA_URL")
	if url == "":
		set_process(false)
		return
	process_mode = Node.PROCESS_MODE_ALWAYS
	var fps_env := OS.get_environment("GODRA_FIXED_FPS")
	_fps = int(fps_env) if fps_env != "" else 0
	Input.use_accumulated_input = false
	if OS.get_environment("GODRA_FROZEN") == "1":
		get_tree().paused = true
	_pace()
	OS.add_logger(_cap)
	# 既定の 64 KiB を超える応答（大きな state など）が黙って落ちないように
	_ws.outbound_buffer_size = 16 * 1024 * 1024
	_ws.inbound_buffer_size = 16 * 1024 * 1024
	_ws.connect_to_url(url)
	_load_ext()
	var hb_port := OS.get_environment("GODRA_HB_PORT")
	if hb_port != "":
		_hb_thread = Thread.new()
		_hb_thread.start(_hb_loop.bind(int(hb_port), OS.get_environment("GODRA_TOKEN")))


# 拡張: bridge/ext/*.gd。各スクリプトは const COMMANDS := ["cmd", …] と func handle(b, id, cmd: String, args: Dictionary) -> void を持つ。
# 任意で func setup(b) -> void（読み込み直後）と func on_frame(b, completed: bool) -> void（毎フレーム、ゲームより先）。
# 読み込みはブリッジの起動時だけ（注入したファイルは hello のあとに外されるため）。b は、このブリッジ（b._send / b._err などが使える）。
func _load_ext() -> void:
	var dir_path := (get_script() as Script).resource_path.get_base_dir() + "/ext"
	var d := DirAccess.open(dir_path)
	if d == null:
		return
	var files := Array(d.get_files())
	files.sort()
	for fn in files:
		if not str(fn).ends_with(".gd"):
			continue
		var sc = load(dir_path + "/" + str(fn))
		if sc == null or not (sc is Script):
			push_error("godra: 拡張を読めません: %s" % fn)
			continue
		var consts: Dictionary = (sc as Script).get_script_constant_map()
		if not consts.has("COMMANDS"):
			continue
		var o = sc.new()
		_ext.append(o)
		for c in consts["COMMANDS"]:
			_ext_cmds[str(c)] = o
		if o.has_method("setup"):
			o.setup(self)


func _exit_tree() -> void:
	_hb_stop = true
	_release_pending_input()
	if _hb_thread != null and _hb_thread.is_started():
		_hb_thread.wait_to_finish()


# メインスレッドが固まっても動くように、別スレッドから UDP で生存とフレーム数を知らせる
func _hb_loop(port: int, token: String) -> void:
	var udp := PacketPeerUDP.new()
	udp.set_dest_address("127.0.0.1", port)
	while not _hb_stop:
		var msg := JSON.stringify({"t": token, "f": Engine.get_process_frames(), "ms": Time.get_ticks_msec()})
		udp.put_packet(msg.to_utf8_buffer())
		OS.delay_msec(250)


func _send(msg: Dictionary) -> void:
	var err := _ws.send_text(JSON.stringify(msg))
	if err != OK:
		push_error("godra: 応答を送れません（%d）" % err)


func _process(_delta: float) -> void:
	# ブリッジは autoload なので、毎フレーム、ゲームのノードより先に process される。
	_ws.poll()
	var completed := _last_ran  # 直前のフレームは、凍結されずにゲームが 1 回進んだ
	if completed:
		_clock += 1
	match _ws.get_ready_state():
		WebSocketPeer.STATE_OPEN:
			if not _said_hello:
				_said_hello = true
				_send({"ev": "hello", "token": OS.get_environment("GODRA_TOKEN"), "proto": PROTO,
					"godot": Engine.get_version_info()["string"],
					"headless": DisplayServer.get_name() == "headless"})
			if not _said_ready and Engine.get_process_frames() >= 1 and get_tree().current_scene != null:
				_said_ready = true
				_send({"ev": "ready", "scene": get_tree().current_scene.scene_file_path})
			while _ws.get_available_packet_count() > 0:
				_handle(_ws.get_packet().get_string_from_utf8())
		WebSocketPeer.STATE_CLOSED:
			# supervisor が居なくなったら、孤児にならないよう自分も終わる
			get_tree().quit()
	if _said_ready:
		_drive(completed)
		for o in _ext:
			if o.has_method("on_frame"):
				o.on_frame(self, completed)
	_last_ran = not get_tree().paused
	# --fixed-fps のときは Engine.max_fps が効かない。凍結中に CPU を食い続けないよう、自分で待つ。
	if get_tree().paused and _step.is_empty():
		OS.delay_msec(90)


func _handle(text: String) -> void:
	var req = JSON.parse_string(text)
	if typeof(req) != TYPE_DICTIONARY or not req.has("id"):
		return
	var id = req["id"]
	var args: Dictionary = req.get("args", {})
	match str(req.get("cmd", "")):
		"state":
			var r := _state(args)
			if r.has("error"):
				_send({"id": id, "ok": false, "error": r["error"]})
			else:
				_send({"id": id, "ok": true, "result": r})
		"find":
			_send({"id": id, "ok": true, "result": _find(str(args.get("pattern", "")), str(args.get("type", "")), int(args.get("max", 20)))})
		"exec":
			var er := _exec(str(args.get("code", "")))
			if er.has("error"):
				_send({"id": id, "ok": false, "error": er["error"]})
			else:
				_send({"id": id, "ok": true, "result": er})
		"freeze":
			if not _step.is_empty():
				_err(id, "STEP_BUSY", "step の実行中です")
			else:
				get_tree().paused = true
				_pace()
				_send({"id": id, "ok": true, "result": {"frozen": true}})
		"thaw":
			if not _step.is_empty():
				_err(id, "STEP_BUSY", "step の実行中です")
			else:
				get_tree().paused = false
				_pace()
				_send({"id": id, "ok": true, "result": {"frozen": false}})
		"step":
			_start_step(id, args)
		"input":
			_queue_input(id, args)
		"shot":
			_shot(id, args)
		"quit":
			_send({"id": id, "ok": true, "result": {}})
			get_tree().quit()
		_:
			var cname := str(req.get("cmd", ""))
			if _ext_cmds.has(cname):
				_ext_cmds[cname].handle(self, id, cname, args)
			else:
				_send({"id": id, "ok": false, "error": {"code": "UNKNOWN_CMD", "message": "未対応のコマンド: %s" % cname}})


# ---------------------------------------------------------------- state

func _state(args: Dictionary) -> Dictionary:
	var scene := get_tree().current_scene
	var out := {
		"scene": scene.scene_file_path if scene != null else "",
		"frames": Engine.get_process_frames(),
		"time": Time.get_ticks_msec() / 1000.0,
		"paused": get_tree().paused,
		"fps": Engine.get_frames_per_second(),
		"nodes": get_tree().get_node_count(),
		"headless": DisplayServer.get_name() == "headless",
	}
	var fields: Array = args.get("fields", [])
	var depth := int(args.get("depth", 1))
	var max_n := int(args.get("max", 40))
	var path := str(args.get("path", ""))
	var group := str(args.get("group", ""))
	if path != "":
		var n := get_tree().root.get_node_or_null(path)
		if n == null:
			return {"error": {"code": "NODE_NOT_FOUND", "message": "ノードが見つかりません: %s" % path, "hint": "godra find <pattern> で探せます"}}
		var budget := [max_n]
		out["node"] = _node_info(n, fields, depth, budget)
	elif group != "":
		out["group"] = _watched([group], fields, max_n)
	else:
		out["watched"] = _watched(["godra_watch", "mcp_watch"], fields, max_n)
	return out


func _watched(groups: Array, fields: Array, max_n: int) -> Array:
	var out: Array = []
	var seen := {}
	for g in groups:
		for n in get_tree().get_nodes_in_group(g):
			if seen.has(n) or out.size() >= max_n:
				continue
			seen[n] = true
			var entry := {"path": str(n.get_path()), "type": n.get_class()}
			if n.has_method("_godra_state"):
				entry["state"] = _ser(n._godra_state(), 0)
			elif n.has_method("_mcp_state"):
				entry["state"] = _ser(n._mcp_state(), 0)
			else:
				entry["state"] = _props(n, fields)
			out.append(entry)
	return out


func _node_info(n: Node, fields: Array, depth: int, budget: Array) -> Dictionary:
	budget[0] -= 1
	var info := {"path": str(n.get_path()), "type": n.get_class(), "props": _props(n, fields)}
	var sc = n.get_script()
	if sc != null and sc.get_global_name() != &"":
		info["class"] = str(sc.get_global_name())
	if depth > 0:
		var kids: Array = []
		for c in n.get_children():
			if budget[0] <= 0:
				break
			kids.append(_node_info(c, fields, depth - 1, budget))
		info["children"] = kids
	else:
		info["child_count"] = n.get_child_count()
	return info


func _props(n: Node, fields: Array) -> Dictionary:
	var props := {}
	var names := {}
	for p in n.get_property_list():
		names[p["name"]] = p["usage"]
	if fields.size() > 0:
		for f in fields:
			if names.has(str(f)):
				props[str(f)] = _ser(n.get(str(f)), 0)
		return props
	for b in BUILTIN_PROPS:
		if names.has(b):
			props[b] = _ser(n.get(b), 0)
	for name in names:
		if (int(names[name]) & PROPERTY_USAGE_SCRIPT_VARIABLE) != 0 and not str(name).begins_with("_"):
			props[name] = _ser(n.get(name), 0)
	return props


func _ser(v, depth: int):
	match typeof(v):
		TYPE_NIL, TYPE_BOOL, TYPE_INT, TYPE_STRING:
			return v
		TYPE_FLOAT:
			return v if is_finite(v) else str(v)
		TYPE_STRING_NAME, TYPE_NODE_PATH:
			return str(v)
		TYPE_VECTOR2, TYPE_VECTOR2I:
			return [v.x, v.y]
		TYPE_VECTOR3, TYPE_VECTOR3I:
			return [v.x, v.y, v.z]
		TYPE_COLOR:
			return v.to_html()
		TYPE_ARRAY, TYPE_PACKED_STRING_ARRAY, TYPE_PACKED_INT32_ARRAY, TYPE_PACKED_INT64_ARRAY, TYPE_PACKED_FLOAT32_ARRAY, TYPE_PACKED_FLOAT64_ARRAY, TYPE_PACKED_VECTOR2_ARRAY, TYPE_PACKED_VECTOR3_ARRAY:
			if depth >= 3:
				return "[…]"
			var out: Array = []
			for i in mini(v.size(), 50):
				out.append(_ser(v[i], depth + 1))
			return out
		TYPE_DICTIONARY:
			if depth >= 3:
				return "{…}"
			var out := {}
			for k in v:
				out[str(k)] = _ser(v[k], depth + 1)
			return out
		TYPE_OBJECT:
			if v == null:
				return null
			if v is Node:
				return "%s(%s)" % [v.get_class(), v.get_path() if v.is_inside_tree() else v.name]
			return str(v)
		_:
			return var_to_str(v)


# ---------------------------------------------------------------- find

func _find(pattern: String, type: String, max_n: int) -> Dictionary:
	var out: Array = []
	var total := [0]
	_walk(get_tree().root, pattern, type, max_n, out, total)
	return {"matches": out, "total": total[0]}


func _walk(n: Node, pattern: String, type: String, max_n: int, out: Array, total: Array) -> void:
	var ok := true
	if pattern != "" and not (str(n.name).match(pattern) or str(n.get_path()).match(pattern)):
		ok = false
	if ok and type != "":
		var sc = n.get_script()
		if not (n.is_class(type) or (sc != null and str(sc.get_global_name()) == type)):
			ok = false
	if ok and n != get_tree().root:
		total[0] += 1
		if out.size() < max_n:
			out.append({"path": str(n.get_path()), "type": n.get_class()})
	for c in n.get_children():
		_walk(c, pattern, type, max_n, out, total)


# ---------------------------------------------------------------- exec

func _compile(body: String, as_expression: bool) -> Dictionary:
	var src := "extends RefCounted\nvar tree: SceneTree\nvar root: Node\nfunc get_tree() -> SceneTree:\n\treturn tree\nfunc run():\n"
	if as_expression:
		src += "\treturn (%s)\n" % body
	else:
		for line in body.split("\n"):
			src += "\t%s\n" % line
		src += "\tpass\n"
	var script := GDScript.new()
	script.source_code = src
	_cap.begin()
	var err := script.reload()
	var errors := _cap.end()
	return {"ok": err == OK and errors.is_empty(), "script": script, "errors": errors}


func _fmt_errors(errors: Array) -> String:
	var lines: Array = []
	for e in errors:
		var ln := int(e["line"]) - EXEC_HEADER_LINES
		lines.append(("%d 行目: %s" % [ln, e["message"]]) if ln >= 1 else str(e["message"]))
	return "\n".join(lines)


# 文らしい（式として読むと必ず失敗する）コードか。先に式として読むと、そのたびに godot.log へ Parse Error が出るので、見分ける
func _looks_like_statement(code: String) -> bool:
	if code.contains("\n"):
		return true
	var re := RegEx.new()
	re.compile("^\\s*(var|const|for|while|if|elif|else|match|return|pass|break|continue|assert)\\b|^\\s*[\\w.\\[\\]\"']+\\s*([-+*/|&^%]|<<|>>)?=(?!=)")
	return re.search(code) != null


func _exec(code: String) -> Dictionary:
	var stmt_first := _looks_like_statement(code)
	var c := _compile(code, not stmt_first)
	if not c["ok"]:
		var c2 := _compile(code, stmt_first)
		if not c2["ok"]:
			# 文として読んだ側のエラーを見せる（式として読むのは、文でなかったときの保険）
			var stmt_c: Dictionary = c if stmt_first else c2
			var expr_c: Dictionary = c2 if stmt_first else c
			var errs: Array = stmt_c["errors"] if not (stmt_c["errors"] as Array).is_empty() else expr_c["errors"]
			return {"error": {"code": "COMPILE_ERROR", "message": _fmt_errors(errs) if not errs.is_empty() else "コンパイルできません"}}
		c = c2
	var obj = c["script"].new()
	obj.tree = get_tree()
	obj.root = get_tree().root
	_cap.begin()
	var value = obj.run()
	var errors := _cap.end()
	if not errors.is_empty():
		return {"error": {"code": "RUNTIME_ERROR", "message": _fmt_errors(errors)}}
	return {"value": _ser(value, 0)}


func _err(id, code: String, message: String, hint: String = "") -> void:
	_send({"id": id, "ok": false, "error": {"code": code, "message": message, "hint": hint}})


# 実行中は 60fps、凍結中は 10fps、step 中は制限なし。固定 fps のときは実時間の待ちが無いので、自分で抑える。
func _pace() -> void:
	if not _step.is_empty():
		Engine.max_fps = 0
	elif get_tree().paused:
		Engine.max_fps = 10
	else:
		Engine.max_fps = 60


# ---------------------------------------------------------------- 時間とステップ

func _to_frames(d, default_f: int) -> int:
	if d == null:
		return default_f
	if d.has("f"):
		return int(d["f"])
	if _fps <= 0:
		return -1
	return maxi(1, int(round(float(d["ms"]) * _fps / 1000.0)))


func _make_evaluator(code: String) -> Dictionary:
	var c := _compile(code, true)
	if not c["ok"]:
		return {"error": _fmt_errors(c["errors"]) if not (c["errors"] as Array).is_empty() else "コンパイルできません"}
	var obj = c["script"].new()
	obj.tree = get_tree()
	obj.root = get_tree().root
	return {"obj": obj}


func _eval(obj) -> Dictionary:
	_cap.begin()
	var v = obj.run()
	var errors := _cap.end()
	if not errors.is_empty():
		return {"error": _fmt_errors(errors)}
	return {"value": v}


func _start_step(id, args: Dictionary) -> void:
	if not _step.is_empty():
		return _err(id, "STEP_BUSY", "別の step が実行中です")
	if not get_tree().paused:
		return _err(id, "NOT_FROZEN", "凍結していません", "godra freeze してから step してください")
	var n := _to_frames(args.get("n"), 1)
	if n == 0:
		return _err(id, "BAD_ARGS", "step は 1 フレーム以上を指定してください")
	if n < 0:
		return _err(id, "NO_FIXED_FPS", "ms 指定には --fixed-fps（既定）が必要です", "--realtime を付けずに start してください")
	var step := {"id": id, "n": n, "done": 0, "state": "arm", "reports": [], "met": null, "until": null}
	if args.has("until") and str(args["until"]) != "":
		var ev := _make_evaluator(str(args["until"]))
		if ev.has("error"):
			return _err(id, "COMPILE_ERROR", "--until: " + ev["error"])
		step["until"] = ev["obj"]
		var mx := _to_frames(args.get("max"), 600)
		if mx < 1:
			return _err(id, "NO_FIXED_FPS", "ms 指定には --fixed-fps（既定）が必要です")
		step["n"] = mx
		step["met"] = false
	for code in args.get("reports", []):
		var ev := _make_evaluator(str(code))
		if ev.has("error"):
			return _err(id, "COMPILE_ERROR", "--report: " + ev["error"])
		var b := _eval(ev["obj"])
		if b.has("error"):
			return _err(id, "RUNTIME_ERROR", "--report: " + b["error"])
		step["reports"].append({"expr": str(code), "obj": ev["obj"], "before": _ser(b["value"], 0)})
	step["t0"] = _clock
	step["started_ms"] = Time.get_ticks_msec()
	step["deadline_ms"] = int(args.get("deadlineMs", 0))
	_step = step
	_pace()


func _finish_step() -> void:
	var s := _step
	get_tree().paused = true
	_step = {}
	_pace()
	var reports: Array = []
	for r in s["reports"]:
		var a := _eval(r["obj"])
		reports.append({"expr": r["expr"], "before": r["before"], "after": _ser(a["value"], 0) if not a.has("error") else a["error"]})
	var result := {"frames": s["done"], "time": Time.get_ticks_msec() / 1000.0, "reports": reports}
	if s["until"] != null:
		result["met"] = s["met"]
	_send({"id": s["id"], "ok": true, "result": result})


# step の状態機械。毎フレーム、ゲームのノードが process される直前に呼ばれる。
# step N は、_process を N 回、_physics_process を N 回進める（--fixed-fps と物理の tick が同じ 60 のとき）。
func _drive(completed: bool) -> void:
	if _step.is_empty():
		if not get_tree().paused:
			_inject_due()
		return
	if _step["state"] == "arm":
		_step["state"] = "run"
		get_tree().paused = false
		_pace()
		_inject_due()
		return
	# 進まなくなった step を、居座らせない（実時間の期限、または、ゲームが自分で pause した）
	var why := ""
	if int(_step.get("deadline_ms", 0)) > 0 and Time.get_ticks_msec() - int(_step["started_ms"]) > int(_step["deadline_ms"]):
		why = "STEP_TIMEOUT"
	elif get_tree().paused:
		why = "STEP_INTERRUPTED"
	if why != "":
		var sid = _step["id"]
		get_tree().paused = true
		_step = {}
		_pace()
		var msg := "step が期限内に終わりませんでした" if why == "STEP_TIMEOUT" else "step の途中で、ゲーム自身が pause しました"
		return _err(sid, why, msg, "ゲームのポーズ処理を確認してください。時間は凍結したままです")
	if not completed:
		return
	_step["done"] += 1
	var finishing: bool = _step["done"] >= _step["n"]
	if _step["until"] != null:
		var r := _eval(_step["until"])
		if r.has("error"):
			var id = _step["id"]
			get_tree().paused = true
			_step = {}
			_pace()
			return _err(id, "RUNTIME_ERROR", "--until: " + r["error"])
		if bool(r["value"]):
			_step["met"] = true
			finishing = true
	if finishing:
		return _finish_step()
	_inject_due()


# ---------------------------------------------------------------- 入力

func _inject_due() -> void:
	var rest: Array = []
	for q in _queue:
		if int(q["at"]) <= _clock:
			Input.parse_input_event(q["ev"])
		else:
			rest.append(q)
	_queue = rest


# まだ離していない入力（押しっぱなし）を、終了時にすべて離す。後始末が無いと、入力状態が残ってしまう。
func _release_pending_input() -> void:
	for q in _queue:
		var ev: InputEvent = q["ev"]
		if (ev is InputEventKey or ev is InputEventAction or ev is InputEventMouseButton) and not ev.pressed:
			Input.parse_input_event(ev)
	_queue = []


func _key_event(name: String, pressed: bool) -> InputEventKey:
	var code := OS.find_keycode_from_string(name)
	if code == KEY_NONE:
		return null
	var ev := InputEventKey.new()
	ev.keycode = code & KEY_CODE_MASK
	ev.physical_keycode = code & KEY_CODE_MASK
	ev.ctrl_pressed = (code & KEY_MASK_CTRL) != 0
	ev.shift_pressed = (code & KEY_MASK_SHIFT) != 0
	ev.alt_pressed = (code & KEY_MASK_ALT) != 0
	ev.meta_pressed = (code & KEY_MASK_META) != 0
	ev.pressed = pressed
	return ev


func _num(v: float) -> String:
	return str(int(v)) if v == floorf(v) else String.num(v, 2)


func _queue_input(id, args: Dictionary) -> void:
	var staged: Array = []
	var warnings: Array = []
	for spec in args.get("events", []):
		var at := _to_frames(spec.get("at"), 0)
		var hold := _to_frames(spec.get("hold"), 1)
		if at < 0 or hold < 0:
			return _err(id, "NO_FIXED_FPS", "ms 指定には --fixed-fps（既定）が必要です")
		var base := _clock + at
		match str(spec.get("kind", "")):
			"key":
				var down := _key_event(str(spec.get("key", "")), true)
				if down == null:
					return _err(id, "KEY_UNKNOWN", "不明なキー: %s" % spec.get("key", ""), "例: Space, Enter, A, Ctrl+S, Left")
				var up := _key_event(str(spec.get("key", "")), false)
				staged.append({"at": base, "ev": down})
				staged.append({"at": base + hold, "ev": up})
			"action":
				var name := str(spec.get("action", ""))
				if not InputMap.has_action(name):
					return _err(id, "ACTION_UNKNOWN", "不明なアクション: %s" % name, "InputMap にあるアクション名を指定してください")
				var a1 := InputEventAction.new()
				a1.action = name
				a1.pressed = true
				a1.strength = float(spec.get("strength", 1.0))
				var a2 := InputEventAction.new()
				a2.action = name
				a2.pressed = false
				staged.append({"at": base, "ev": a1})
				staged.append({"at": base + hold, "ev": a2})
			"click", "click_node":
				var pos := Vector2(float(spec.get("x", 0)), float(spec.get("y", 0)))
				var label := "click %s,%s" % [_num(pos.x), _num(pos.y)]
				# 既定は「画面（ビューポート）座標」。godra_state の座標と同じで、stretch の拡大を含めてウィンドウ座標へ直す。
				# space=window のときだけ、渡した値をそのまま使う
				var space := str(spec.get("space", "viewport"))
				if str(spec.get("kind", "")) == "click_node":
					# ノードの中心（画面座標）を、いま計算する（--at で遅らせても、押す位置は送った時点のもの）
					var np := str(spec.get("path", ""))
					var cn := get_node_or_null(np)
					if cn == null:
						return _err(id, "NODE_NOT_FOUND", "ノードが見つかりません: %s" % np, "godra find <pattern> で探せます")
					if not (cn is CanvasItem):
						return _err(id, "NOT_CLICKABLE", "%s は Control / Node2D ではありません（%s）" % [np, cn.get_class()], "押したい Control のパスを指定してください")
					if cn.get_viewport() != get_tree().root:
						return _err(id, "NOT_IN_ROOT_VIEWPORT", "%s は SubViewport の中にあります" % np, "SubViewport 内のノードは、画面座標を調べて click x,y で押してください")
					if not (cn as CanvasItem).is_visible_in_tree():
						return _err(id, "NOT_VISIBLE", "%s は表示されていません（自分か親が visible=false）" % np, "押せる状態になってから、もう一度")
					var local_center := (cn as Control).size / 2.0 if cn is Control else Vector2.ZERO
					pos = (cn as CanvasItem).get_global_transform_with_canvas() * local_center
					space = "viewport"
					label = "click_node %s（中心 %s,%s）" % [np, _num(pos.x), _num(pos.y)]
					if cn is BaseButton and (cn as BaseButton).disabled:
						warnings.append("%s は disabled です（押しても反応しません）" % np)
					elif cn is Control and (cn as Control).mouse_filter == Control.MOUSE_FILTER_IGNORE:
						warnings.append("%s は mouse_filter=IGNORE です（押しても届きません）" % np)
				if space != "window":
					pos = get_tree().root.get_final_transform() * pos
				var wsz := Vector2(get_tree().root.size)
				if pos.x < 0.0 or pos.y < 0.0 or pos.x > wsz.x or pos.y > wsz.y:
					warnings.append("%s はウィンドウの外です（座標系=%s。ウィンドウ %dx%d、画面 %dx%d、画面→ウィンドウの倍率 %.4f）" % [label, space, int(wsz.x), int(wsz.y), int(get_tree().root.get_visible_rect().size.x), int(get_tree().root.get_visible_rect().size.y), get_tree().root.get_final_transform().get_scale().x])
				var btn := int(spec.get("button", 1))
				var mv := InputEventMouseMotion.new()
				mv.position = pos
				mv.global_position = pos
				var d := InputEventMouseButton.new()
				d.position = pos
				d.global_position = pos
				d.button_index = btn
				d.button_mask = 1 << (btn - 1)
				d.pressed = true
				var u := InputEventMouseButton.new()
				u.position = pos
				u.global_position = pos
				u.button_index = btn
				u.pressed = false
				staged.append({"at": base, "ev": mv})
				staged.append({"at": base, "ev": d})
				staged.append({"at": base + hold, "ev": u})
			"text":
				var s := str(spec.get("text", ""))
				for i in s.length():
					var ch := s.substr(i, 1)
					var k := InputEventKey.new()
					k.unicode = ch.unicode_at(0)
					k.keycode = OS.find_keycode_from_string(ch) & KEY_CODE_MASK
					k.pressed = true
					var k2 := InputEventKey.new()
					k2.unicode = ch.unicode_at(0)
					k2.keycode = k.keycode
					k2.pressed = false
					staged.append({"at": base + i * 2, "ev": k})
					staged.append({"at": base + i * 2 + 1, "ev": k2})
			_:
				return _err(id, "INPUT_UNKNOWN", "不明な入力の種類: %s" % spec.get("kind", ""))
	_queue.append_array(staged)
	_send({"id": id, "ok": true, "result": {"queued": staged.size(), "frozen": get_tree().paused, "warnings": warnings}})


# ---------------------------------------------------------------- スクリーンショット（GUI のみ）

func _shot(id, args: Dictionary) -> void:
	if DisplayServer.get_name() == "headless":
		return _err(id, "WRONG_MODE", "headless では撮れません", "godra start --gui --restart")
	await RenderingServer.frame_post_draw
	var img := get_viewport().get_texture().get_image()
	var node_path := str(args.get("node", ""))
	if node_path != "":
		var n := get_tree().root.get_node_or_null(node_path)
		if n == null:
			return _err(id, "NODE_NOT_FOUND", "ノードが見つかりません: %s" % node_path)
		if not (n is Control):
			return _err(id, "NODE_NOT_SUPPORTED", "--node は Control のノードだけ対応しています: %s" % n.get_class())
		var r := Rect2i(n.get_global_rect()).intersection(Rect2i(Vector2i.ZERO, img.get_size()))
		if r.size.x < 1 or r.size.y < 1:
			return _err(id, "NODE_OFFSCREEN", "ノードが画面の外にあります: %s" % node_path)
		img = img.get_region(r)
	var max_w := int(args.get("maxWidth", 0))
	if max_w > 0 and img.get_width() > max_w:
		img.resize(max_w, maxi(1, int(round(float(img.get_height()) * max_w / img.get_width()))), Image.INTERPOLATE_LANCZOS)
	var out := str(args.get("path", ""))
	var err := img.save_png(out)
	if err != OK:
		return _err(id, "SAVE_FAILED", "PNG を保存できません: %s（%d）" % [out, err])
	_send({"id": id, "ok": true, "result": {"path": out, "width": img.get_width(), "height": img.get_height()}})
