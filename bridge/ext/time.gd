extends RefCounted
# godra の拡張: 時間と決定性（乱数の種・偽装した時計・速度・操作の記録と再生）。設計は docs/features/determinism.md。
# static の部分は、ゲームのスクリプトからも preload で呼ばれる（boot() が、メモリ上の GDScript の呼び出しを差し替える）。

const COMMANDS := ["rng_info", "rng_set", "clock_info", "clock_set", "speed", "journal_dump", "boot_wait"]
const SHIM := "preload(\"res://.godra_bridge/ext/time.gd\")"
# 再生のために記録するコマンド（入力と凍結は、送り出す所・止める所で別に記録する。読み取りだけのものは記録しない）
const OPS := ["exec", "emit", "call", "type_into", "rng_set", "clock_set", "speed", "net_set", "net_disconnect"]
const EXEC_OPS := ["exec", "emit", "call"]
const MAX_TAPE := 200000
const REPLAY_ID := "godra-replay"      # bridge._send は、この id の応答を捨てる
const MAX_PHYSICS_TICKS := 1000

# ---------------------------------------------------------------- 起動の準備と、差し替え先の関数（static）

static var s_seed := 0
static var s_seed_src := ""            # flag（--rng-seed）| auto（godra が選んだ）| set（rng set）| game（ゲームが自分で決めている）
static var s_boot_seed := ""
static var s_boot_src := ""
static var s_counter := 0
static var s_patch_rng := false
static var s_patch_clock := false
static var s_wall := 0.0               # 偽装した時計（UNIX 秒）
static var s_bias := 0                 # その日付のローカル時刻のずれ（分）
static var s_boot_clock := ""
static var s_held: Array = []          # 差し替えたスクリプト（キャッシュから落ちて、元のものに戻らないように持つ）
static var s_patched: Array = []
static var s_failed: Array = []
static var s_booted := false


static func boot() -> void:
	if s_booted:
		return
	s_booted = true
	s_boot_clock = OS.get_environment("GODRA_CLOCK_AT")
	if s_boot_clock != "":
		var c = JSON.parse_string(s_boot_clock)
		if typeof(c) == TYPE_DICTIONARY:
			s_patch_clock = true
			s_wall = float(c.get("unix", 0.0))
			s_bias = int(c.get("bias", 0))
	var env := OS.get_environment("GODRA_RNG_SEED")
	if env != "":
		s_seed = int(env)
		s_seed_src = OS.get_environment("GODRA_RNG_SRC")
		if s_seed_src == "":
			s_seed_src = "flag"
		s_patch_rng = s_seed_src == "flag"
	elif _autoload_seeds():
		s_seed_src = "game"
	else:
		var r := RandomNumberGenerator.new()
		r.randomize()
		s_seed = r.randi()
		s_seed_src = "auto"
	s_boot_src = s_seed_src
	s_boot_seed = "" if s_seed_src == "game" else str(s_seed)
	if s_patch_rng or s_patch_clock:
		_patch_project()
	if s_seed_src != "game":
		seed(s_seed)


# autoload のスクリプトが seed( を呼ぶなら、ゲームが自分で種を決めている（godra が上書きしない）
static func _autoload_seeds() -> bool:
	var re := RegEx.create_from_string("(?<![\\w.$%])seed\\s*\\(")
	for p in ProjectSettings.get_property_list():
		var n := str(p["name"])
		if not n.begins_with("autoload/") or n == "autoload/GodraBridge":
			continue
		var path := str(ProjectSettings.get_setting(n)).trim_prefix("*")
		if not path.ends_with(".gd") and not path.begins_with("uid://"):
			continue
		var sc = load(path)
		if sc is GDScript and re.search((sc as GDScript).source_code) != null:
			return true
	return false


