extends RefCounted
# godra の拡張「logjson」: print / push_warning / push_error / スクリプトエラーを、フレーム番号つきの JSONL に残す。
# 出力先は supervisor が渡す GODRA_LOG_JSON。`godra log-query` が読む。説明は docs/features/ops2.md。

const COMMANDS := []

var _logger = null


class _Json extends Logger:
	const MAX_BYTES := 10 * 1024 * 1024
	var mutex := Mutex.new()
	var path := ""
	var file: FileAccess = null
	var busy := false

	func open(p: String) -> bool:
		path = p
		file = FileAccess.open(path, FileAccess.WRITE)
		return file != null

	func _log_message(message: String, error: bool) -> void:
		_write({"level": "error" if error else "info", "msg": message.trim_suffix("\n")})

	func _log_error(function, source_file, line, code, rationale, _editor_notify, error_type, script_backtraces) -> void:
		var e := {"level": "warn" if error_type == 1 else "error", "msg": str(rationale) if str(rationale) != "" else str(code),
			"func": str(function), "file": str(source_file), "line": int(line)}
		if error_type == 2:
			e["kind"] = "script"
		elif error_type == 3:
			e["kind"] = "shader"
		# push_error などは、エンジン側の C++ の位置が入るので、GDScript の位置があればそちらを使う
		for bt in script_backtraces:
			if bt != null and bt.get_frame_count() > 0:
				e["func"] = bt.get_frame_function(0)
				e["file"] = bt.get_frame_file(0)
				e["line"] = bt.get_frame_line(0)
				break
		_write(e)

	func _write(e: Dictionary) -> void:
		mutex.lock()
		if file != null and not busy:
			busy = true
			e["t"] = Time.get_unix_time_from_system()
			e["frame"] = Engine.get_process_frames()
			e["pframe"] = Engine.get_physics_frames()
			if str(e["msg"]).length() > 8000:
				e["msg"] = str(e["msg"]).left(8000) + "…"
			file.store_line(JSON.stringify(e))
			file.flush()
			if file.get_position() > MAX_BYTES:
				file.close()
				DirAccess.rename_absolute(path, path + ".1")
				file = FileAccess.open(path, FileAccess.WRITE)
			busy = false
		mutex.unlock()


func setup(b) -> void:
	var p := OS.get_environment("GODRA_LOG_JSON")
	if p == "":
		return
	var l := _Json.new()
	if not l.open(p):
		return
	_logger = l
	OS.add_logger(l)
	# 終了時に外さないと、godra 自身が「終了時の残り」に数えられる
	b.tree_exiting.connect(func() -> void: OS.remove_logger(l))


func handle(b, id, _cmd: String, _args: Dictionary) -> void:
	b._err(id, "UNKNOWN_CMD", "logjson にコマンドはありません")
