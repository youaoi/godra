extends RefCounted
# ops の monkey: 見えている操作できる Control に、乱数（seed）で決めた操作（クリック・文字・キー）を送り続ける。状態を持たない（static だけ。job は o._jobs）。
# 呼び出し: ext/ops.gd。o は、その ops 拡張（o._b = ブリッジ、o._watch = このファイルの Watch のインスタンス）。

const MONKEY_CHARS := "abcXYZ019 -_あいう漢"
const MONKEY_KEY_RATE := 0.3   # --keys があるとき、そのステップがキーになる確率


# monkey 中にゲームが出したエラー（push_error・スクリプトのエラー。警告は除く）を集めるロガー。
class Watch extends Logger:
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



# ---------------------------------------------------------------- monkey

static func monkey(o, id, args: Dictionary) -> void:
	for j in o._jobs:
		if j["type"] == "monkey":
			return o._b._err(id, "MONKEY_BUSY", "monkey が実行中です")
	var keys: Array = []
	for k in args.get("keys", []):
		if OS.find_keycode_from_string(str(k)) == KEY_NONE:
			return o._b._err(id, "KEY_UNKNOWN", "不明なキー: %s" % str(k), "例: Space, Enter, A, Left")
		keys.append(str(k))
	var k_frames: int = o._b._to_frames(args.get("msPerStep"), 6)
	if k_frames < 0:
		return o._b._err(id, "NO_FIXED_FPS", "ms 指定には --fixed-fps（既定）が必要です", "--ms-per-step 6f のように、フレームで指定してください")
	k_frames = maxi(1, k_frames)
	var steps := int(args.get("steps", -1))
	var duration_ms := int(args.get("durationMs", 0))
	var limit_frames := 0
	var limit_ms := 0
	if duration_ms > 0:
		var df: int = o._b._to_frames({"ms": duration_ms}, -1)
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
	var frozen: bool = o._b.get_tree().paused
	if frozen and not o._b._step.is_empty():
		return o._b._err(id, "STEP_BUSY", "別の step が実行中です")
	o._watch.begin()
	if steps != 0:
		act(o, job)
	if frozen:
		var maxf := 1000000000
		if steps >= 0:
			maxf = steps * k_frames + k_frames + 10
		if limit_frames > 0:
			maxf = mini(maxf, limit_frames + k_frames + 10)
		if not o._start_driver(job, maxf):
			o._watch.stop()
			return o._b._err(id, "STEP_BUSY", "凍結中のゲームを進められませんでした")
		job["step_driven"] = true
	o._jobs.append(job)


# 1 フレーム進んだあとの monkey。K フレームごとに、次の操作を選ぶ
static func tick(o, job: Dictionary) -> bool:
	job["frames"] += 1
	var errs: Array = o._watch.take()
	if not errs.is_empty():
		(job["errors"] as Array).append_array(errs)
		if bool(job["stop_on_error"]):
			job["status"] = "error"
			return true
	if o._wall(job) >= int(job["timeout_ms"]):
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
	if int(job["limit_ms"]) > 0 and o._wall(job) >= int(job["limit_ms"]):
		job["status"] = "duration"
		return true
	act(o, job)
	return false


# 操作できる Control の種類。BaseButton（disabled でないもの）。--only-buttons でなければ、入力欄・スライダ・一覧・タブも
static func control_kind(c: Control, only_buttons: bool) -> String:
	if c is BaseButton:
		return "" if (c as BaseButton).disabled else "button"
	if only_buttons:
		return ""
	if c is LineEdit or c is TextEdit:
		return "text" if bool(c.get("editable")) else ""
	if c is Range or c is ItemList or c is Tree or c is TabBar:
		return "area"
	return ""


static func cand_walk(o, n: Node, only_buttons: bool, out: Array) -> void:
	if n is Control:
		var c := n as Control
		var root: Window = o._b.get_tree().root
		if c.is_visible_in_tree() and c.mouse_filter != Control.MOUSE_FILTER_IGNORE and c.get_viewport() == root and c.size.x >= 1.0 and c.size.y >= 1.0 and control_kind(c, only_buttons) != "":
			if root.get_visible_rect().has_point(c.get_global_transform_with_canvas() * (c.size / 2.0)):
				out.append(c)
	for ch in n.get_children():
		cand_walk(o, ch, only_buttons, out)


static func act(o, job: Dictionary) -> void:
	var rng: RandomNumberGenerator = job["rng"]
	var at := int(job["frames"])
	job["steps_done"] = int(job["steps_done"]) + 1
	var keys: Array = job["keys"]
	var cands: Array = []
	cand_walk(o, o._b.get_tree().root, bool(job["only_buttons"]), cands)
	var use_key := false
	if keys.size() > 0:
		use_key = cands.is_empty() or rng.randf() < MONKEY_KEY_RATE
	if use_key:
		var key := str(keys[rng.randi_range(0, keys.size() - 1)])
		if queue(o, job, [{"kind": "key", "key": key}], [{"kind": "key", "key": key, "at": "%df" % at}]):
			job["keys_n"] += 1
		return
	if cands.is_empty():
		job["idle"] += 1
		return
	var c: Control = cands[rng.randi_range(0, cands.size() - 1)]
	var kind: String = control_kind(c, bool(job["only_buttons"]))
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
	if queue(o, job, specs, rec):
		job["clicks"] += 1
		if typed != "":
			job["texts"] += 1


# 入力を積んで、実際に積めたときだけ、seq（再現用の操作の列）に記録する
static func queue(o, job: Dictionary, specs: Array, rec: Array) -> bool:
	for s in specs:
		if not s.has("at"):
			s["at"] = {"f": 0}
	var before: int = o._b._queue.size()
	o._b._queue_input(o.STEP_ID, {"events": specs})
	if o._b._queue.size() == before:
		job["skipped"] += 1
		return false
	(job["seq"] as Array).append_array(rec)
	return true