# 文字列とコメントを読み飛ばしながら、差し替える呼び出しだけを拾う
static func _patch_regex(with_obj: bool = true) -> RegEx:
	var parts := ["(?<skip>\"\"\"[\\s\\S]*?\"\"\"|'''[\\s\\S]*?'''|\"(?:\\\\.|[^\"\\\\\\n])*\"|'(?:\\\\.|[^'\\\\\\n])*'|#[^\\n]*)"]
	if s_patch_clock:
		parts.append("(?<![\\w.$%@])Time\\s*\\.\\s*(?<clock>get_(?:unix_time|datetime_dict|datetime_string|date_dict|date_string|time_dict|time_string|time_zone)_from_system)\\b")
	if s_patch_rng:
		parts.append("(?<![\\w.$%@])(?<rng>RandomNumberGenerator\\s*\\.\\s*new\\s*\\(\\s*\\))")
		parts.append("(?<![\\w.$%@])(?<glob>randomize\\s*\\(\\s*\\))")
		if with_obj:
			parts.append("(?<![\\w.$%@)\\]])(?!(?:super|self)\\b)(?<obj>[A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*)\\s*\\.\\s*randomize\\s*\\(\\s*\\)")
	return RegEx.create_from_string("|".join(parts))


static func _patch_source(src: String, re: RegEx) -> String:
	var own_randomize := src.contains("func randomize")
	var out := ""
	var at := 0
	for m in re.search_all(src):
		var to := ""
		if m.get_string("skip") != "":
			continue
		elif s_patch_clock and m.get_string("clock") != "":
			to = "%s.%s" % [SHIM, m.get_string("clock")]
		elif s_patch_rng and m.get_string("rng") != "":
			to = "%s.new_rng()" % SHIM
		elif s_patch_rng and m.get_string("glob") != "":
			if own_randomize:
				continue
			to = "%s.randomize_global()" % SHIM
		elif s_patch_rng and m.names.has("obj") and m.get_string("obj") != "":
			to = "%s.rerandomize(%s)" % [SHIM, m.get_string("obj")]
		else:
			continue
		out += src.substr(at, m.get_start() - at) + to
		at = m.get_end()
	return src if at == 0 else out + src.substr(at)


static func _patch_project() -> void:
	var re := _patch_regex()
	var re_safe := _patch_regex(false)
	var editor_only := RegEx.create_from_string("(?m)^\\s*extends\\s+Editor")
	for f in _gd_files("res://"):
		var text := FileAccess.get_file_as_string(f)
		if _patch_source(text, re) == text or editor_only.search(text) != null:
			continue
		var sc = load(f)
		if not (sc is GDScript):
			s_failed.append(f)
			continue
		var orig: String = (sc as GDScript).source_code
		# x.randomize() は、x が乱数生成器でない（自作クラスの同名のメソッド）とコンパイルできないことがある。そのときは、そこだけ残す
		var done := false
		for rx in [re, re_safe]:
			(sc as GDScript).source_code = _patch_source(orig, rx)
			if (sc as GDScript).reload(true) == OK:
				done = true
				break
		if done:
			s_patched.append(f)
		else:
			(sc as GDScript).source_code = orig
			(sc as GDScript).reload(true)
			s_failed.append(f)
		s_held.append(sc)


static func _gd_files(dir: String) -> Array:
	var out: Array = []
	var d := DirAccess.open(dir)
	if d == null or d.file_exists(".gdignore"):
		return out
	var files := Array(d.get_files())
	files.sort()
	for f in files:
		if str(f).ends_with(".gd"):
			out.append(dir.path_join(f))
	var dirs := Array(d.get_directories())
	dirs.sort()
	for s in dirs:
		if not str(s).begins_with("."):
			out.append_array(_gd_files(dir.path_join(s)))
	return out


static func _next_seed() -> int:
	s_counter += 1
	return hash("%d:%d" % [s_seed, s_counter])


static func new_rng() -> RandomNumberGenerator:
	var r := RandomNumberGenerator.new()
	r.seed = _next_seed()
	return r


static func randomize_global() -> void:
	seed(_next_seed())


static func rerandomize(o):
	if o is RandomNumberGenerator:
		(o as RandomNumberGenerator).seed = _next_seed()
		return null
	return o.randomize()


static func _wall_int(utc: bool) -> int:
	return int(floorf(s_wall)) + (0 if utc else s_bias * 60)


static func get_unix_time_from_system() -> float:
	return s_wall


static func get_datetime_dict_from_system(utc: bool = false) -> Dictionary:
	var d := Time.get_datetime_dict_from_unix_time(_wall_int(utc))
	d["dst"] = false
	return d


