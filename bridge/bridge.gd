extends Node
# godra のゲーム側ブリッジ。override.cfg の [autoload] から読み込まれる。
# class_name は付けない（symlink を消した後も、グローバルクラスのキャッシュを汚さないため）。

# supervisor（godra ios serve）が、認証に失敗した接続を閉じるときの WebSocket close コード
const CLOSE_UNAUTHORIZED := 4401   # トークン違い・hello の形が不正 = ペアリングが無効。古いトークンで試し続けない
const CLOSE_HELLO_TIMEOUT := 4408  # hello が間に合わなかった（一時的）
const CLOSE_TOO_MANY := 4429       # 認証の失敗が続いて、拒否されている（一時的。サーバー側の拒否は 1 分続く）
const RECONNECT_WAITS := [2.0, 5.0, 10.0, 30.0]  # つなぎ直すまでの待ち（秒）。4408 / 4429 のたびに、次の段へ（30 秒が上限）
const ACCEPTED_AFTER_MS := 1500    # この間、閉じられずに開いたままなら、hello が通った（受け入れられた）とみなす

# 4401 で閉じられたとき（GODRA_KEEP_ALIVE=1）。自動の再接続は止まる。retry_pairing(url, token) で、新しい接続情報で再開する
signal pairing_rejected(code: int)

const PROTO := 1
const EXEC_HEADER_LINES := 6
const BUILTIN_PROPS := ["position", "global_position", "rotation", "scale", "visible", "text", "modulate", "z_index", "size", "disabled", "value"]

var _ws := WebSocketPeer.new()
var _said_hello := false
var _said_ready := false
var _reconnect_at := 0         # GODRA_KEEP_ALIVE=1 のとき、つなぎ直す時刻（Time.get_ticks_msec()。実時間で数える。--fixed-fps でも秒は秒）
var _wait_step := 0            # RECONNECT_WAITS の何段目か（4408 / 4429 で上がり、受け入れられるか、それ以外で閉じると 0 に戻る）
var _rejected := false         # 4401 で止まっている（自動の再接続をしない）
var _close_seen := true        # 今の接続の「閉じた」を、もう処理したか（接続を作るたびに false に戻す）
var _first_try := true         # 最初の接続の失敗だけは、待たずにもう一度つなぐ（今までどおり）
var _opened_at := -1           # 今の接続が開いた時刻（ms）。-1 は、まだ開いていない
var _hb_thread: Thread
var _hb_stop := false
var _cap := _Cap.new()
var _cap_added := false  # add_logger した（終了時に外す）
var _fps := 60                 # --fixed-fps の値。0 のときは実時間（ms 指定は使えない）
var _clock := 0                # 凍結していない状態で回ったイテレーションの数
var _queue: Array = []         # {at: int, ev: InputEvent}
var _step: Dictionary = {}     # 実行中の step
var _ext: Array = []           # 拡張（bridge/ext/*.gd）
var _ext_cmds: Dictionary = {} # コマンド名 → 拡張
var _last_ran := false         # 直前の process が凍結されずに回ったか
var _it := 0                   # 起動から数えたイテレーションの数（凍結中も含む）
var _journal = null            # 操作の記録と再生（bridge/ext/time.gd）。on_event / on_command / on_pause / on_tick を持つ
var _busy := false             # 再生中。凍結中でも待たずに回す
var _at_break := false         # デバッガで止まっている（bridge/ext/debug.gd が立てる）
var _break_beats := 0          # 止まっている間に受け側から届いた知らせの数（心拍の別スレッドも読む）
var _handling = null           # いま処理している要求の id（exec の途中で止まったときに、すぐ返事をするため）
var _rearm := false            # ステップ実行の続きを、このフレームの終わりから数え直す


# exec のエラーを集めるロガー
class _Cap extends Logger:
	var mutex := Mutex.new()
	var errors: Array = []
	var capturing := false
	func _log_error(function, file, line, code, rationale, editor_notify, error_type, script_backtraces) -> void:
		mutex.lock()
		if capturing:
			errors.append({"file": str(file), "line": int(line), "message": str(rationale) if str(rationale) != "" else str(code)})
		mutex.unlock()
	func begin() -> void:
		mutex.lock(); errors = []; capturing = true; mutex.unlock()
	func end() -> Array:
		mutex.lock(); capturing = false; var out := errors.duplicate(); mutex.unlock()
		return out


# メインシーンの生成（スクリプトのメンバーの初期化を含む）は _enter_tree より先に行われる。乱数の種と時計は、ここで準備する
func _init() -> void:
	if OS.get_environment("GODRA_URL") == "":
		return
	var sc = load((get_script() as Script).resource_path.get_base_dir() + "/ext/time.gd")
	if sc is Script:
		sc.boot()


func _enter_tree() -> void:
	var url := OS.get_environment("GODRA_URL")
	if url == "":
		set_process(false)
		return
	process_mode = Node.PROCESS_MODE_ALWAYS
	var fps_env := OS.get_environment("GODRA_FIXED_FPS")
	_fps = int(fps_env) if fps_env != "" else 0
	Input.use_accumulated_input = false
	_size_headless()
	if OS.get_environment("GODRA_FROZEN") == "1":
		get_tree().paused = true
	_pace()
	OS.add_logger(_cap)
	_cap_added = true
	# 既定の 64 KiB を超える応答（大きな state など）が黙って落ちないように
	_ws.outbound_buffer_size = 16 * 1024 * 1024
	_ws.inbound_buffer_size = 16 * 1024 * 1024
	_close_seen = false
	_ws.connect_to_url(url)
	_load_ext()
	var hb_port := OS.get_environment("GODRA_HB_PORT")
	if hb_port != "":
		_hb_thread = Thread.new()
		_hb_thread.start(_hb_loop.bind(int(hb_port), OS.get_environment("GODRA_TOKEN")))


# headless のルートウィンドウは、プロジェクトの設定に関係なく 64x64 になる（レイアウトと座標が実機と変わる）。
# --resolution、無ければプロジェクトの基準サイズに合わせる。ほかの autoload やシーンの _ready より前に済ませる
func _size_headless() -> void:
	if DisplayServer.get_name() != "headless":
		return
	var size := Vector2i(int(ProjectSettings.get_setting("display/window/size/viewport_width", 0)), int(ProjectSettings.get_setting("display/window/size/viewport_height", 0)))
	var wanted := OS.get_environment("GODRA_HEADLESS_SIZE").split("x", false)
	if wanted.size() == 2:
		size = Vector2i(int(wanted[0]), int(wanted[1]))
	if size.x > 0 and size.y > 0:
		get_tree().root.size = size


# 拡張: bridge/ext/*.gd。各スクリプトは const COMMANDS := ["cmd", …] と func handle(b, id, cmd: String, args: Dictionary) -> void を持つ。
# 任意で func setup(b) -> void（読み込み直後）と func on_frame(b, completed: bool) -> void（毎フレーム、ゲームより先）。
# 読み込みはブリッジの起動時だけ（注入したファイルは hello のあとに外されるため）。b は、このブリッジ（b._send / b._err などが使える）。
func _load_ext() -> void:
	var dir_path := (get_script() as Script).resource_path.get_base_dir() + "/ext"
	var d := DirAccess.open(dir_path)
	if d == null:
		return
	var files := []
	for f in d.get_files():
		var n := str(f)
		# 書き出し後は .gd.remap / .gdc になる
		for suf in [".remap", ".gdc"]:
			if n.ends_with(suf):
				n = n.trim_suffix(suf)
				if suf == ".gdc":
					n += ".gd"
		if n.ends_with(".gd") and not files.has(n):
			files.append(n)
	files.sort()
	for fn in files:
		var sc = load(dir_path + "/" + str(fn))
		if sc == null or not (sc is Script):
			push_error("godra: 拡張を読めません: %s" % fn)
			continue
		var consts: Dictionary = (sc as Script).get_script_constant_map()
		if not consts.has("COMMANDS"):
			continue
		var o = sc.new()
		_ext.append(o)
		for c in consts["COMMANDS"]:
			_ext_cmds[str(c)] = o
		if o.has_method("setup"):
			o.setup(self)


