extends RefCounted
# godra の拡張「profile」（読み取り専用の観測）: プロファイルの区間の統計、リークの調査、入力の記録の取り出し。
# 関数ごとの時間はここでは取れない（エンジンのプロファイラを、デバッガ経由で使う。src/core/ops2-profile.js）。

const COMMANDS := ["profile_begin", "profile_end", "leak_snapshot", "leak_watch", "input_log"]

const MAX_SAMPLES := 200000
const MAX_ORPHANS := 200

var _prof: Dictionary = {}     # 計測中の区間
var _watches: Array = []       # leak_watch の実行中のもの
var _last_usec := 0
var _prev_completed := false


func on_frame(b, completed: bool) -> void:
	var now := Time.get_ticks_usec()
	if not _prof.is_empty() and completed:
		var s: Dictionary = _prof["series"]
		if _prev_completed:  # 直前もゲームが進んだフレームだけ（凍結の待ち時間を混ぜない）
			_push(s, "frame_interval_ms", (now - _last_usec) / 1000.0)
		_push(s, "nodes", Performance.get_monitor(Performance.OBJECT_NODE_COUNT))
		_push(s, "objects", Performance.get_monitor(Performance.OBJECT_COUNT))
		_push(s, "memory_static_bytes", Performance.get_monitor(Performance.MEMORY_STATIC))
		# 次の 2 つは、エンジンが約 1 秒ごとに更新する値
		_push(s, "process_ms", Performance.get_monitor(Performance.TIME_PROCESS) * 1000.0)
		_push(s, "physics_ms", Performance.get_monitor(Performance.TIME_PHYSICS_PROCESS) * 1000.0)
		if DisplayServer.get_name() != "headless":
			_push(s, "draw_calls", Performance.get_monitor(Performance.RENDER_TOTAL_DRAW_CALLS_IN_FRAME))
			_push(s, "primitives", Performance.get_monitor(Performance.RENDER_TOTAL_PRIMITIVES_IN_FRAME))
		_prof["frames"] += 1
	_prev_completed = completed
	_last_usec = now

	var rest: Array = []
	for w in _watches:
		var t := Time.get_ticks_msec()
		if t >= w["next"]:
			w["samples"].append(_sample(b, false))
			w["next"] = t + w["interval"]
		if t >= w["until"]:
			var last := _sample(b, true)
			w["samples"].append(last)
			b._send({"id": w["id"], "ok": true, "result": {"samples": w["samples"], "orphans": last.get("orphanList", []), "frozen": b.get_tree().paused, "watchMs": t - w["start"]}})
		else:
			rest.append(w)
	_watches = rest


func _push(s: Dictionary, key: String, v: float) -> void:
	if not s.has(key):
		s[key] = PackedFloat64Array()
	if s[key].size() < MAX_SAMPLES:
		s[key].append(v)


func handle(b, id, cmd: String, args: Dictionary) -> void:
	match cmd:
		"profile_begin":
			_prof = {"series": {}, "frames": 0, "start": Time.get_ticks_msec(), "frame0": Engine.get_process_frames()}
			b._send({"id": id, "ok": true, "result": {"frozen": b.get_tree().paused}})
		"profile_end":
			_end(b, id)
		"leak_snapshot":
			b._send({"id": id, "ok": true, "result": _sample(b, true)})
		"leak_watch":
			var ms := int(args.get("durationMs", 10000))
			var iv := maxi(50, int(args.get("intervalMs", 500)))
			var t := Time.get_ticks_msec()
			_watches.append({"id": id, "start": t, "until": t + ms, "interval": iv, "next": t + iv, "samples": [_sample(b, false)]})
		"input_log":
			_input_log(b, id, bool(args.get("redact", true)))


func _end(b, id) -> void:
	if _prof.is_empty():
		b._err(id, "NOT_PROFILING", "計測していません", "godra profile start")
		return
	var stats := {}
	for key in _prof["series"]:
		var a: PackedFloat64Array = _prof["series"][key]
		var sorted := a.duplicate()
		sorted.sort()
		var sum := 0.0
		for v in a:
			sum += v
		var n := a.size()
		stats[key] = {"min": snappedf(sorted[0], 0.001), "avg": snappedf(sum / n, 0.001), "p95": snappedf(sorted[mini(n - 1, int(n * 0.95))], 0.001),
			"max": snappedf(sorted[n - 1], 0.001), "first": snappedf(a[0], 0.001), "last": snappedf(a[n - 1], 0.001), "samples": n}
	var r := {"frames": _prof["frames"], "engineFrames": Engine.get_process_frames() - _prof["frame0"], "durationMs": Time.get_ticks_msec() - _prof["start"],
		"headless": DisplayServer.get_name() == "headless", "stats": stats}
	_prof = {}
	b._send({"id": id, "ok": true, "result": r})