static func get_date_dict_from_system(utc: bool = false) -> Dictionary:
	return Time.get_date_dict_from_unix_time(_wall_int(utc))


static func get_time_dict_from_system(utc: bool = false) -> Dictionary:
	return Time.get_time_dict_from_unix_time(_wall_int(utc))


static func get_datetime_string_from_system(utc: bool = false, use_space: bool = false) -> String:
	return Time.get_datetime_string_from_unix_time(_wall_int(utc), use_space)


static func get_date_string_from_system(utc: bool = false) -> String:
	return Time.get_date_string_from_unix_time(_wall_int(utc))


static func get_time_string_from_system(utc: bool = false) -> String:
	return Time.get_time_string_from_unix_time(_wall_int(utc))


static func get_time_zone_from_system() -> Dictionary:
	var z := Time.get_time_zone_from_system()
	z["bias"] = s_bias
	return z


# ---------------------------------------------------------------- ブリッジの拡張

var _b
var _tape: Array = []                  # {i: イテレーション, k: "e" 入力 | "c" コマンド | "p" 凍結/再開, …}
var _overflow := false
var _has_exec := false
var _frozen0 := false                  # 凍結して起動したか
var _job: Dictionary = {}              # 起動時に渡された仕事（再生 / 計測）
var _job_result: Dictionary = {}
var _wait_id = null
var _base_ticks := 60
var _base_steps := 8
var _base_scale := 1.0


func setup(b) -> void:
	_b = b
	_frozen0 = OS.get_environment("GODRA_FROZEN") == "1"
	_base_ticks = Engine.physics_ticks_per_second
	_base_steps = Engine.max_physics_steps_per_frame
	_base_scale = Engine.time_scale
	b._journal = self
	if s_patch_rng:
		_reseed_autoloads()
	var path := OS.get_environment("GODRA_BOOT_JOB")
	if path != "":
		var j = JSON.parse_string(FileAccess.get_file_as_string(path))
		if typeof(j) == TYPE_DICTIONARY:
			_job = j
			_job["pos"] = 0
			_job["t0"] = Time.get_ticks_msec()
			b._busy = true
			_wait_connected(b)
		else:
			_job_result = {"error": ["BAD_JOB", "再生の指示を読めません: %s" % path]}


# supervisor への接続を、最初のフレームの前に済ませる。接続前のフレームも凍結のまま全速で回るので、待たないと、
# 接続にかかった実時間の分だけ、凍結中も進むもの（SceneTreeTimer・process_frame の await）が余分に進み、回ごとに違う
func _wait_connected(b) -> void:
	var until := Time.get_ticks_msec() + 10000
	while b._ws.get_ready_state() == WebSocketPeer.STATE_CONNECTING and Time.get_ticks_msec() < until:
		b._ws.poll()
		OS.delay_msec(2)


# autoload は、差し替えより先に生成されている。持っている乱数生成器の種だけ、ここで決め直す
func _reseed_autoloads() -> void:
	for c in _b.get_tree().root.get_children():
		if c != _b and ProjectSettings.has_setting("autoload/" + str(c.name)):
			for g in _rngs_of(c):
				g["rng"].seed = _next_seed()


func _rngs_of(n: Node) -> Array:
	var out: Array = []
	if n.get_script() == null:
		return out
	for p in n.get_property_list():
		if (int(p["usage"]) & PROPERTY_USAGE_SCRIPT_VARIABLE) != 0 and (int(p["type"]) == TYPE_OBJECT or int(p["type"]) == TYPE_NIL):
			var v = n.get(p["name"])
			if typeof(v) == TYPE_OBJECT and is_instance_valid(v) and v is RandomNumberGenerator:
				out.append({"path": str(n.get_path()), "prop": str(p["name"]), "rng": v})
	return out


func _all_rngs(n: Node, out: Array) -> Array:
	if n != _b:
		out.append_array(_rngs_of(n))
		for c in n.get_children():
			_all_rngs(c, out)
	return out