func _exit_tree() -> void:
	# 外さないと、終了時のリーク検出（「残り」の数え上げ）に godra 自身のロガーが混ざる
	if _cap_added:
		_cap_added = false
		OS.remove_logger(_cap)
	_hb_stop = true
	_release_pending_input()
	if _hb_thread != null and _hb_thread.is_started():
		_hb_thread.wait_to_finish()


# メインスレッドが固まっても動くように、別スレッドから UDP で生存とフレーム数を知らせる
func _hb_loop(port: int, token: String) -> void:
	var udp := PacketPeerUDP.new()
	udp.set_dest_address("127.0.0.1", port)
	while not _hb_stop:
		# デバッガで止まっている間はフレームが進まないので、受け側からの知らせの数（p）も送る。
		# 受け側が消えて再開したあとは増えないので、本当の固まりは、固まりと分かる
		var msg := JSON.stringify({"t": token, "f": Engine.get_process_frames(), "p": _break_beats, "ms": Time.get_ticks_msec()})
		udp.put_packet(msg.to_utf8_buffer())
		OS.delay_msec(250)


func _send(msg: Dictionary) -> void:
	if typeof(msg.get("id")) == TYPE_STRING and str(msg["id"]).begins_with("godra-replay"):
		return  # 再生した操作の応答は、待っている相手がいない
	var err := _ws.send_text(JSON.stringify(msg))
	if err != OK:
		push_error("godra: 応答を送れません（%d）" % err)


func _say_hello() -> void:
	if _said_hello:
		return
	_said_hello = true
	_send({"ev": "hello", "token": OS.get_environment("GODRA_TOKEN"), "proto": PROTO,
		"godot": Engine.get_version_info()["string"],
		"headless": DisplayServer.get_name() == "headless"})


# GODRA_KEEP_ALIVE=1: supervisor が居ない・切れたときに、終わらずにつなぎ直す
func _reconnect() -> void:
	_ws = WebSocketPeer.new()
	_ws.outbound_buffer_size = 16 * 1024 * 1024
	_ws.inbound_buffer_size = 16 * 1024 * 1024
	_said_hello = false
	_said_ready = false
	_opened_at = -1
	_close_seen = false
	_ws.connect_to_url(OS.get_environment("GODRA_URL"))


func _schedule_reconnect(seconds: float) -> void:
	_reconnect_at = Time.get_ticks_msec() + int(seconds * 1000.0)


# 接続が閉じたとき（GODRA_KEEP_ALIVE=1 のときだけ）。close コードを見て、止めるか、待ちを伸ばすか、今までどおりにするかを決める。
# get_close_code() は、close フレームを受けたときだけコードが入る（回線切れ・つながらなかったときは -1）
func _on_closed() -> void:
	var code := _ws.get_close_code()
	if code == CLOSE_UNAUTHORIZED:
		# ペアリングが無効（トークンが違う）。古いトークンで試し続けない。アプリが新しい接続情報を渡すまで待つ
		_rejected = true
		_wait_step = 0
		Engine.set_meta("godra_pair_state", "rejected")
		push_warning("godra: ペアリングが無効です（サーバーが %d で接続を閉じました）。自動の再接続を止めました。新しい QR・トークンで retry_pairing(url, token) を呼んでください" % code)
		pairing_rejected.emit(code)
		return
	if code == CLOSE_HELLO_TIMEOUT or code == CLOSE_TOO_MANY:
		# 一時的なもの。つなぎ直すが、間隔を伸ばす（2 → 5 → 10 → 30 秒）
		_wait_step = mini(_wait_step + 1, RECONNECT_WAITS.size() - 1)
		_schedule_reconnect(RECONNECT_WAITS[_wait_step])
		return
	# それ以外（回線切れ・サーバーの停止など）は、今までどおり 2 秒ごと
	_wait_step = 0
	if _first_try and code == -1 and _opened_at < 0:
		_schedule_reconnect(0.0)  # 最初の接続が通らなかったときは、待たずにもう一度つなぐ
	else:
		_schedule_reconnect(RECONNECT_WAITS[0])
	_first_try = false


# 4401 で止まったあと、新しいペアリング情報（QR の URL とトークン）で再開する。GODRA_KEEP_ALIVE=1 のときだけ意味がある。
# GODRA_URL / GODRA_TOKEN を更新して、すぐにつなぎ直す（hello もこのトークンで送る）。godra_pair_state のメタは消す。
# 接続中（開いている）ときに呼んでも、いったん閉じて、新しい情報でつなぎ直す
func retry_pairing(url: String, token: String) -> void:
	if OS.get_environment("GODRA_KEEP_ALIVE") != "1":
		push_warning("godra: retry_pairing は GODRA_KEEP_ALIVE=1 のときだけ使えます")
		return
	OS.set_environment("GODRA_URL", url)
	OS.set_environment("GODRA_TOKEN", token)
	_rejected = false
	_wait_step = 0
	_first_try = false
	if Engine.has_meta("godra_pair_state"):
		Engine.remove_meta("godra_pair_state")
	if _ws.get_ready_state() != WebSocketPeer.STATE_CLOSED:
		# 閉じ終わるのを待たない。回線の切り替え直後などの「半開」の TCP は、close フレームの返事が来ず、
		# STATE_CLOSED になるまで数十秒かかる。古い接続は閉じる合図だけ送って手放し、新しい接続を、すぐ作る
		_ws.close()
		_reconnect()
	else:
		_close_seen = true  # 古い接続の閉じた結果は見ない（4401 を、また拾わない）
		_schedule_reconnect(0.0)


func _process(_delta: float) -> void:
	# ブリッジは autoload なので、毎フレーム、ゲームのノードより先に process される。
	# 止まっている間は、ここは回らない。回っているのに立ったままなら、受け側が消えて「再開した」が届かなかった
	if _at_break and _ext_cmds.has("reload"):
		_ext_cmds["reload"]._on_resumed()
	_ws.poll()
	var completed := _last_ran  # 直前のフレームは、凍結されずにゲームが 1 回進んだ
	if completed:
		_clock += 1
	_it += 1
	match _ws.get_ready_state():
		WebSocketPeer.STATE_OPEN:
			if _opened_at < 0:
				_opened_at = Time.get_ticks_msec()
			elif _wait_step > 0 and Time.get_ticks_msec() - _opened_at >= ACCEPTED_AFTER_MS:
				_wait_step = 0  # 閉じられずに開き続けた = hello が通った。待ちを 2 秒に戻す
			_say_hello()
			if not _said_ready and Engine.get_process_frames() >= 1 and get_tree().current_scene != null:
				_said_ready = true
				_send({"ev": "ready", "scene": get_tree().current_scene.scene_file_path})
			while _ws.get_available_packet_count() > 0:
				_handle(_ws.get_packet().get_string_from_utf8())
		WebSocketPeer.STATE_CLOSED:
			if OS.get_environment("GODRA_KEEP_ALIVE") == "1":
				# Egg（iPhone アプリ）: 終わるとアプリごと落ちる。終わらずに、待ってつなぎ直す
				if not _close_seen:
					_close_seen = true
					_on_closed()
				if not _rejected and Time.get_ticks_msec() >= _reconnect_at:  # 4401 のあとは、retry_pairing が呼ばれるまで、つながない
					_reconnect()
			else:
				# supervisor が居なくなったら、孤児にならないよう自分も終わる
				get_tree().quit()
	if _journal != null:
		_journal.on_tick(self, completed)
	if _said_ready:
		_drive(completed)
		for o in _ext:
			if o.has_method("on_frame"):
				o.on_frame(self, completed)
	_last_ran = not get_tree().paused
	# --fixed-fps のときは Engine.max_fps が効かない。凍結中に CPU を食い続けないよう、自分で待つ。
	if get_tree().paused and _step.is_empty() and not _busy:
		OS.delay_msec(90)
	if _rearm:
		_rearm = false
		if get_tree().paused and _step.is_empty():
			EngineDebugger.send_message("godra:idle", [])  # 凍結中。ゲームの行は、もう動かない
		else:
			EngineDebugger.set_lines_left(1)  # この関数の最後に置く。次に動く行（ゲームのスクリプト）で止まる


