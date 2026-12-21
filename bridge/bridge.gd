extends Node
# godra のゲーム側ブリッジ。override.cfg の [autoload] から読み込まれる。
# class_name は付けない（symlink を消した後も、グローバルクラスのキャッシュを汚さないため）。

const PROTO := 1

var _ws := WebSocketPeer.new()
var _said_hello := false
var _said_ready := false

func _enter_tree() -> void:
	var url := OS.get_environment("GODRA_URL")
	if url == "":
		set_process(false)
		return
	process_mode = Node.PROCESS_MODE_ALWAYS
	_ws.connect_to_url(url)

func _send(msg: Dictionary) -> void:
	_ws.send_text(JSON.stringify(msg))

func _process(_delta: float) -> void:
	_ws.poll()
	match _ws.get_ready_state():
		WebSocketPeer.STATE_OPEN:
			if not _said_hello:
				_said_hello = true
				_send({"ev": "hello", "token": OS.get_environment("GODRA_TOKEN"), "proto": PROTO,
					"godot": Engine.get_version_info()["string"],
					"headless": DisplayServer.get_name() == "headless"})
			if not _said_ready and Engine.get_process_frames() >= 1 and get_tree().current_scene != null:
				_said_ready = true
				_send({"ev": "ready", "scene": get_tree().current_scene.scene_file_path})
			while _ws.get_available_packet_count() > 0:
				_handle(_ws.get_packet().get_string_from_utf8())
		WebSocketPeer.STATE_CLOSED:
			# supervisor が居なくなったら、孤児にならないよう自分も終わる
			get_tree().quit()

func _handle(text: String) -> void:
	var req = JSON.parse_string(text)
	if typeof(req) != TYPE_DICTIONARY or not req.has("id"):
		return
	var id = req["id"]
	match str(req.get("cmd", "")):
		"state":
			_send({"id": id, "ok": true, "result": _state()})
		"quit":
			_send({"id": id, "ok": true, "result": {}})
			get_tree().quit()
		_:
			_send({"id": id, "ok": false, "error": {"code": "UNKNOWN_CMD", "message": "未対応のコマンド: %s" % req.get("cmd", "")}})

func _state() -> Dictionary:
	var scene := get_tree().current_scene
	return {
		"scene": scene.scene_file_path if scene != null else "",
		"frames": Engine.get_process_frames(),
		"time": Time.get_ticks_msec() / 1000.0,
		"paused": get_tree().paused,
		"fps": Engine.get_frames_per_second(),
		"nodes": get_tree().get_node_count(),
		"headless": DisplayServer.get_name() == "headless",
	}
