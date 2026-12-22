extends RefCounted
# godra expect（式の表明）と expect_node（ノードの検査）。
# - expect: GDScript の式を評価する。--timeout / --frames があれば、満たされるまで待つ（exec と同じ扱いで、supervisor が --no-exec を拒否する）
# - expect_node: 式を評価しない、安全なノード検査（exists / missing / visible / hidden / prop / text / count）
# 待ち方: 凍結していなければ、毎フレーム（on_frame）で見て、実時間かフレーム数の期限で返す。
# 凍結中は、ブリッジの step の仕組みで 1 往復のまま進める（step の until に _Probe を渡す。ゲームが走るので、step の結果は捨てて、自分で返事をする）。

const COMMANDS := ["expect", "expect_node"]
const MAX_PENDING := 16

var _pending: Array = []


# 式、またはノード検査を 1 回評価して、結果を持つ。step の until としても使える（run() が真偽を返す）
class _Probe extends RefCounted:
	var b
	var ext
	var ev = null                 # 式の評価器（expect のとき）
	var args: Dictionary = {}     # ノード検査の指定（expect_node のとき）
	var ok := false
	var value = null
	var error := ""
	var message := ""
	var actual = null

	func run():
		if ev != null:
			var r: Dictionary = b._eval(ev)
			# step の until として呼ばれるときは、外側の _eval も同じ記録（_cap.errors）を見る。ここで見たエラーは、外側に持ち越さない
			b._cap.mutex.lock()
			b._cap.errors = []
			b._cap.mutex.unlock()
			if r.has("error"):
				error = str(r["error"])
				value = null
				ok = false
			else:
				error = ""
				value = r["value"]
				ok = bool(value)
		else:
			var c: Dictionary = ext.check_node(b, args)
			ok = bool(c["ok"])
			message = str(c.get("message", ""))
			actual = c.get("actual")
		return ok

	func snapshot() -> Dictionary:
		var out := {"ok": ok}
		if ev != null:
			out["value"] = b._ser(value, 0)
			if error != "":
				out["error"] = error
		else:
			out["message"] = "" if ok else message
			out["actual"] = actual
		return out


func handle(b, id, cmd: String, args: Dictionary) -> void:
	var probe := _Probe.new()
	probe.b = b
	probe.ext = self
	if cmd == "expect":
		var ev: Dictionary = b._make_evaluator(str(args.get("code", "")))
		if ev.has("error"):
			return b._err(id, "COMPILE_ERROR", str(ev["error"]))
		probe.ev = ev["obj"]
	else:
		probe.args = args
	probe.run()
	var wait := bool(args.get("wait", false))
	if probe.ok or not wait:
		if cmd == "expect" and not probe.ok and probe.error != "":
			return b._err(id, "RUNTIME_ERROR", probe.error)
		var snap := probe.snapshot()
		snap["frames"] = 0
		snap["timedOut"] = false
		return b._send({"id": id, "ok": true, "result": snap})
	if _pending.size() >= MAX_PENDING:
		return b._err(id, "BUSY", "待機中の expect が多すぎます")
	var item := {
		"id": id, "probe": probe, "step_id": "",
		"start_ms": Time.get_ticks_msec(), "start_clock": b._clock, "start_frames": Engine.get_process_frames(),
		"deadline_ms": int(args.get("deadlineMs", 0)), "max_frames": int(args.get("frames", 0)),
	}
	if b.get_tree().paused:
		# 凍結中: 1 フレームずつ進めながら見る（step の機構を使う。id は偽物にして、step の返事は supervisor に捨てさせる）
		if not b._step.is_empty():
			return b._err(id, "STEP_BUSY", "step の実行中です")
		var n: int = int(item["max_frames"])
		if n < 1:
			n = b._to_frames({"ms": int(args.get("waitMs", 0))}, 600)
		if n < 1:
			n = maxi(1, int(ceil(float(args.get("waitMs", 0)) * 60.0 / 1000.0))) # 実時間モードでは ms を 60fps とみなす
		var sid := "expect:%s" % str(id)
		b._step = {
			"id": sid, "n": n, "done": 0, "state": "arm", "reports": [], "met": false, "until": probe,
			"t0": b._clock, "started_ms": Time.get_ticks_msec(), "deadline_ms": maxi(500, int(item["deadline_ms"])),
		}
		b._pace()
		item["step_id"] = sid
	_pending.append(item)


func on_frame(b, _completed: bool) -> void:
	if _pending.is_empty():
		return
	var keep: Array = []
	for item in _pending:
		var probe: _Probe = item["probe"]
		var done := false
		var timed_out := false
		if str(item["step_id"]) != "":
			# 自分の step が終わった（満たされた・フレーム数に達した・期限・ゲームが pause した）
			if b._step.is_empty() or str(b._step.get("id", "")) != str(item["step_id"]):
				done = true
				timed_out = not probe.ok
		else:
			probe.run()
			if probe.ok:
				done = true
			else:
				var elapsed := Time.get_ticks_msec() - int(item["start_ms"])
				if int(item["deadline_ms"]) > 0 and elapsed >= int(item["deadline_ms"]):
					done = true
					timed_out = true
				elif int(item["max_frames"]) > 0 and Engine.get_process_frames() - int(item["start_frames"]) >= int(item["max_frames"]):
					done = true
					timed_out = true
		if done:
			var snap := probe.snapshot()
			snap["frames"] = b._clock - int(item["start_clock"]) if str(item["step_id"]) != "" else Engine.get_process_frames() - int(item["start_frames"])
			snap["ms"] = Time.get_ticks_msec() - int(item["start_ms"])
			snap["timedOut"] = timed_out
			snap["frozen"] = str(item["step_id"]) != ""
			b._send({"id": item["id"], "ok": true, "result": snap})
		else:
			keep.append(item)
	_pending = keep