# godra が時間を止める・動かすときは、必ずここを通す（再生のために記録する）
func _set_paused(v: bool) -> void:
	if _journal != null:
		_journal.on_pause(self, v)
	get_tree().paused = v


func _handle(text: String) -> void:
	var req = JSON.parse_string(text)
	if typeof(req) != TYPE_DICTIONARY or not req.has("id"):
		return
	var id = req["id"]
	_handling = id
	var args: Dictionary = req.get("args", {})
	if _journal != null:
		_journal.on_command(self, str(req.get("cmd", "")), args)
	match str(req.get("cmd", "")):
		"state":
			var r := _state(args)
			if r.has("error"):
				_send({"id": id, "ok": false, "error": r["error"]})
			else:
				_send({"id": id, "ok": true, "result": r})
		"find":
			_send({"id": id, "ok": true, "result": _find(str(args.get("pattern", "")), str(args.get("type", "")), int(args.get("max", 20)))})
		"exec":
			var er := _exec(str(args.get("code", "")))
			if er.has("error"):
				_send({"id": id, "ok": false, "error": er["error"]})
			else:
				_send({"id": id, "ok": true, "result": er})
		"freeze":
			if not _step.is_empty():
				_err(id, "STEP_BUSY", "step の実行中です")
			else:
				_set_paused(true)
				_pace()
				_send({"id": id, "ok": true, "result": {"frozen": true}})
		"thaw":
			if not _step.is_empty():
				_err(id, "STEP_BUSY", "step の実行中です")
			else:
				_set_paused(false)
				_pace()
				_send({"id": id, "ok": true, "result": {"frozen": false}})
		"step":
			_start_step(id, args)
		"input":
			_queue_input(id, args)
		"shot":
			_shot(id, args)
		"quit":
			_send({"id": id, "ok": true, "result": {}})
			get_tree().quit()
		_:
			var cname := str(req.get("cmd", ""))
			if _ext_cmds.has(cname):
				_ext_cmds[cname].handle(self, id, cname, args)
			else:
				_send({"id": id, "ok": false, "error": {"code": "UNKNOWN_CMD", "message": "未対応のコマンド: %s" % cname}})
	_handling = null


# ---------------------------------------------------------------- state

func _state(args: Dictionary) -> Dictionary:
	var scene := get_tree().current_scene
	var out := {
		"scene": scene.scene_file_path if scene != null else "",
		"frames": Engine.get_process_frames(),
		"time": Time.get_ticks_msec() / 1000.0,
		"paused": get_tree().paused,
		"fps": Engine.get_frames_per_second(),
		"nodes": get_tree().get_node_count(),
		"headless": DisplayServer.get_name() == "headless",
	}
	var fields: Array = args.get("fields", [])
	var depth := int(args.get("depth", 1))
	var max_n := int(args.get("max", 40))
	var path := str(args.get("path", ""))
	var group := str(args.get("group", ""))
	if path != "":
		var n := get_tree().root.get_node_or_null(path)
		if n == null:
			return {"error": {"code": "NODE_NOT_FOUND", "message": "ノードが見つかりません: %s" % path, "hint": "godra find <pattern> で探せます"}}
		var budget := [max_n]
		out["node"] = _node_info(n, fields, depth, budget)
	elif group != "":
		out["group"] = _watched([group], fields, max_n)
	else:
		out["watched"] = _watched(["godra_watch", "mcp_watch"], fields, max_n)
	return out


func _watched(groups: Array, fields: Array, max_n: int) -> Array:
	var out: Array = []
	var seen := {}
	for g in groups:
		for n in get_tree().get_nodes_in_group(g):
			if seen.has(n) or out.size() >= max_n:
				continue
			seen[n] = true
			var entry := {"path": str(n.get_path()), "type": n.get_class()}
			if n.has_method("_godra_state"):
				entry["state"] = _ser(n._godra_state(), 0)
			elif n.has_method("_mcp_state"):
				entry["state"] = _ser(n._mcp_state(), 0)
			else:
				entry["state"] = _props(n, fields)
			out.append(entry)
	return out


func _node_info(n: Node, fields: Array, depth: int, budget: Array) -> Dictionary:
	budget[0] -= 1
	var info := {"path": str(n.get_path()), "type": n.get_class(), "props": _props(n, fields)}
	var sc = n.get_script()
	if sc != null and sc.get_global_name() != &"":
		info["class"] = str(sc.get_global_name())
	if depth > 0:
		var kids: Array = []
		for c in n.get_children():
			if budget[0] <= 0:
				break
			kids.append(_node_info(c, fields, depth - 1, budget))
		info["children"] = kids
	else:
		info["child_count"] = n.get_child_count()
	return info


func _props(n: Node, fields: Array) -> Dictionary:
	var props := {}
	var names := {}
	for p in n.get_property_list():
		names[p["name"]] = p["usage"]
	if fields.size() > 0:
		for f in fields:
			if names.has(str(f)):
				props[str(f)] = _ser(n.get(str(f)), 0)
		return props
	for b in BUILTIN_PROPS:
		if names.has(b):
			props[b] = _ser(n.get(b), 0)
	for name in names:
		if (int(names[name]) & PROPERTY_USAGE_SCRIPT_VARIABLE) != 0 and not str(name).begins_with("_"):
			props[name] = _ser(n.get(name), 0)
	return props


func _ser(v, depth: int):
	match typeof(v):
		TYPE_NIL, TYPE_BOOL, TYPE_INT, TYPE_STRING:
			return v
		TYPE_FLOAT:
			return v if is_finite(v) else str(v)
		TYPE_STRING_NAME, TYPE_NODE_PATH:
			return str(v)
		TYPE_VECTOR2, TYPE_VECTOR2I:
			return [v.x, v.y]
		TYPE_VECTOR3, TYPE_VECTOR3I:
			return [v.x, v.y, v.z]
		TYPE_COLOR:
			return v.to_html()
		TYPE_ARRAY, TYPE_PACKED_STRING_ARRAY, TYPE_PACKED_INT32_ARRAY, TYPE_PACKED_INT64_ARRAY, TYPE_PACKED_FLOAT32_ARRAY, TYPE_PACKED_FLOAT64_ARRAY, TYPE_PACKED_VECTOR2_ARRAY, TYPE_PACKED_VECTOR3_ARRAY:
			if depth >= 3:
				return "[…]"
			var out: Array = []
			for i in mini(v.size(), 50):
				out.append(_ser(v[i], depth + 1))
			return out
		TYPE_DICTIONARY:
			if depth >= 3:
				return "{…}"
			var out := {}
			for k in v:
				out[str(k)] = _ser(v[k], depth + 1)
			return out
		TYPE_OBJECT:
			if v == null:
				return null
			if v is Node:
				return "%s(%s)" % [v.get_class(), v.get_path() if v.is_inside_tree() else v.name]
			return str(v)
		_:
			return var_to_str(v)


# ---------------------------------------------------------------- find

