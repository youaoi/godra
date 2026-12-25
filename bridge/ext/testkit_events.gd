extends RefCounted
# godra 拡張「testkit_events」: 届いた入力と、出たエラーを、起きた順に NDJSON で残す（`godra crashes` が「直前の入力」を出すのに使う）。
# 書くのは、隔離したユーザーデータ（godra start の既定）のときだけで、場所はこのセッションのフォルダの events.jsonl。
# 実データや --data <dir> には何も書かない。GODRA_INPUT_LOG=0 で止められる。説明は docs/features/testkit.md。

const COMMANDS := []
const KEEP := 500        # 残す件数
const ROTATE := 2000     # これを超えたら、末尾の KEEP 件に詰める

var _b
var _file: FileAccess
var _path := ""
var _ring: Array = []
var _written := 0
var _mutex := Mutex.new()
var _last_motion := false
var _logger: Logger


class _Errors extends Logger:
	var owner: WeakRef
	func _log_error(function, file, line, code, rationale, editor_notify, error_type, script_backtraces) -> void:
		if error_type == Logger.ERROR_TYPE_WARNING:
			return
		var o = owner.get_ref()
		if o == null:
			return
		var e := {"message": str(rationale) if str(rationale) != "" else str(code), "file": str(file), "line": int(line),
			"func": str(function), "script": error_type == Logger.ERROR_TYPE_SCRIPT, "backtrace": []}
		if script_backtraces is Array and script_backtraces.size() > 0 and script_backtraces[0] != null:
			var bt = script_backtraces[0]
			for i in mini(bt.get_frame_count(), 8):
				e["backtrace"].append("%s (%s:%d)" % [bt.get_frame_function(i), bt.get_frame_file(i), bt.get_frame_line(i)])
			# 場所は、エンジンの中のファイルより、呼んだ GDScript の行のほうが役に立つ
			if bt.get_frame_count() > 0 and not str(e["file"]).begins_with("res://"):
				e["file"] = bt.get_frame_file(0)
				e["line"] = bt.get_frame_line(0)
				e["func"] = bt.get_frame_function(0)
		o._write({"err": e})


func setup(b) -> void:
	_b = b
	# 状態ディレクトリは CLI が渡す（HOME は隔離で差し替わるので、ここからは分からない）
	var state := OS.get_environment("GODRA_TESTKIT_STATE")
	var id := OS.get_environment("GODRA_SESSION")
	if id == "" or state == "":
		return
	_path = state.path_join("sessions").path_join(id).path_join("events.jsonl")
	# 前の起動の記録は、書かないときも消す（いまのセッションのものと取り違えないため）
	if FileAccess.file_exists(_path):
		DirAccess.remove_absolute(_path)
	if OS.get_environment("GODRA_INPUT_LOG") == "0":
		return
	# 書くのは、隔離したユーザーデータ（HOME が <状態>/data/<id>/home）のときだけ
	if not OS.get_environment("HOME").replace("\\", "/").ends_with("/data/%s/home" % id):
		return
	_file = FileAccess.open(_path, FileAccess.WRITE)
	if _file == null:
		return
	b.get_tree().root.window_input.connect(_on_input)
	var l := _Errors.new()
	l.owner = weakref(self)
	_logger = l
	OS.add_logger(_logger)
	# 終了時に外さないと、リーク検出に godra 自身のロガーが混ざる
	b.tree_exiting.connect(func() -> void: OS.remove_logger(l))


func handle(b, id, _cmd: String, _args: Dictionary) -> void:
	b._err(id, "UNKNOWN_CMD", "testkit_events にコマンドはありません")


func _write(rec: Dictionary) -> void:
	_mutex.lock()
	rec["f"] = _b._clock
	var line := JSON.stringify(rec)
	_ring.append(line)
	if _ring.size() > KEEP:
		_ring.pop_front()
	_written += 1
	if _written > ROTATE:
		_file = FileAccess.open(_path, FileAccess.WRITE)
		for l in _ring:
			_file.store_line(l)
		_written = _ring.size()
	elif _file != null:
		_file.store_line(line)
	if _file != null:
		_file.flush()   # 直後に落ちても残るように
	_mutex.unlock()


# ルートの Window に届いた入力（godra の input も、実際の操作も）。動きだけの連続は、最初の 1 件
func _on_input(ev: InputEvent) -> void:
	var motion := ev is InputEventMouseMotion or ev is InputEventScreenDrag or ev is InputEventJoypadMotion
	if motion and _last_motion:
		return
	_last_motion = motion
	var t := ev.as_text()
	if ev is InputEventAction:
		t = "action %s %s" % [ev.action, "down" if ev.pressed else "up"]
	elif ev is InputEventKey:
		t = "key %s %s" % [ev.as_text_keycode() if ev.keycode != KEY_NONE else String.chr(ev.unicode), "down" if ev.pressed else "up"]
	elif ev is InputEventMouseButton:
		t = "mouse button %d %s %d,%d" % [ev.button_index, "down" if ev.pressed else "up", int(ev.position.x), int(ev.position.y)]
	elif ev is InputEventScreenTouch:
		t = "touch %d %s %d,%d" % [ev.index, "down" if ev.pressed else "up", int(ev.position.x), int(ev.position.y)]
	_write({"in": t})