# ---------------------------------------------------------------- leaks

func _count(classes: Dictionary, n: Object) -> void:
	var key := n.get_class()
	var sc = n.get_script()
	if sc != null and str(sc.resource_path) != "":
		key += " (%s)" % sc.resource_path
	classes[key] = int(classes.get(key, 0)) + 1


func _walk(n: Node, skip: Node, classes: Dictionary) -> void:
	if n == skip:
		return
	_count(classes, n)
	for c in n.get_children(true):
		_walk(c, skip, classes)


func _sample(b, with_list: bool) -> Dictionary:
	var classes := {}
	_walk(b.get_tree().root, b, classes)
	var orphan_classes := {}
	var list: Array = []
	var total := 0
	var supported := OS.is_debug_build() and ClassDB.class_has_method("Node", "get_orphan_node_ids")
	if supported:
		for oid in ClassDB.class_call_static("Node", "get_orphan_node_ids"):
			var n = instance_from_id(oid)
			if not (n is Node):
				continue
			total += 1
			_count(orphan_classes, n)
			if with_list and list.size() < MAX_ORPHANS:
				var sc = n.get_script()
				list.append({"id": oid, "class": n.get_class(), "name": str(n.name), "script": null if sc == null else str(sc.resource_path),
					"parentOrphan": n.get_parent() != null, "children": n.get_child_count()})
	var r := {
		"t": Time.get_ticks_msec(), "frame": Engine.get_process_frames(),
		"objects": int(Performance.get_monitor(Performance.OBJECT_COUNT)),
		"nodes": int(Performance.get_monitor(Performance.OBJECT_NODE_COUNT)),
		"resources": int(Performance.get_monitor(Performance.OBJECT_RESOURCE_COUNT)),
		"memory_static_bytes": int(Performance.get_monitor(Performance.MEMORY_STATIC)),
		"orphans": total if supported else null,
		"treeClasses": classes, "orphanClasses": orphan_classes,
	}
	if with_list:
		r["orphanList"] = list
		r["frozen"] = b.get_tree().paused
	return r


# ---------------------------------------------------------------- 入力の記録（bundle 用）

# time.gd が記録している操作の列を、読める形にする。redact のときは、打った文字と式を伏せる
func _input_log(b, id, redact: bool) -> void:
	var j = b._ext_cmds.get("journal_dump")
	if j == null:
		b._err(id, "NOT_AVAILABLE", "操作の記録がありません")
		return
	var out: Array = []
	for e in j._tape:
		match str(e.get("k", "")):
			"e":
				out.append({"i": e["i"], "event": _event(e["ev"], redact), "viewport": e.get("vp", "")})
			"c":
				var a: Dictionary = (e.get("args", {}) as Dictionary).duplicate(true)
				if redact:
					a = {"redacted": true}
				out.append({"i": e["i"], "command": e["cmd"], "args": a})
			"p":
				out.append({"i": e["i"], "paused": e["v"]})
	b._send({"id": id, "ok": true, "result": {"fixedFps": b._fps, "recorded": b._fps > 0, "redacted": redact, "entries": out}})


func _event(ev: InputEvent, redact: bool) -> Dictionary:
	var d := {"type": ev.get_class()}
	if ev is InputEventKey:
		var code: int = ev.keycode if ev.keycode != 0 else ev.physical_keycode
		# 印字できる文字は、打った内容そのものになりうる。空白・矢印などの操作キーは残す
		var typed: bool = (code > 32 and code < 127) or (ev.unicode > 32) or code == 0
		d["pressed"] = ev.pressed
		d["key"] = "<char>" if redact and typed else OS.get_keycode_string(code)
		if not redact and ev.unicode > 0:
			d["unicode"] = String.chr(ev.unicode)
	elif ev is InputEventAction:
		d["action"] = str(ev.action)
		d["pressed"] = ev.pressed
	elif ev is InputEventMouseButton:
		d.merge({"button": ev.button_index, "pressed": ev.pressed, "x": ev.position.x, "y": ev.position.y})
	elif ev is InputEventMouseMotion or ev is InputEventScreenDrag:
		d.merge({"x": ev.position.x, "y": ev.position.y})
	elif ev is InputEventScreenTouch:
		d.merge({"index": ev.index, "pressed": ev.pressed, "x": ev.position.x, "y": ev.position.y})
	elif ev is InputEventJoypadButton:
		d.merge({"button": ev.button_index, "pressed": ev.pressed})
	elif ev is InputEventJoypadMotion:
		d.merge({"axis": ev.axis, "value": ev.axis_value})
	return d