func _find(pattern: String, type: String, max_n: int) -> Dictionary:
	var out: Array = []
	var total := [0]
	_walk(get_tree().root, pattern, type, max_n, out, total)
	return {"matches": out, "total": total[0]}


func _walk(n: Node, pattern: String, type: String, max_n: int, out: Array, total: Array) -> void:
	var ok := true
	if pattern != "" and not (str(n.name).match(pattern) or str(n.get_path()).match(pattern)):
		ok = false
	if ok and type != "":
		var sc = n.get_script()
		if not (n.is_class(type) or (sc != null and str(sc.get_global_name()) == type)):
			ok = false
	if ok and n != get_tree().root:
		total[0] += 1
		if out.size() < max_n:
			out.append({"path": str(n.get_path()), "type": n.get_class()})
	for c in n.get_children():
		_walk(c, pattern, type, max_n, out, total)


# ---------------------------------------------------------------- exec

func _compile(body: String, as_expression: bool) -> Dictionary:
	var src := "extends RefCounted\nvar tree: SceneTree\nvar root: Node; var is_void: Callable\nfunc get_tree() -> SceneTree:\n\treturn tree\nfunc run():\n"
	if as_expression:
		src += "\treturn (%s)\n" % body
	else:
		for line in body.split("\n"):
			src += "\t%s\n" % line
		src += "\tpass\n"
	var script := GDScript.new()
	script.source_code = src
	_cap.begin()
	var err := script.reload()
	var errors := _cap.end()
	return {"ok": err == OK and errors.is_empty(), "script": script, "errors": errors}


func _fmt_errors(errors: Array) -> String:
	var lines: Array = []
	for e in errors:
		var ln := int(e["line"]) - EXEC_HEADER_LINES
		lines.append(("%d 行目: %s" % [ln, e["message"]]) if ln >= 1 else str(e["message"]))
	return "\n".join(lines)


# コードの最上位（文字列・コメント・括弧の外）を調べる。
# assign: 代入がある / dot: 最後の「.」の位置 / open: 最後の「(」の位置 / tail: その「(」の対が末尾 / chain: 空白や演算子の無い 1 つの呼び出し連鎖
func _scan(code: String) -> Dictionary:
	var r := {"assign": false, "dot": -1, "open": -1, "tail": false, "chain": true}
	var depth := 0
	var quote := ""
	var i := 0
	while i < code.length():
		var ch := code[i]
		if quote != "":
			if ch == "\\":
				i += 1
			elif ch == quote:
				quote = ""
		elif ch == "\"" or ch == "'":
			quote = ch
		elif ch == "#":
			r["chain"] = false
			while i + 1 < code.length() and code[i + 1] != "\n":
				i += 1
		elif ch in "([{":
			if depth == 0 and ch == "(":
				r["open"] = i
			depth += 1
		elif ch in ")]}":
			depth -= 1
			if depth == 0 and ch == ")" and i == code.length() - 1:
				r["tail"] = true
		elif depth == 0:
			if ch == ".":
				r["dot"] = i
			elif ch == "=":
				var prev := code.substr(maxi(0, i - 1), 1)
				var shift := code.substr(maxi(0, i - 2), 2)
				if code.substr(i + 1, 1) == "=":
					i += 1
				elif not (prev in "!<>") or shift == "<<" or shift == ">>":
					r["assign"] = true
			if not (ch == "." or ch == "_" or ch == "$" or ch == "%" or ch == "/" or ("a" + ch).is_valid_identifier()):
				r["chain"] = false
		i += 1
	return r


# 文らしい（式として読むと必ず失敗する）コードか。先に式として読むと、そのたびに godot.log へ Parse Error が出るので、見分ける
func _looks_like_statement(code: String) -> bool:
	if code.contains("\n"):
		return true
	var re := RegEx.new()
	re.compile("^\\s*(var|const|for|while|if|elif|else|match|return|pass|break|continue|assert)\\b")
	return re.search(code) != null or _scan(code)["assign"]


# 戻り値の無い組み込みメソッド（grab_focus など）を「式」として呼ぶと、呼んだあとに RUNTIME_ERROR になる。
# `相手.メソッド(引数)` の 1 つの呼び出しで、その名前がどこかの組み込みクラスの戻り値なしメソッドなら、
# 実行時の相手を見て、値を受け取らずに呼ぶ形を作る。当てはまらなければ空。
func _void_safe_body(code: String) -> String:
	var src := code.strip_edges()
	if src.begins_with("return "):
		src = src.substr(7).strip_edges()
	if src.contains("\n"):
		return ""
	var s := _scan(src)
	var dot: int = s["dot"]
	var open: int = s["open"]
	if not s["tail"] or dot < 1 or open <= dot + 1:
		return ""
	var recv := src.substr(0, dot)
	var name := src.substr(dot + 1, open - dot - 1)
	if not name.is_valid_identifier() or not _scan(recv + ".x")["chain"] or not _any_void_method(name):
		return ""
	var call := "__o.%s" % src.substr(dot + 1)
	# 値を返すほうを 1 行目に置く（固まったときの「exec の N 行目」がずれないように）
	return "var __o = (%s); if not is_void.call(__o, \"%s\"): return %s\n%s\nreturn null" % [recv, name, call, call]


func _any_void_method(name: String) -> bool:
	for cls in ClassDB.get_class_list():
		if _is_void_in(cls, name):
			return true
	return false


func _is_void_in(cls: StringName, name: String) -> bool:
	if not ClassDB.class_has_method(cls, name):
		return false
	for m in ClassDB.class_get_method_list(cls):
		if m["name"] == name:
			var ret: Dictionary = m["return"]
			return ret["type"] == TYPE_NIL and (int(ret["usage"]) & PROPERTY_USAGE_NIL_IS_VARIANT) == 0
	return false


# 実行時の相手が、そのメソッドを戻り値なしで持つか。スクリプトが同じ名前を定義していれば、値がありうるので false
func _is_void_call(obj: Variant, name: String) -> bool:
	if not (obj is Object) or not _is_void_in(obj.get_class(), name):
		return false
	var script: Script = obj.get_script()
	return script == null or not script.get_script_method_list().any(func(m): return m["name"] == name)


func _exec(code: String) -> Dictionary:
	var c := {"ok": false}
	var safe := _void_safe_body(code)
	if safe != "":
		c = _compile(safe, false)
	if not c["ok"]:
		safe = ""
		var stmt_first := _looks_like_statement(code)
		c = _compile(code, not stmt_first)
		if not c["ok"]:
			var c2 := _compile(code, stmt_first)
			if not c2["ok"]:
				# 文として読んだ側のエラーを見せる（式として読むのは、文でなかったときの保険）
				var stmt_c: Dictionary = c if stmt_first else c2
				var expr_c: Dictionary = c2 if stmt_first else c
				var errs: Array = stmt_c["errors"] if not (stmt_c["errors"] as Array).is_empty() else expr_c["errors"]
				return {"error": {"code": "COMPILE_ERROR", "message": _fmt_errors(errs) if not errs.is_empty() else "コンパイルできません"}}
			c = c2
	var obj = c["script"].new()
	obj.tree = get_tree()
	obj.root = get_tree().root
	if safe != "":
		obj.is_void = _is_void_call
	_cap.begin()
	var value = obj.run()
	var errors := _cap.end()
	if not errors.is_empty():
		if safe != "":  # 作り替えたコードの行番号は、元の 1 行目に直す
			for e in errors:
				if int(e["line"]) > EXEC_HEADER_LINES:
					e["line"] = EXEC_HEADER_LINES + 1
		return {"error": {"code": "RUNTIME_ERROR", "message": _fmt_errors(errors)}}
	return {"value": _ser(value, 0)}


func _err(id, code: String, message: String, hint: String = "") -> void:
	_send({"id": id, "ok": false, "error": {"code": code, "message": message, "hint": hint}})


