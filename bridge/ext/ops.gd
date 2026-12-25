extends RefCounted
# godra 拡張「ops」: wait_for / emit / call / type_into / press / monkey。
# 説明は docs/features/ops.md。bridge.gd の関数（_eval / _make_evaluator / _start_step / _queue_input / _ser など）は、読んで使うだけで、書き換えない。
#
# 構成: このファイルは、拡張の入口（COMMANDS / setup / handle / on_frame）と、実行中の job（wait_for / monkey）の管理。
#   コマンドごとの中身は bridge/lib/ops/ にある（どれも static。第 1 引数 o は、この拡張のインスタンス）:
#     wait.gd（wait_for・wait_for_expr）  call.gd（emit・call）  type_into.gd  press.gd  monkey.gd  args.gd（引数の変換）
#   依存の向き: ops.gd → lib/ops/*.gd（lib は ops.gd を preload しない。o を引数で受け取り、下の「lib が使う窓口」だけを呼ぶ）。
# 状態の持ち主: すべてこのファイル（_b / _jobs / _watch）。lib/ops は状態を持たない。

const Args := preload("../lib/ops/args.gd")
const Wait := preload("../lib/ops/wait.gd")
const CallOps := preload("../lib/ops/call.gd")
const TypeInto := preload("../lib/ops/type_into.gd")
const Press := preload("../lib/ops/press.gd")
const Monkey := preload("../lib/ops/monkey.gd")

const COMMANDS := ["wait_for", "wait_for_expr", "emit", "call", "type_into", "press", "monkey"]

# 自分で動かす step / input の応答 id。supervisor は、待っていない id の応答を無視するので、結果は自分で（本物の id で）返す。
const STEP_ID := "godra-ops"

var _b                      # ブリッジ（bridge.gd のノード）
var _jobs: Array = []       # 実行中の wait_for / monkey
var _watch := Monkey.Watch.new()  # monkey 中のゲームのエラーを集める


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
			Wait.wait_for(self, id, cmd, args)
		"emit":
			CallOps.emit(self, id, args)
		"call":
			CallOps.call_method(self, id, args)
		"type_into":
			TypeInto.type_into(self, id, args)
		"press":
			Press.press(self, id, args)
		"monkey":
			Monkey.monkey(self, id, args)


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
		return Monkey.tick(self, job)
	job["frames"] += 1
	if Wait.check(self, job):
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


# ---------------------------------------------------------------- lib/ops が使う窓口

func _on_signal(job: Dictionary) -> void:
	job["fired"] = true
