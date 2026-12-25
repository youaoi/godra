extends RefCounted
# step（凍結中に N フレーム進める）の状態機械。start_step で始め、drive が毎フレーム進め、finish_step が応答を返す。
# 持ち主: bridge.gd が 1 つ作る（Stepper.new(self)）。b は、そのブリッジのノード。
#   - この lib は状態を持たない。実行中の step は b._step（Dictionary。拡張の ops / time も読み書きするので、持ち主は bridge.gd）
#   - 読む: b._clock / b._to_frames / b._make_evaluator / b._eval（式）
#   - 書く: b._step、b._set_paused / b._pace 経由の一時停止と速さ、入力の注入（b._inject_due）、応答（b._send / b._err）
# 拡張は b._start_step(id, args) を呼ぶ（bridge.gd の窓口がここへ渡す）。

const Serialize := preload("serialize.gd")

var b   # ブリッジのノード（bridge.gd）


func _init(owner) -> void:
	b = owner


func start_step(id, args: Dictionary) -> void:
	if not b._step.is_empty():
		return b._err(id, "STEP_BUSY", "別の step が実行中です")
	if not b.get_tree().paused:
		return b._err(id, "NOT_FROZEN", "凍結していません", "godra freeze してから step してください")
	var n: int = b._to_frames(args.get("n"), 1)
	if n == 0:
		return b._err(id, "BAD_ARGS", "step は 1 フレーム以上を指定してください")
	if n < 0:
		return b._err(id, "NO_FIXED_FPS", "ms 指定には --fixed-fps（既定）が必要です", "--realtime を付けずに start してください")
	var step := {"id": id, "n": n, "done": 0, "state": "arm", "reports": [], "met": null, "until": null}
	if args.has("until") and str(args["until"]) != "":
		var ev: Dictionary = b._make_evaluator(str(args["until"]))
		if ev.has("error"):
			return b._err(id, "COMPILE_ERROR", "--until: " + ev["error"])
		step["until"] = ev["obj"]
		var mx: int = b._to_frames(args.get("max"), 600)
		if mx < 1:
			return b._err(id, "NO_FIXED_FPS", "ms 指定には --fixed-fps（既定）が必要です")
		step["n"] = mx
		step["met"] = false
	for code in args.get("reports", []):
		var ev: Dictionary = b._make_evaluator(str(code))
		if ev.has("error"):
			return b._err(id, "COMPILE_ERROR", "--report: " + ev["error"])
		var first: Dictionary = b._eval(ev["obj"])
		if first.has("error"):
			return b._err(id, "RUNTIME_ERROR", "--report: " + first["error"])
		step["reports"].append({"expr": str(code), "obj": ev["obj"], "before": Serialize.ser(first["value"], 0)})
	step["t0"] = b._clock
	step["started_ms"] = Time.get_ticks_msec()
	step["deadline_ms"] = int(args.get("deadlineMs", 0))
	b._step = step
	b._pace()


func finish_step() -> void:
	var s: Dictionary = b._step
	b._set_paused(true)
	b._step = {}
	b._pace()
	var reports: Array = []
	for r in s["reports"]:
		var a: Dictionary = b._eval(r["obj"])
		reports.append({"expr": r["expr"], "before": r["before"], "after": Serialize.ser(a["value"], 0) if not a.has("error") else a["error"]})
	var result := {"frames": s["done"], "time": Time.get_ticks_msec() / 1000.0, "reports": reports}
	if s["until"] != null:
		result["met"] = s["met"]
	b._send({"id": s["id"], "ok": true, "result": result})


# step の状態機械。毎フレーム、ゲームのノードが process される直前に呼ばれる。
# step N は、_process を N 回、_physics_process を N 回進める（--fixed-fps と物理の tick が同じ 60 のとき）。
func drive(completed: bool) -> void:
	if b._step.is_empty():
		if not b.get_tree().paused:
			b._inject_due()
		return
	if b._step["state"] == "arm":
		b._step["state"] = "run"
		b._set_paused(false)
		b._pace()
		b._inject_due()
		return
	# 進まなくなった step を、居座らせない（実時間の期限、または、ゲームが自分で pause した）
	var why := ""
	if int(b._step.get("deadline_ms", 0)) > 0 and Time.get_ticks_msec() - int(b._step["started_ms"]) > int(b._step["deadline_ms"]):
		why = "STEP_TIMEOUT"
	elif b.get_tree().paused:
		why = "STEP_INTERRUPTED"
	if why != "":
		var sid = b._step["id"]
		b._set_paused(true)
		b._step = {}
		b._pace()
		var msg := "step が期限内に終わりませんでした" if why == "STEP_TIMEOUT" else "step の途中で、ゲーム自身が pause しました"
		return b._err(sid, why, msg, "ゲームのポーズ処理を確認してください。時間は凍結したままです")
	if not completed:
		return
	b._step["done"] += 1
	var finishing: bool = b._step["done"] >= b._step["n"]
	if b._step["until"] != null:
		var r: Dictionary = b._eval(b._step["until"])
		if r.has("error"):
			var id = b._step["id"]
			b._set_paused(true)
			b._step = {}
			b._pace()
			return b._err(id, "RUNTIME_ERROR", "--until: " + r["error"])
		if bool(r["value"]):
			b._step["met"] = true
			finishing = true
	if finishing:
		return finish_step()
	b._inject_due()