func handle(b, id, cmd: String, args: Dictionary) -> void:
	match cmd:
		"rng_info":
			b._send({"id": id, "ok": true, "result": _rng_info()})
		"rng_set":
			s_seed = int(str(args.get("seed", "0")))
			s_seed_src = "set"
			s_counter = 0
			seed(s_seed)
			if bool(args.get("all", false)):
				for g in _all_rngs(b.get_tree().root, []):
					g["rng"].seed = _next_seed()
			b._send({"id": id, "ok": true, "result": _rng_info()})
		"clock_info":
			b._send({"id": id, "ok": true, "result": _clock_info()})
		"clock_set":
			if not s_patch_clock:
				return b._err(id, "CLOCK_NOT_ARMED", "このセッションは、時計の偽装を準備して起動していません", "godra start --restart --clock now（または --clock <ISO 日時>）で起動してください")
			s_wall = float(args.get("unix", s_wall))
			s_bias = int(args.get("bias", s_bias))
			b._send({"id": id, "ok": true, "result": _clock_info()})
		"speed":
			_speed(id, args)
		"journal_dump":
			_journal_dump(id, args)
		"boot_wait":
			if not _job_result.is_empty():
				_reply_job(id)
			elif _job.is_empty():
				b._err(id, "NO_JOB", "再生中の仕事がありません")
			else:
				_wait_id = id


func _rng_info() -> Dictionary:
	var gens: Array = []
	for g in _all_rngs(_b.get_tree().root, []):
		if gens.size() >= 50:
			break
		gens.append({"path": g["path"], "prop": g["prop"], "seed": str(g["rng"].seed), "state": str(g["rng"].state)})
	return {
		"seed": null if s_seed_src == "game" else str(s_seed), "source": s_seed_src, "patched": s_patch_rng,
		"files": s_patched if s_patch_rng else [], "failed": s_failed, "generators": gens,
	}


func _clock_info() -> Dictionary:
	var now := s_wall if s_patch_clock else Time.get_unix_time_from_system()
	return {"armed": s_patch_clock, "unix": now, "bias": s_bias if s_patch_clock else int(Time.get_time_zone_from_system()["bias"]),
		"real": Time.get_unix_time_from_system(), "files": s_patched if s_patch_clock else [], "failed": s_failed}


func _speed(id, args: Dictionary) -> void:
	if bool(args.get("reset", false)):
		Engine.time_scale = _base_scale
		Engine.physics_ticks_per_second = _base_ticks
		Engine.max_physics_steps_per_frame = _base_steps
	if args.has("scale"):
		var v := float(args["scale"])
		if not (v > 0.0 and v <= 100.0):
			return _b._err(id, "BAD_ARGS", "倍率は 0 より大きく 100 以下です")
		Engine.time_scale = v
	var ticks := int(args.get("ticks", 0))
	if bool(args.get("fine", false)):
		ticks = int(round(_base_ticks * Engine.time_scale))
	if ticks > 0 or bool(args.get("fine", false)):
		if ticks < 1 or ticks > MAX_PHYSICS_TICKS:
			return _b._err(id, "BAD_ARGS", "物理 tick は 1〜%d です（指定: %d）" % [MAX_PHYSICS_TICKS, ticks])
		Engine.physics_ticks_per_second = ticks
		# 1 フレームに回す物理の上限で、頭打ちにならないようにする
		var fps: int = _b._fps if _b._fps > 0 else 60
		Engine.max_physics_steps_per_frame = maxi(_base_steps, int(ceil(float(ticks) / fps)) + 1)
	_b._send({"id": id, "ok": true, "result": {
		"scale": Engine.time_scale, "physicsTicks": Engine.physics_ticks_per_second, "maxPhysicsSteps": Engine.max_physics_steps_per_frame,
		"defaults": {"scale": _base_scale, "physicsTicks": _base_ticks}, "fixedFps": _b._fps,
		"physicsStep": Engine.time_scale / float(Engine.physics_ticks_per_second),
	}})


# ---------------------------------------------------------------- 記録（bridge.gd から呼ばれる）

func _log(e: Dictionary) -> void:
	if _b._fps <= 0:
		return  # 実時間のセッションは再生できないので、記録しない
	if _tape.size() >= MAX_TAPE:
		_overflow = true
		return
	e["i"] = _b._it
	_tape.append(e)