# 実行中は 60fps、凍結中は 10fps、step 中は制限なし。固定 fps のときは実時間の待ちが無いので、自分で抑える。
func _pace() -> void:
	if not _step.is_empty():
		Engine.max_fps = 0
	elif get_tree().paused:
		Engine.max_fps = 10
	else:
		Engine.max_fps = 60


# ---------------------------------------------------------------- 時間とステップ

func _to_frames(d, default_f: int) -> int:
	if d == null:
		return default_f
	if d.has("f"):
		return int(d["f"])
	if _fps <= 0:
		return -1
	return maxi(1, int(round(float(d["ms"]) * _fps / 1000.0)))


func _make_evaluator(code: String) -> Dictionary:
	var c := _compile(code, true)
	if not c["ok"]:
		return {"error": _fmt_errors(c["errors"]) if not (c["errors"] as Array).is_empty() else "コンパイルできません"}
	var obj = c["script"].new()
	obj.tree = get_tree()
	obj.root = get_tree().root
	return {"obj": obj}


func _eval(obj) -> Dictionary:
	_cap.begin()
	var v = obj.run()
	var errors := _cap.end()
	if not errors.is_empty():
		return {"error": _fmt_errors(errors)}
	return {"value": v}


func _start_step(id, args: Dictionary) -> void:
	if not _step.is_empty():
		return _err(id, "STEP_BUSY", "別の step が実行中です")
	if not get_tree().paused:
		return _err(id, "NOT_FROZEN", "凍結していません", "godra freeze してから step してください")
	var n := _to_frames(args.get("n"), 1)
	if n == 0:
		return _err(id, "BAD_ARGS", "step は 1 フレーム以上を指定してください")
	if n < 0:
		return _err(id, "NO_FIXED_FPS", "ms 指定には --fixed-fps（既定）が必要です", "--realtime を付けずに start してください")
	var step := {"id": id, "n": n, "done": 0, "state": "arm", "reports": [], "met": null, "until": null}
	if args.has("until") and str(args["until"]) != "":
		var ev := _make_evaluator(str(args["until"]))
		if ev.has("error"):
			return _err(id, "COMPILE_ERROR", "--until: " + ev["error"])
		step["until"] = ev["obj"]
		var mx := _to_frames(args.get("max"), 600)
		if mx < 1:
			return _err(id, "NO_FIXED_FPS", "ms 指定には --fixed-fps（既定）が必要です")
		step["n"] = mx
		step["met"] = false
	for code in args.get("reports", []):
		var ev := _make_evaluator(str(code))
		if ev.has("error"):
			return _err(id, "COMPILE_ERROR", "--report: " + ev["error"])
		var b := _eval(ev["obj"])
		if b.has("error"):
			return _err(id, "RUNTIME_ERROR", "--report: " + b["error"])
		step["reports"].append({"expr": str(code), "obj": ev["obj"], "before": _ser(b["value"], 0)})
	step["t0"] = _clock
	step["started_ms"] = Time.get_ticks_msec()
	step["deadline_ms"] = int(args.get("deadlineMs", 0))
	_step = step
	_pace()


func _finish_step() -> void:
	var s := _step
	_set_paused(true)
	_step = {}
	_pace()
	var reports: Array = []
	for r in s["reports"]:
		var a := _eval(r["obj"])
		reports.append({"expr": r["expr"], "before": r["before"], "after": _ser(a["value"], 0) if not a.has("error") else a["error"]})
	var result := {"frames": s["done"], "time": Time.get_ticks_msec() / 1000.0, "reports": reports}
	if s["until"] != null:
		result["met"] = s["met"]
	_send({"id": s["id"], "ok": true, "result": result})


# step の状態機械。毎フレーム、ゲームのノードが process される直前に呼ばれる。
# step N は、_process を N 回、_physics_process を N 回進める（--fixed-fps と物理の tick が同じ 60 のとき）。
func _drive(completed: bool) -> void:
	if _step.is_empty():
		if not get_tree().paused:
			_inject_due()
		return
	if _step["state"] == "arm":
		_step["state"] = "run"
		_set_paused(false)
		_pace()
		_inject_due()
		return
	# 進まなくなった step を、居座らせない（実時間の期限、または、ゲームが自分で pause した）
	var why := ""
	if int(_step.get("deadline_ms", 0)) > 0 and Time.get_ticks_msec() - int(_step["started_ms"]) > int(_step["deadline_ms"]):
		why = "STEP_TIMEOUT"
	elif get_tree().paused:
		why = "STEP_INTERRUPTED"
	if why != "":
		var sid = _step["id"]
		_set_paused(true)
		_step = {}
		_pace()
		var msg := "step が期限内に終わりませんでした" if why == "STEP_TIMEOUT" else "step の途中で、ゲーム自身が pause しました"
		return _err(sid, why, msg, "ゲームのポーズ処理を確認してください。時間は凍結したままです")
	if not completed:
		return
	_step["done"] += 1
	var finishing: bool = _step["done"] >= _step["n"]
	if _step["until"] != null:
		var r := _eval(_step["until"])
		if r.has("error"):
			var id = _step["id"]
			_set_paused(true)
			_step = {}
			_pace()
			return _err(id, "RUNTIME_ERROR", "--until: " + r["error"])
		if bool(r["value"]):
			_step["met"] = true
			finishing = true
	if finishing:
		return _finish_step()
	_inject_due()


# ---------------------------------------------------------------- 入力

const POINT_KINDS := ["click", "double_click", "long_press", "mouse_move", "scroll", "drag"]  # 末尾に _node を付けると、ノードのパスで指す
const PLAIN_KINDS := ["key", "action", "text", "touch", "touch_down", "touch_move", "touch_up", "swipe", "pinch", "joy_button", "joy_axis"]
const LONG_PRESS_FRAMES := 30   # long_press の既定の長さ（60fps で 0.5 秒）
const WHEEL_BUTTONS := {"up": MOUSE_BUTTON_WHEEL_UP, "down": MOUSE_BUTTON_WHEEL_DOWN, "left": MOUSE_BUTTON_WHEEL_LEFT, "right": MOUSE_BUTTON_WHEEL_RIGHT}

var _mouse_last: Dictionary = {}   # 送り先（0=ルート、それ以外は SubViewport の instance id）→ 直前のマウス位置（relative の計算用）
var _touch_last: Dictionary = {}   # "送り先:index" → 直前のタッチ位置


func _inject_due() -> void:
	var rest: Array = []
	for q in _queue:
		if int(q["at"]) <= _clock:
			_dispatch(q)
		else:
			rest.append(q)
	_queue = rest


# 1 つのイベントを送る。relative は、直前の位置との差で、送る時点に決める（--at で順序が入れ替わっても、実際に届いた順で正しい）
func _dispatch(q: Dictionary) -> void:
	var ev: InputEvent = q["ev"]
	var key := int(q.get("vp", 0))
	if _journal != null:
		_journal.on_event(self, q)
	if ev is InputEventMouseMotion:
		var mm := ev as InputEventMouseMotion
		var last: Vector2 = _mouse_last.get(key, mm.position)
		mm.relative = mm.position - last
		mm.screen_relative = mm.relative
		_mouse_last[key] = mm.position
	elif ev is InputEventMouseButton:
		_mouse_last[key] = (ev as InputEventMouseButton).position
	elif ev is InputEventScreenDrag:
		var sd := ev as InputEventScreenDrag
		var tk := "%d:%d" % [key, sd.index]
		var tl: Vector2 = _touch_last.get(tk, sd.position)
		sd.relative = sd.position - tl
		sd.screen_relative = sd.relative
		_touch_last[tk] = sd.position
	elif ev is InputEventScreenTouch:
		var st := ev as InputEventScreenTouch
		_touch_last["%d:%d" % [key, st.index]] = st.position
	if key == 0 and ev is InputEventGesture:
		# Input.parse_input_event にジェスチャを渡すと、ゲームの _input に 2 回届く（Godot 4.7 で確認）。ルートのビューポートに直接渡すと 1 回で届く
		get_tree().root.push_input(ev, false)
	elif key == 0:
		Input.parse_input_event(ev)
	else:
		var vp = instance_from_id(key)
		if vp is Viewport:
			(vp as Viewport).push_input(ev, true)