# ---------------------------------------------------------------- ノードの検査（式を評価しない）

func check_node(b, a: Dictionary) -> Dictionary:
	var path := str(a.get("path", "/root"))
	var kind := str(a.get("check", "exists"))
	var tree: SceneTree = b.get_tree()
	var n: Node = tree.root.get_node_or_null(path)
	if kind == "exists":
		return {"ok": n != null, "message": "ノードが見つかりません: %s" % path, "actual": {"exists": n != null}}
	if kind == "missing":
		return {"ok": n == null, "message": "ノードがまだ存在します: %s（%s）" % [path, n.get_class() if n != null else ""], "actual": {"exists": n != null}}
	if n == null:
		return {"ok": false, "message": "ノードが見つかりません: %s" % path, "actual": {"exists": false}}
	match kind:
		"visible", "hidden":
			if not n.has_method("is_visible_in_tree"):
				return {"ok": false, "message": "%s（%s）には表示 / 非表示の概念がありません" % [path, n.get_class()], "actual": {"exists": true}}
			var shown: bool = n.is_visible_in_tree()
			var own = n.get("visible") if _has_prop(n, "visible") else null
			var detail := "自分の visible=%s、親を含めた表示=%s" % [str(own), str(shown)]
			if kind == "visible":
				return {"ok": shown, "message": "%s は表示されていません（%s）" % [path, detail], "actual": {"visible": shown, "own": own}}
			return {"ok": not shown, "message": "%s は表示されています（%s）" % [path, detail], "actual": {"visible": shown, "own": own}}
		"prop":
			var prop := str(a.get("prop", ""))
			var base := prop.split(":")[0]
			if not _has_prop(n, base):
				return {"ok": false, "message": "%s（%s）にプロパティ %s がありません" % [path, n.get_class(), base], "actual": {"exists": true}}
			var ser = b._ser(n.get_indexed(NodePath(prop)), 0)
			var want := str(a.get("eq", ""))
			var ok := _equals(ser, want, float(a.get("approx", 0.00001)))
			return {"ok": ok, "message": "%s の %s は %s でした（期待: %s）" % [path, prop, JSON.stringify(ser), want], "actual": ser}
		"text":
			if not _has_prop(n, "text"):
				return {"ok": false, "message": "%s（%s）に text がありません" % [path, n.get_class()], "actual": {"exists": true}}
			var txt := str(n.get("text"))
			var want_t := str(a.get("text", ""))
			return {"ok": txt == want_t, "message": "%s の text は %s でした（期待: %s）" % [path, JSON.stringify(txt), JSON.stringify(want_t)], "actual": txt}
		"count":
			var group := str(a.get("group", ""))
			var want_n := int(a.get("count", 0))
			var c := 0
			for m in tree.get_nodes_in_group(group):
				if n == tree.root or n == m or n.is_ancestor_of(m):
					c += 1
			return {"ok": c == want_n, "message": "グループ %s のノードは %d 個でした（期待: %d 個。範囲: %s）" % [group, c, want_n, path], "actual": c}
	return {"ok": false, "message": "未対応の検査です: %s" % kind, "actual": null}


func _has_prop(n: Object, name: String) -> bool:
	for p in n.get_property_list():
		if p["name"] == name:
			return true
	return false


# 実際の値（b._ser した形）と、CLI の文字列を比べる。数値は approx の範囲、配列（Vector2 など）は要素ごと。
# 文字列は、そのまま一致するか、JSON として読んで一致するか（"5"・"true"・"[1,2]"）、"1,2" の形を見る。
func _equals(actual, want: String, approx: float) -> bool:
	var s := want.strip_edges()
	if s == "null":
		return actual == null
	if typeof(actual) == TYPE_STRING and str(actual) == want:
		return true
	if s != "" and (s[0] in "[{\"-0123456789" or s == "true" or s == "false"):
		var parsed = JSON.parse_string(s)
		if parsed != null and _deep_eq(actual, parsed, approx):
			return true
	if actual is Array and s != "" and not s.begins_with("["):
		var arr: Array = []
		for part in s.split(","):
			var p := part.strip_edges()
			if not p.is_valid_float():
				return false
			arr.append(float(p))
		return _deep_eq(actual, arr, approx)
	if typeof(actual) == TYPE_STRING and s.begins_with("#"):
		var a_hex := str(actual).to_lower()
		var w_hex := s.substr(1).to_lower()
		if w_hex.length() == 6 and a_hex.length() == 8 and a_hex.ends_with("ff"):
			return a_hex.left(6) == w_hex
		return a_hex == w_hex
	return false


func _deep_eq(a, b, approx: float) -> bool:
	var ta := typeof(a)
	var tb := typeof(b)
	var a_num := ta == TYPE_INT or ta == TYPE_FLOAT
	var b_num := tb == TYPE_INT or tb == TYPE_FLOAT
	if a_num and b_num:
		return absf(float(a) - float(b)) <= approx
	if ta == TYPE_ARRAY and tb == TYPE_ARRAY:
		if a.size() != b.size():
			return false
		for i in a.size():
			if not _deep_eq(a[i], b[i], approx):
				return false
		return true
	if ta == TYPE_DICTIONARY and tb == TYPE_DICTIONARY:
		if a.size() != b.size():
			return false
		for k in a:
			if not b.has(k) or not _deep_eq(a[k], b[k], approx):
				return false
		return true
	if ta != tb:
		return false
	return a == b