func on_event(_br, q: Dictionary) -> void:
	var vp := ""
	if int(q.get("vp", 0)) != 0:
		var n = instance_from_id(int(q["vp"]))
		if n is Node and (n as Node).is_inside_tree():
			vp = str((n as Node).get_path())
	var e := {"k": "e", "ev": q["ev"], "vp": vp}
	if q.get("look", false):
		e["look"] = true   # 再生でも、相対移動を位置の差で上書きしない
	_log(e)


func on_command(_br, cmd: String, args: Dictionary) -> void:
	if OPS.has(cmd):
		_has_exec = _has_exec or EXEC_OPS.has(cmd)
		_log({"k": "c", "cmd": cmd, "args": args})


func on_pause(_br, v: bool) -> void:
	_log({"k": "p", "v": v})


# 毎イテレーション、届いたコマンドの処理のあと、step の状態機械の前に呼ばれる
func on_tick(b, completed: bool) -> void:
	if completed and s_patch_clock:
		s_wall += 1.0 / b._fps if b._fps > 0 else b.get_process_delta_time() / maxf(Engine.time_scale, 0.0001)
	if not _job.is_empty():
		if str(_job.get("type", "")) == "trace":
			_trace_tick(b, completed)
		else:
			_replay_tick(b)


func _pack(e: Dictionary) -> Dictionary:
	var o := e.duplicate()
	if o.has("ev"):
		o["ev"] = Marshalls.variant_to_base64(o["ev"], true)
	return o


func _vp_id(path: String) -> int:
	if path == "":
		return 0
	var n: Node = _b.get_tree().root.get_node_or_null(path)
	return n.get_instance_id() if n is Viewport else -1


func _tree(args: Dictionary) -> Dictionary:
	return _b._ext_cmds["tree_dump"]._tree_dump(_b, {"depth": int(args.get("depth", 32)), "max": int(args.get("max", 5000)), "path": "/root"})


func _write(path: String, data: Dictionary) -> bool:
	var f := FileAccess.open(path, FileAccess.WRITE)
	if f == null:
		return false
	f.store_string(JSON.stringify(data))
	f.close()
	return true


func _journal_dump(id, args: Dictionary) -> void:
	if _b._fps <= 0:
		return _b._err(id, "NO_FIXED_FPS", "--realtime のセッションは、再生できないので保存できません", "--realtime を付けずに start してください")
	if not _b._step.is_empty():
		return _b._err(id, "STEP_BUSY", "step の実行中です")
	if not _job.is_empty():
		return _b._err(id, "REPLAY_BUSY", "再生の途中です")
	if _overflow:
		return _b._err(id, "JOURNAL_OVERFLOW", "記録が上限（%d 件）を超えたので、この実行は保存・巻き戻しできません" % MAX_TAPE, "godra start --restart でやり直してください")
	var pending: Array = []
	for q in _b._queue:
		var vp := ""
		var n = instance_from_id(int(q.get("vp", 0))) if int(q.get("vp", 0)) != 0 else null
		if n is Node:
			vp = str((n as Node).get_path())
		pending.append(_pack({"at": q["at"], "ev": q["ev"], "vp": vp, "look": bool(q.get("look", false))}))
	var meta := {
		"v": 1, "it": _b._it, "clock": _b._clock, "fps": _b._fps, "frozen0": _frozen0, "paused": _b.get_tree().paused, "hasExec": _has_exec,
		"seed": s_boot_seed, "seedSource": s_boot_src, "clockAt": s_boot_clock, "net": OS.get_environment("GODRA_NET") == "1", "scene": _b.get_tree().current_scene.scene_file_path if _b.get_tree().current_scene != null else "",
		"entries": _tape.size(),
	}
	var full := meta.duplicate()
	full["tape"] = _tape.map(_pack)
	full["pending"] = pending
	if bool(args.get("tree", true)):
		full["tree"] = _tree(args)
	var path := str(args.get("path", ""))
	if not _write(path, full):
		return _b._err(id, "SAVE_FAILED", "書けません: %s" % path)
	_b._send({"id": id, "ok": true, "result": meta})


# ---------------------------------------------------------------- 再生
# 記録したときと同じイテレーションに、同じことを、同じ順にする。

