extends Node
# godra のゲーム側ブリッジ。override.cfg の [autoload] から読み込まれる。
# class_name は付けない（symlink を消した後も、グローバルクラスのキャッシュを汚さないため）。

const PROTO := 1
const EXEC_HEADER_LINES := 4
const BUILTIN_PROPS := ["position", "global_position", "rotation", "scale", "visible", "text", "modulate", "z_index", "size", "disabled", "value"]

var _ws := WebSocketPeer.new()
var _said_hello := false
var _said_ready := false
var _hb_thread: Thread
var _hb_stop := false
var _cap := _Cap.new()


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
	OS.add_logger(_cap)
	_ws.connect_to_url(url)
	var hb_port := OS.get_environment("GODRA_HB_PORT")
	if hb_port != "":
		_hb_thread = Thread.new()
		_hb_thread.start(_hb_loop.bind(int(hb_port), OS.get_environment("GODRA_TOKEN")))


func _exit_tree() -> void:
	_hb_stop = true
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
	_ws.send_text(JSON.stringify(msg))


func _process(_delta: float) -> void:
	_ws.poll()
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
		"quit":
			_send({"id": id, "ok": true, "result": {}})
			get_tree().quit()
		_:
			_send({"id": id, "ok": false, "error": {"code": "UNKNOWN_CMD", "message": "未対応のコマンド: %s" % req.get("cmd", "")}})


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
	var src := "extends RefCounted\nvar tree: SceneTree\nvar root: Node\nfunc run():\n"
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


func _exec(code: String) -> Dictionary:
	var c := _compile(code, true)
	if not c["ok"]:
		var c2 := _compile(code, false)
		if not c2["ok"]:
			var errs: Array = c2["errors"] if not (c2["errors"] as Array).is_empty() else c["errors"]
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
