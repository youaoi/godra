extends Node
# m37 のフィクスチャ。ブリッジの pairing_rejected シグナルと godra_pair_state のメタを見て、結果を M37_OUT に 1 行ずつ（JSON）書き出す。
# M37_CMD のファイルが現れる（または中身が変わる）と、その中の { url, token } で bridge.retry_pairing を呼ぶ（Egg のアプリが、新しい QR を読んだ想定）。

var _out := ""
var _cmd := ""
var _last_cmd := ""
var _acc := 0.0
var _bridge: Node = null


func _log(d: Dictionary) -> void:
	if _out == "":
		return
	d["meta"] = str(Engine.get_meta("godra_pair_state", ""))
	d["t"] = Time.get_ticks_msec()
	var f := FileAccess.open(_out, FileAccess.READ_WRITE if FileAccess.file_exists(_out) else FileAccess.WRITE)
	if f == null:
		return
	f.seek_end()
	f.store_line(JSON.stringify(d))
	f.close()


func _ready() -> void:
	_out = OS.get_environment("M37_OUT")
	_cmd = OS.get_environment("M37_CMD")
	_bridge = get_node_or_null("/root/GodraBridge")
	var has_sig := _bridge != null and _bridge.has_signal("pairing_rejected")
	if has_sig:
		_bridge.pairing_rejected.connect(_on_rejected)
	_log({"ev": "ready", "has_signal": has_sig, "has_retry": _bridge != null and _bridge.has_method("retry_pairing")})


func _on_rejected(code: int) -> void:
	_log({"ev": "rejected", "code": code})


func _process(delta: float) -> void:
	_acc += delta
	if _acc < 0.2:
		return
	_acc = 0.0
	if _cmd == "" or _bridge == null or not FileAccess.file_exists(_cmd):
		return
	var txt := FileAccess.get_file_as_string(_cmd)
	if txt == "" or txt == _last_cmd:
		return
	_last_cmd = txt
	var d = JSON.parse_string(txt)
	if typeof(d) != TYPE_DICTIONARY:
		return
	_log({"ev": "retry"})
	_bridge.retry_pairing(str(d.get("url", "")), str(d.get("token", "")))
	_log({"ev": "after_retry"})