# まだ離していない入力（押しっぱなし）を、終了時にすべて離す。後始末が無いと、入力状態が残ってしまう。
func _release_pending_input() -> void:
	for q in _queue:
		var ev: InputEvent = q["ev"]
		var release := false
		if ev is InputEventKey or ev is InputEventAction or ev is InputEventMouseButton or ev is InputEventJoypadButton or ev is InputEventScreenTouch:
			release = not ev.pressed
		elif ev is InputEventJoypadMotion:
			release = is_zero_approx((ev as InputEventJoypadMotion).axis_value)
		if release:
			_dispatch(q)
	_queue = []


func _key_event(name: String, pressed: bool) -> InputEventKey:
	var code := OS.find_keycode_from_string(name)
	if code == KEY_NONE:
		return null
	var ev := InputEventKey.new()
	ev.keycode = code & KEY_CODE_MASK
	ev.physical_keycode = code & KEY_CODE_MASK
	ev.ctrl_pressed = (code & KEY_MASK_CTRL) != 0
	ev.shift_pressed = (code & KEY_MASK_SHIFT) != 0
	ev.alt_pressed = (code & KEY_MASK_ALT) != 0
	ev.meta_pressed = (code & KEY_MASK_META) != 0
	ev.pressed = pressed
	return ev


func _num(v: float) -> String:
	return str(int(v)) if v == floorf(v) else String.num(v, 2)


func _is_num(v) -> bool:
	return (typeof(v) == TYPE_FLOAT or typeof(v) == TYPE_INT) and is_finite(float(v))


func _in_err(code: String, msg: String, hint: String = "") -> Dictionary:
	return {"err": [code, msg, hint]}


func _warn_outside(pos: Vector2, label: String, space: String, warnings: Array) -> void:
	var wsz := Vector2(get_tree().root.size)
	if pos.x < 0.0 or pos.y < 0.0 or pos.x > wsz.x or pos.y > wsz.y:
		warnings.append("%s はウィンドウの外です（座標系=%s。ウィンドウ %dx%d、画面 %dx%d、画面→ウィンドウの倍率 %.4f）" % [label, space, int(wsz.x), int(wsz.y), int(get_tree().root.get_visible_rect().size.x), int(get_tree().root.get_visible_rect().size.y), get_tree().root.get_final_transform().get_scale().x])


# 画面（ビューポート）座標の「向き」を、ウィンドウ座標の向きに直す（平行移動は含めない）。space=window のときはそのまま
func _xf_vec(v: Vector2, space: String) -> Vector2:
	return v if space == "window" else get_tree().root.get_final_transform().basis_xform(v)


# 座標の指定 → 送る位置。既定は「画面（ビューポート）座標」。godra_state の座標と同じで、stretch の拡大を含めてウィンドウ座標へ直す。
# space=window のときだけ、渡した値をそのまま使う。
func _coord_point(spec: Dictionary, kx: String, ky: String, name: String, warnings: Array) -> Dictionary:
	if not _is_num(spec.get(kx)) or not _is_num(spec.get(ky)):
		return _in_err("BAD_ARGS", "%s には x,y の数値が必要です" % name)
	var p := Vector2(float(spec[kx]), float(spec[ky]))
	var space := str(spec.get("space", "viewport"))
	var label := "%s %s,%s" % [name, _num(p.x), _num(p.y)]
	var w := p if space == "window" else get_tree().root.get_final_transform() * p
	_warn_outside(w, label, space, warnings)
	return {"pos": w, "vp": 0, "label": label}


# ノードのパス → 送る位置（ノードの中心。いま計算する。--at で遅らせても、押す位置は送った時点のもの）。
# SubViewport の中のノードは、SubViewportContainer を通る座標（実際のユーザーの操作と同じ経路）に直す。
# 通れないとき（コンテナが無い・見えない・IGNORE など）は、SubViewport.push_input でローカル座標のまま直接送り、警告する。
func _node_point(path: String, name: String, warnings: Array) -> Dictionary:
	var cn := get_node_or_null(path)
	if cn == null:
		return _in_err("NODE_NOT_FOUND", "ノードが見つかりません: %s" % path, "godra find <pattern> で探せます")
	if not (cn is CanvasItem):
		return _in_err("NOT_CLICKABLE", "%s は Control / Node2D ではありません（%s）" % [path, cn.get_class()], "指したい Control のパスを指定してください")
	var root := get_tree().root
	var vp := cn.get_viewport()
	if vp != root and not (vp is SubViewport):
		return _in_err("NOT_IN_ROOT_VIEWPORT", "%s は %s の中にあります（ルートでも SubViewport でもありません）" % [path, vp.get_class() if vp != null else "ビューポート無し"], "Window の中のノードは未対応です。画面座標を調べて x,y で指してください")
	if not (cn as CanvasItem).is_visible_in_tree():
		return _in_err("NOT_VISIBLE", "%s は表示されていません（自分か親が visible=false）" % path, "押せる状態になってから、もう一度")
	var local_center := (cn as Control).size / 2.0 if cn is Control else Vector2.ZERO
	var cpos: Vector2 = (cn as CanvasItem).get_global_transform_with_canvas() * local_center
	var label := "%s %s（中心 %s,%s）" % [name, path, _num(cpos.x), _num(cpos.y)]
	if cn is BaseButton and (cn as BaseButton).disabled:
		warnings.append("%s は disabled です（押しても反応しません）" % path)
	elif cn is Control and (cn as Control).mouse_filter == Control.MOUSE_FILTER_IGNORE:
		warnings.append("%s は mouse_filter=IGNORE です（押しても届きません）" % path)
	if vp == root:
		var w := root.get_final_transform() * cpos
		_warn_outside(w, label, "viewport", warnings)
		return {"pos": w, "vp": 0, "label": label}
	var sv := vp as SubViewport
	if sv.gui_disable_input:
		return _in_err("VIEWPORT_INPUT_DISABLED", "%s の SubViewport（%s）は gui_disable_input=true で、入力を受け取りません" % [path, sv.name], "SubViewport の Disable Input を外してください")
	var cont := sv.get_parent() as SubViewportContainer
	var why := ""
	if cont != null:
		if cont.get_viewport() != root:
			why = "SubViewportContainer がルートのビューポートの外にあります（入れ子の SubViewport）"
		elif not cont.is_visible_in_tree():
			why = "SubViewportContainer が表示されていません"
		elif cont.mouse_filter == Control.MOUSE_FILTER_IGNORE:
			why = "SubViewportContainer が mouse_filter=IGNORE です"
		if why != "":
			# コンテナの子の SubViewport は、ホバー（Button の押下など）をルート側の通常のマウス位置で決めるので、push_input で直接送っても反応しない（Godot の仕様）
			return _in_err("SUBVIEWPORT_UNREACHABLE", "%s は SubViewport（%s）の中にあり、%s。実際のマウス操作でも届かない状態です" % [path, sv.name, why], "SubViewportContainer を表示して mouse_filter を STOP か PASS にするか、ルートの外にある場合はその外側のコンテナから順に操作してください")
		# コンテナ → SubViewport の変換は、stretch のとき 1/stretch_shrink。逆にたどる
		var shrink := float(cont.stretch_shrink) if cont.stretch else 1.0
		var clocal := cpos * shrink
		if not Rect2(Vector2.ZERO, cont.size).has_point(clocal):
			warnings.append("%s は SubViewportContainer の外にあります（コンテナ内の位置 %s,%s、コンテナ %dx%d）" % [path, _num(clocal.x), _num(clocal.y), int(cont.size.x), int(cont.size.y)])
		var w2 := root.get_final_transform() * (cont.get_global_transform_with_canvas() * clocal)
		_warn_outside(w2, label, "viewport", warnings)
		return {"pos": w2, "vp": 0, "label": label + "（SubViewportContainer 経由）"}
	# コンテナの無い SubViewport。ルートの入力は届かないので、SubViewport.push_input でローカル座標のまま直接送る
	warnings.append("%s は SubViewportContainer の無い SubViewport（%s）の中にあるので、SubViewport.push_input で直接送ります（Input の押下状態やルート側の UI には反映されません）" % [path, sv.name])
	if not Rect2(Vector2.ZERO, Vector2(sv.size)).has_point(cpos):
		warnings.append("%s は SubViewport の外にあります（位置 %s,%s、SubViewport %dx%d）" % [path, _num(cpos.x), _num(cpos.y), sv.size.x, sv.size.y])
	return {"pos": cpos, "vp": sv.get_instance_id(), "label": label + "（push_input）"}