func _replay_tick(b) -> void:
	var tape: Array = _job["tape"]
	var stop_clock := int(_job.get("stopClock", -1))   # 巻き戻し: このフレーム数に達したら、次に進む直前で止める
	while int(_job["pos"]) < tape.size():
		var e: Dictionary = tape[int(_job["pos"])]
		if int(e["i"]) > b._it:
			break
		var k := str(e["k"])
		if stop_clock >= 0 and b._clock >= stop_clock and (k == "e" or (k == "p" and not bool(e["v"]))):
			return _finish_replay(b)
		_job["pos"] = int(_job["pos"]) + 1
		match k:
			"p":
				b._set_paused(bool(e["v"]))
			"e":
				var vid := _vp_id(str(e["vp"]))
				if vid < 0:
					_job["skipped"] = int(_job.get("skipped", 0)) + 1
				else:
					b._dispatch({"at": b._clock, "ev": Marshalls.base64_to_variant(str(e["ev"]), true), "vp": vid, "look": bool(e.get("look", false))})
			"c":
				# type_into などが積む入力は、送り出した時点のものがテープにあるので、二重に送らない
				var n: int = b._queue.size()
				b._handle(JSON.stringify({"id": REPLAY_ID, "cmd": e["cmd"], "args": e["args"]}))
				b._queue.resize(n)
	if stop_clock >= 0 and b._clock >= stop_clock and not b.get_tree().paused:
		return _finish_replay(b)
	if b._it >= int(_job["it"]):
		_finish_replay(b)


func _finish_replay(b) -> void:
	b._set_paused(true)
	if int(_job.get("stopClock", -1)) < 0:
		for q in _job.get("pending", []):
			var vid := _vp_id(str(q["vp"]))
			if vid >= 0:
				b._queue.append({"at": int(q["at"]), "ev": Marshalls.base64_to_variant(str(q["ev"]), true), "vp": vid, "look": bool(q.get("look", false))})
	_finish_job(b, {"clock": b._clock, "it": b._it, "entries": int(_job["pos"]), "skipped": int(_job.get("skipped", 0)), "tree": _tree(_job)})


func _finish_job(b, data: Dictionary) -> void:
	data["wallMs"] = Time.get_ticks_msec() - int(_job["t0"])
	if not _write(str(_job["out"]), data):
		data = {"error": ["SAVE_FAILED", "結果を書けません: %s" % _job["out"]]}
	for k in ["tree", "checkpoints"]:
		data.erase(k)
	_job_result = data
	_job = {}
	b._busy = false
	b._pace()
	if _wait_id != null:
		_reply_job(_wait_id)
		_wait_id = null


func _reply_job(id) -> void:
	if _job_result.has("error"):
		var e: Array = _job_result["error"]
		return _b._err(id, str(e[0]), str(e[1]), str(e[2]) if e.size() > 2 else "")
	_b._send({"id": id, "ok": true, "result": _job_result})


# ---------------------------------------------------------------- 計測（determinism）
# 凍結して起動し、決まったイテレーションから、入力を流しながら N フレーム進める。途中で止めずに、every フレームごとの状態を残す。

func _trace_tick(b, completed: bool) -> void:
	if not _job.has("c0"):
		if b._it < 2 or b.get_tree().current_scene == null:
			return
		var staged: Array = []
		var warnings: Array = []
		for spec in _job.get("events", []):
			var e: Dictionary = b._stage(spec, staged, warnings)
			if e.has("err"):
				return _finish_job(b, {"error": e["err"]})
			var cap: Dictionary = b._check_capacity(staged) # 1 件ごとに数える（queue_input と同じ上限。巨大な配列を作り切らない）
			if cap.has("err"):
				return _finish_job(b, {"error": cap["err"]})
		b._queue.append_array(staged)
		_job["c0"] = b._clock
		_job["warnings"] = warnings
		_job["points"] = [{"f": 0, "tree": _tree(_job)}]
		b._busy = false
		b._start_step(REPLAY_ID, {"n": {"f": int(_job["frames"])}})
		return
	var done: int = b._clock - int(_job["c0"])
	var last := int(_job["frames"])
	if completed and (done % int(_job["every"]) == 0 or done == last):
		_job["points"].append({"f": done, "tree": _tree(_job)})
	if done >= last or b._step.is_empty():
		_finish_job(b, {"frames": done, "interrupted": done < last, "warnings": _job["warnings"], "checkpoints": _job["points"], "rand": randi()})
