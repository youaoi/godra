extends RefCounted
# ops の wait_for / wait_for_expr: 条件（node / signal / expr / idle）を待つ job を作り、いまの状態で判定する。状態を持たない（static だけ）。
# 呼び出し: ext/ops.gd。o は、その ops 拡張（o._b = ブリッジ、o._jobs = 待っている job の配列。job を足すだけで、減らすのは ops.gd）。
# 凍結中は、o._start_driver で bridge の step の仕組みを借りて 1 フレームずつ進める。

static func wait_for(o, id, cmd: String, args: Dictionary) -> void:
	var kind := str(args.get("kind", ""))
	# 式を評価するのは wait_for_expr だけ（supervisor が exec 扱いにする）。wait_for に式が紛れても評価しない
	if (cmd == "wait_for_expr") != (kind == "expr"):
		return o._b._err(id, "BAD_ARGS", "式（--expr）は wait_for_expr でだけ待てます")
	var job := {
		"id": id, "type": "wait", "kind": kind, "frames": 0, "status": "", "detail": "", "t0": Time.get_ticks_msec(),
		"timeout_ms": maxi(1, int(args.get("waitMs", 10000))), "max_frames": int(args.get("maxFrames", 0)), "step_driven": false,
	}
	var root: Node = o._b.get_tree().root
	match kind:
		"node":
			var mode := str(args.get("mode", "exists"))
			if not ["exists", "missing", "visible", "hidden"].has(mode):
				return o._b._err(id, "BAD_ARGS", "不明な条件: %s" % mode, "exists | missing | visible | hidden")
			job["path"] = str(args.get("path", ""))
			job["mode"] = mode
		"signal":
			var path := str(args.get("path", ""))
			var sig := str(args.get("signal", ""))
			var node: Node = o._node(id, path)
			if node == null:
				return
			if not node.has_signal(sig):
				return o._b._err(id, "SIGNAL_UNKNOWN", "%s にシグナル %s がありません（%s）" % [path, sig, node.get_class()], "シグナル名を確かめてください")
			var argc := 0
			for s in node.get_signal_list():
				if str(s["name"]) == sig:
					argc = (s["args"] as Array).size()
					break
			# シグナルの引数は捨てる（待つだけ）
			var c := Callable(o, "_on_signal").bind(job).unbind(argc)
			node.connect(sig, c)
			job["node"] = node
			job["sig"] = sig
			job["callable"] = c
			job["fired"] = false
			job["path"] = path
		"expr":
			var ev: Dictionary = o._b._make_evaluator(str(args.get("expr", "")))
			if ev.has("error"):
				return o._b._err(id, "COMPILE_ERROR", "--expr: " + str(ev["error"]))
			job["obj"] = ev["obj"]
		"idle":
			job["n"] = maxi(1, int(args.get("n", 1)))
			job["idle_sig"] = null
			job["idle_count"] = 0
		_:
			return o._b._err(id, "BAD_ARGS", "待つ条件がありません（node / signal / expr / idle）")
	var frozen: bool = o._b.get_tree().paused
	if frozen and not o._b._step.is_empty():
		o._cleanup(job)
		return o._b._err(id, "STEP_BUSY", "別の step が実行中です")
	if check(o, job):
		if job["status"] == "":
			job["status"] = "met"
		return o._finish(job)
	if job["status"] == "error":
		return o._finish(job)
	if frozen:
		# 凍結中は、時間が進まない。上限は「フレーム数」で見る（--frames、なければ --timeout をゲームの時間に直す）
		if int(job["max_frames"]) <= 0:
			var fps: int = int(o._b._fps) if int(o._b._fps) > 0 else 60
			job["max_frames"] = maxi(1, int(ceil(float(job["timeout_ms"]) * fps / 1000.0)))
		job["step_driven"] = true
		if not o._start_driver(job, int(job["max_frames"])):
			o._cleanup(job)
			return o._b._err(id, "STEP_BUSY", "凍結中のゲームを進められませんでした", "godra step の実行中ではないか確かめてください")
	o._jobs.append(job)


static func check(o, job: Dictionary) -> bool:
	var root: Node = o._b.get_tree().root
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
			var r: Dictionary = o._b._eval(job["obj"])
			if r.has("error"):
				job["status"] = "error"
				job["detail"] = "--expr: " + str(r["error"])
				return true
			job["detail"] = "式の値: %s" % JSON.stringify(o._b._ser(r["value"], 0))
			return bool(r["value"])
		"idle":
			# state（watch しているノードの状態とノード数）が、n フレーム続けて変わらない
			var sig := JSON.stringify([o._b._watched(["godra_watch", "mcp_watch"], [], 40), o._b.get_tree().get_node_count()])
			if job["idle_sig"] != null and job["idle_sig"] == sig:
				job["idle_count"] += 1
			else:
				job["idle_count"] = 0
			job["idle_sig"] = sig
			job["detail"] = "state が変わらないフレーム: %d / %d" % [job["idle_count"], job["n"]]
			return int(job["idle_count"]) >= int(job["n"])
	return false