func _ent(at: int, ev: InputEvent, vp: int = 0) -> Dictionary:
	return {"at": at, "ev": ev, "vp": vp}


func _mb(pos: Vector2, btn: int, pressed: bool, dbl: bool = false, factor: float = 1.0) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.position = pos
	e.global_position = pos
	e.button_index = btn
	e.pressed = pressed
	e.double_click = dbl
	e.factor = factor
	var is_wheel := btn >= MOUSE_BUTTON_WHEEL_UP and btn <= MOUSE_BUTTON_WHEEL_RIGHT
	e.button_mask = (1 << (btn - 1)) if (pressed and not is_wheel) else 0
	return e


func _mm(pos: Vector2, held_btn: int = 0) -> InputEventMouseMotion:
	var e := InputEventMouseMotion.new()
	e.position = pos
	e.global_position = pos
	e.button_mask = (1 << (held_btn - 1)) if held_btn > 0 else 0
	return e


func _touch(pos: Vector2, index: int, pressed: bool) -> InputEventScreenTouch:
	var e := InputEventScreenTouch.new()
	e.position = pos
	e.index = index
	e.pressed = pressed
	return e


func _drag_ev(pos: Vector2, index: int) -> InputEventScreenDrag:
	var e := InputEventScreenDrag.new()
	e.position = pos
	e.index = index
	return e


# 1 つの入力（spec）を、staged（{at, ev, vp}）に積む。失敗したら {"err": [code, message, hint]} を返す（成功は {}）
func _stage(spec: Dictionary, staged: Array, warnings: Array) -> Dictionary:
	var kind := str(spec.get("kind", ""))
	var is_node := kind.ends_with("_node")
	var bk := kind.trim_suffix("_node") if is_node else kind
	if not ((is_node and POINT_KINDS.has(bk)) or (not is_node and (POINT_KINDS.has(bk) or PLAIN_KINDS.has(bk)))):
		return _in_err("INPUT_UNKNOWN", "不明な入力の種類: %s" % kind, "key | action | text | click | double_click | long_press | mouse_move | drag | scroll（各 *_node あり）| touch | swipe | pinch | joy_button | joy_axis | seq")
	var at := _to_frames(spec.get("at"), 0)
	var hold := _to_frames(spec.get("hold"), LONG_PRESS_FRAMES if bk == "long_press" else 1)
	if at < 0 or hold < 0:
		return _in_err("NO_FIXED_FPS", "ms 指定には --fixed-fps が必要です", "--realtime を付けずに start してください")
	var base := _clock + at
	var btn := int(spec.get("button", 1))
	var steps := maxi(1, int(spec.get("steps", 8 if bk == "pinch" else 5)))
	var index := int(spec.get("index", 0))
	var device := int(spec.get("device", 0))
	var pt := {}
	var pt2 := {}
	if POINT_KINDS.has(bk):
		pt = _node_point(str(spec.get("path", "")), kind, warnings) if is_node else _coord_point(spec, "x", "y", kind, warnings)
		if pt.has("err"):
			return pt
		if bk == "drag":
			pt2 = _node_point(str(spec.get("path2", "")), kind, warnings) if is_node else _coord_point(spec, "x2", "y2", kind + " の終点", warnings)
			if pt2.has("err"):
				return pt2
			if int(pt2["vp"]) != int(pt["vp"]):
				return _in_err("DIFFERENT_VIEWPORTS", "drag の始点と終点が、別の SubViewport（または、ルートと SubViewport）にあります", "同じ Viewport の中のノード同士を指定してください")
	var vp: int = int(pt.get("vp", 0))
	match bk:
		"key":
			var down := _key_event(str(spec.get("key", "")), true)
			if down == null:
				return _in_err("KEY_UNKNOWN", "不明なキー: %s" % spec.get("key", ""), "例: Space, Enter, A, Ctrl+S, Left")
			staged.append(_ent(base, down))
			staged.append(_ent(base + hold, _key_event(str(spec.get("key", "")), false)))
		"action":
			var name := str(spec.get("action", ""))
			if not InputMap.has_action(name):
				return _in_err("ACTION_UNKNOWN", "不明なアクション: %s" % name, "InputMap にあるアクション名を指定してください")
			var a1 := InputEventAction.new()
			a1.action = name
			a1.pressed = true
			a1.strength = float(spec.get("strength", 1.0))
			var a2 := InputEventAction.new()
			a2.action = name
			a2.pressed = false
			staged.append(_ent(base, a1))
			staged.append(_ent(base + hold, a2))
		"text":
			var s := str(spec.get("text", ""))
			for i in s.length():
				var ch := s.substr(i, 1)
				var k := InputEventKey.new()
				k.unicode = ch.unicode_at(0)
				k.keycode = OS.find_keycode_from_string(ch) & KEY_CODE_MASK
				k.pressed = true
				var k2 := InputEventKey.new()
				k2.unicode = ch.unicode_at(0)
				k2.keycode = k.keycode
				k2.pressed = false
				staged.append(_ent(base + i * 2, k))
				staged.append(_ent(base + i * 2 + 1, k2))
		"click", "long_press":
			var p: Vector2 = pt["pos"]
			staged.append(_ent(base, _mm(p), vp))
			staged.append(_ent(base, _mb(p, btn, true), vp))
			staged.append(_ent(base + hold, _mb(p, btn, false), vp))
		"double_click":
			# 1 回目の press、release、（1 フレームあけて）2 回目の press（double_click=true）、release
			var p: Vector2 = pt["pos"]
			var t2 := base + hold + 1
			staged.append(_ent(base, _mm(p), vp))
			staged.append(_ent(base, _mb(p, btn, true), vp))
			staged.append(_ent(base + hold, _mb(p, btn, false), vp))
			staged.append(_ent(t2, _mb(p, btn, true, true), vp))
			staged.append(_ent(t2 + hold, _mb(p, btn, false), vp))
		"mouse_move":
			staged.append(_ent(base, _mm(pt["pos"]), vp))
		"scroll":
			var dir := str(spec.get("direction", ""))
			if not WHEEL_BUTTONS.has(dir):
				return _in_err("BAD_ARGS", "scroll の方向は up | down | left | right です（指定: %s）" % dir)
			var amount := float(spec.get("amount", 1.0))
			var p: Vector2 = pt["pos"]
			var wb: int = WHEEL_BUTTONS[dir]
			# 実機のホイールと同じく、press と release を同じフレームで送る。factor が、回した量
			staged.append(_ent(base, _mm(p), vp))
			staged.append(_ent(base, _mb(p, wb, true, false, amount), vp))
			staged.append(_ent(base, _mb(p, wb, false, false, amount), vp))
		"drag":
			var a: Vector2 = pt["pos"]
			var b: Vector2 = pt2["pos"]
			staged.append(_ent(base, _mm(a), vp))
			staged.append(_ent(base, _mb(a, btn, true), vp))
			for i in range(1, steps + 1):
				staged.append(_ent(base + i, _mm(a.lerp(b, float(i) / steps), btn), vp))
			staged.append(_ent(base + steps + hold, _mb(b, btn, false), vp))
		"touch", "touch_down", "touch_move", "touch_up", "swipe":
			var tp := _coord_point(spec, "x", "y", kind, warnings)
			if tp.has("err"):
				return tp
			var p: Vector2 = tp["pos"]
			match bk:
				"touch":
					staged.append(_ent(base, _touch(p, index, true)))
					staged.append(_ent(base + hold, _touch(p, index, false)))
				"touch_down":
					staged.append(_ent(base, _touch(p, index, true)))
				"touch_move":
					staged.append(_ent(base, _drag_ev(p, index)))
				"touch_up":
					staged.append(_ent(base, _touch(p, index, false)))
				"swipe":
					var tp2 := _coord_point(spec, "x2", "y2", kind + " の終点", warnings)
					if tp2.has("err"):
						return tp2
					var b2: Vector2 = tp2["pos"]
					staged.append(_ent(base, _touch(p, index, true)))
					for i in range(1, steps + 1):
						staged.append(_ent(base + i, _drag_ev(p.lerp(b2, float(i) / steps), index)))
					staged.append(_ent(base + steps + hold, _touch(b2, index, false)))
		"pinch":
			var pp := _coord_point(spec, "x", "y", kind, warnings)
			if pp.has("err"):
				return pp
			var c: Vector2 = pp["pos"]
			var space := str(spec.get("space", "viewport"))
			var d1 := float(spec.get("from", 0))
			var d2 := float(spec.get("to", 0))
			if not (d1 > 0.0 and d2 > 0.0):
				return _in_err("BAD_ARGS", "pinch の --from / --to は 0 より大きい距離（ピクセル）です")
			var mode := str(spec.get("mode", "both"))
			var ang := deg_to_rad(float(spec.get("angle", 0)))
			var dir2 := Vector2(cos(ang), sin(ang))
			var use_touch := mode != "gesture"
			var use_gesture := mode != "touches"
			if use_touch:
				staged.append(_ent(base, _touch(c - _xf_vec(dir2 * d1 / 2.0, space), 0, true)))
				staged.append(_ent(base, _touch(c + _xf_vec(dir2 * d1 / 2.0, space), 1, true)))
			var prev := d1
			for i in range(1, steps + 1):
				var d := lerpf(d1, d2, float(i) / steps)
				if use_touch:
					staged.append(_ent(base + i, _drag_ev(c - _xf_vec(dir2 * d / 2.0, space), 0)))
					staged.append(_ent(base + i, _drag_ev(c + _xf_vec(dir2 * d / 2.0, space), 1)))
				if use_gesture:
					var g := InputEventMagnifyGesture.new()
					g.position = c
					g.factor = d / prev
					staged.append(_ent(base + i, g))
				prev = d
			if use_touch:
				staged.append(_ent(base + steps + hold, _touch(c - _xf_vec(dir2 * d2 / 2.0, space), 0, false)))
				staged.append(_ent(base + steps + hold, _touch(c + _xf_vec(dir2 * d2 / 2.0, space), 1, false)))
		"joy_button":
			var jb := InputEventJoypadButton.new()
			jb.device = device
			jb.button_index = index
			jb.pressed = true
			jb.pressure = 1.0
			var jb2 := InputEventJoypadButton.new()
			jb2.device = device
			jb2.button_index = index
			jb2.pressed = false
			staged.append(_ent(base, jb))
			staged.append(_ent(base + hold, jb2))
		"joy_axis":
			var v := float(spec.get("value", 0))
			if not (v >= -1.0 and v <= 1.0):
				return _in_err("BAD_ARGS", "joy_axis の値は -1.0〜1.0 です（指定: %s）" % v)
			var jm := InputEventJoypadMotion.new()
			jm.device = device
			jm.axis = int(spec.get("axis", 0)) as JoyAxis
			jm.axis_value = v
			var jm2 := InputEventJoypadMotion.new()
			jm2.device = device
			jm2.axis = jm.axis
			jm2.axis_value = 0.0
			staged.append(_ent(base, jm))
			staged.append(_ent(base + hold, jm2))
	return {}


func _queue_input(id, args: Dictionary) -> void:
	var staged: Array = []
	var warnings: Array = []
	for spec in args.get("events", []):
		if typeof(spec) != TYPE_DICTIONARY:
			return _err(id, "BAD_ARGS", "events の各要素はオブジェクトです")
		var e := _stage(spec, staged, warnings)
		if e.has("err"):
			return _err(id, e["err"][0], e["err"][1], e["err"][2])
	var last := _clock
	for q in staged:
		last = maxi(last, int(q["at"]))
	_queue.append_array(staged)
	_send({"id": id, "ok": true, "result": {"queued": staged.size(), "frozen": get_tree().paused, "warnings": warnings, "span": last - _clock}})


# ---------------------------------------------------------------- スクリーンショット（GUI のみ）

# Control の矩形を、撮った画像のピクセルにする（godra crop と同じ変換: CanvasLayer / カメラ、stretch の拡大を含む）
func _image_rect(c: Control) -> Rect2i:
	var root := get_tree().root
	var to_image := root.get_stretch_transform() * root.global_canvas_transform * c.get_global_transform_with_canvas()
	var a := to_image * Rect2(Vector2.ZERO, c.size)
	var p0 := Vector2(snappedf(a.position.x, 0.01), snappedf(a.position.y, 0.01)).floor()
	var p1 := Vector2(snappedf(a.end.x, 0.01), snappedf(a.end.y, 0.01)).ceil()
	return Rect2i(Vector2i(p0), Vector2i(p1 - p0))


func _shot(id, args: Dictionary) -> void:
	if DisplayServer.get_name() == "headless":
		return _err(id, "WRONG_MODE", "headless では撮れません", "godra start --gui --restart")
	await RenderingServer.frame_post_draw
	var img := get_viewport().get_texture().get_image()
	var node_path := str(args.get("node", ""))
	if node_path != "":
		var n := get_tree().root.get_node_or_null(node_path)
		if n == null:
			return _err(id, "NODE_NOT_FOUND", "ノードが見つかりません: %s" % node_path)
		if not (n is Control):
			return _err(id, "NODE_NOT_SUPPORTED", "--node は Control のノードだけ対応しています: %s" % n.get_class())
		var r := _image_rect(n as Control).intersection(Rect2i(Vector2i.ZERO, img.get_size()))
		if r.size.x < 1 or r.size.y < 1:
			return _err(id, "NODE_OFFSCREEN", "ノードが画面の外にあります: %s" % node_path)
		img = img.get_region(r)
	var max_w := int(args.get("maxWidth", 0))
	if max_w > 0 and img.get_width() > max_w:
		img.resize(max_w, maxi(1, int(round(float(img.get_height()) * max_w / img.get_width()))), Image.INTERPOLATE_LANCZOS)
	var out := str(args.get("path", ""))
	var err := img.save_png(out)
	if err != OK:
		return _err(id, "SAVE_FAILED", "PNG を保存できません: %s（%d）" % [out, err])
	_send({"id": id, "ok": true, "result": {"path": out, "width": img.get_width(), "height": img.get_height()}})
