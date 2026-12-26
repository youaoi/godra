extends Node
# godra のゲーム側ブリッジ。override.cfg の [autoload] から読み込まれる。
# class_name は付けない（symlink を消した後も、グローバルクラスのキャッシュを汚さないため）。lib/ の中も同じ（ゲーム側のクラス名と衝突しない）。
#
# 構成（責務ごとに、bridge/lib/ と bridge/ext/ に分けてある）:
#   bridge.gd（このファイル）… autoload のエントリ。WebSocket の接続（送受信・hello・ready）、毎フレームの進行（_process）、
#                              コマンドのディスパッチ（_handle）、拡張へ渡す共有の状態と窓口（下の「拡張の窓口」）。
#   lib/serialize.gd   値 → JSON の形（static）          lib/query.gd       state / find（static）
#   lib/evaluator.gd   式・コードの評価、exec            lib/stepper.gd     step の状態機械
#   lib/pairing.gd     つなぎ直しとペアリング（4401 など）  lib/egg_auth.gd   認証（チャレンジ応答 proto 2・loopback の proto 1）  lib/ext_loader.gd 拡張（ext/*.gd）の読み込みと自動登録（static）
#   lib/input_stage.gd 入力の組み立て（static）  lib/input_point.gd 座標の解決（static）  lib/input_events.gd イベントの部品（static）
#   lib/input_inject.gd 待ち行列からゲームへの送り出し    lib/shot.gd        スクリーンショット（static）
#   ext/*.gd           拡張（コマンドの自動登録。ext/ops.gd の部品は lib/ops/）
#
# 依存の向き: bridge.gd → lib/*.gd → lib/*.gd（部品どうし）。lib は bridge.gd も ext も preload しない。
#   lib が bridge.gd の状態に触るときは、bridge.gd が渡すノード（b。拡張の setup(b) と同じ約束）を通る。
#   lib の preload はすべて、lib 自身からの相対パス（"serialize.gd"）か、bridge.gd からの相対パス（"lib/…"）。書き出し後（.gd.remap / .gdc）も同じ。
#
# 状態の持ち主:
#   bridge.gd が持つ … 接続（_ws / _said_*）、時計（_clock / _it / _fps / _last_ran）、進行中の step（_step）、入力の待ち行列（_queue）、
#                      エラーのロガー（_cap）、拡張（_ext / _ext_cmds）、操作の記録（_journal）、停止の印（_at_break / _busy / _rearm …）。
#                      どれも拡張（ext/*.gd）が b._xxx の名前で読み書きするので、ここに置いたまま（名前を変えない）。
#   lib が持つ         … pairing: つなぎ直しの方針の状態（reconnect_at / wait_step / rejected / close_seen / first_try / opened_at）
#                        input_inject: 直前のマウス・タッチの位置（mouse_last / touch_last）
#                        ほかの lib は、状態を持たない（static か、b の状態だけを使う）。

const Serialize := preload("lib/serialize.gd")
const Query := preload("lib/query.gd")
const Evaluator := preload("lib/evaluator.gd")
const Stepper := preload("lib/stepper.gd")
const Pairing := preload("lib/pairing.gd")
const EggAuth := preload("lib/egg_auth.gd")
const ExtLoader := preload("lib/ext_loader.gd")
const InputStage := preload("lib/input_stage.gd")
const InputEvents := preload("lib/input_events.gd")
const InputInject := preload("lib/input_inject.gd")
const Shot := preload("lib/shot.gd")

# 公開（変えない）。supervisor（godra egg serve）が、認証に失敗した接続を閉じるときの WebSocket close コード。定義は lib/pairing.gd
const CLOSE_UNAUTHORIZED := Pairing.CLOSE_UNAUTHORIZED   # トークン違い・hello の形が不正 = ペアリングが無効。古いトークンで試し続けない
const CLOSE_HELLO_TIMEOUT := Pairing.CLOSE_HELLO_TIMEOUT # hello が間に合わなかった（一時的）
const CLOSE_TOO_MANY := Pairing.CLOSE_TOO_MANY           # 認証の失敗が続いて、拒否されている（一時的）
const RECONNECT_WAITS := Pairing.RECONNECT_WAITS
const ACCEPTED_AFTER_MS := Pairing.ACCEPTED_AFTER_MS

# 4401 で閉じられたとき（GODRA_KEEP_ALIVE=1）。自動の再接続は止まる。retry_pairing(url, token) で、新しい接続情報で再開する
signal pairing_rejected(code: int)
# サーバーが、トークンを知っている証明（welcome の proof）を返さなかった・合わなかった（偽のサーバーかもしれない）。
# 接続を閉じ、自動の再接続を止める。Engine のメタ godra_pair_state は "server_unverified"（4401 の "rejected" と区別する）。retry_pairing(url, token) で再開できる
signal server_unverified
# サーバーが proto 2（チャレンジ応答）に未対応のとき（loopback 以外では、トークンを送らずに閉じる。自動の再接続は続ける）。godra_pair_state は "server_unsupported"
signal server_unsupported

const PROTO := 2   # このブリッジが話せる最大の proto。2 = チャレンジ応答（トークンを送らない）。loopback だけ、proto 1 にフォールバックする（lib/egg_auth.gd）
# 分割の前から、ブリッジのノードの定数として見えていたもの（定義は lib 側）
const EXEC_HEADER_LINES := Evaluator.EXEC_HEADER_LINES
const BUILTIN_PROPS := Query.BUILTIN_PROPS
const POINT_KINDS := InputStage.POINT_KINDS
const PLAIN_KINDS := InputStage.PLAIN_KINDS
const LONG_PRESS_FRAMES := InputStage.LONG_PRESS_FRAMES
const WHEEL_BUTTONS := InputStage.WHEEL_BUTTONS

var _ws := WebSocketPeer.new()
var _said_hello := false
var _said_ready := false
var _hb_thread: Thread
var _hb_stop := false
var _cap := Evaluator.Cap.new()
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

# lib の部品（状態を持つもの）。それぞれ b = このノード を持つ
var _evaluator = Evaluator.new(self)
var _stepper = Stepper.new(self)
var _pairing = Pairing.new(self)
var _auth = EggAuth.new(self)
var _injector = InputInject.new(self)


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
	_pairing.connect_first(url)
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



# 拡張: bridge/ext/*.gd（読み込みと自動登録は lib/ext_loader.gd。拡張の約束もそちらに書いてある）。
# 読み込みはブリッジの起動時だけ（注入したファイルは hello のあとに外されるため）。
# 書き出し後は ext/*.gd が .gd.remap / .gdc になる。それを .gd の名前に戻して列挙する処理も、lib/ext_loader.gd にある
# （Egg の scripts/build-runner.sh が、この bridge.gd の中に ".remap" と GODRA_KEEP_ALIVE の文字があるかで、対応版かを見分けている）
func _load_ext() -> void:
	ExtLoader.load_all(self, (get_script() as Script).resource_path.get_base_dir() + "/ext")


func _exit_tree() -> void:
	# 外さないと、終了時のリーク検出（「残り」の数え上げ）に godra 自身のロガーが混ざる
	if _cap_added:
		_cap_added = false
		OS.remove_logger(_cap)
	_hb_stop = true
	_injector.release_pending_input()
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
	var text := JSON.stringify(msg)
	var err := _ws.send_text(text)
	if err != OK:
		push_error("godra: 応答を送れません（%d）" % err)
		# 大きすぎる応答（送信バッファ outbound_buffer_size を超える）は、黙って落とさず、小さなエラーで返す（呼び出し側が、タイムアウトまで待たされないように）
		if msg.has("id") and msg.get("ok", false) == true:
			_ws.send_text(JSON.stringify({"id": msg["id"], "ok": false, "error": {"code": "TOO_LARGE", "message": "応答が大きすぎて送れません（%d 文字）" % text.length(), "hint": "結果を小さくしてください（件数・範囲・画像の幅を絞る）"}}))


# 認証を 1 歩進める（hello を送る時機も、lib/egg_auth.gd が決める。bridge/ext/debug.gd も、これを呼ぶ）
func _say_hello() -> void:
	_auth.tick()


# 4401 で止まったあと、新しいペアリング情報（QR の URL とトークン）で再開する。公開メソッド（Egg のアプリが呼ぶ）。中身は lib/pairing.gd
func retry_pairing(url: String, token: String) -> void:
	_pairing.retry(url, token)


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
			_pairing.on_open()
			_say_hello()
			if not _said_ready and _auth.established() and Engine.get_process_frames() >= 1 and get_tree().current_scene != null:
				_said_ready = true
				_send({"ev": "ready", "scene": get_tree().current_scene.scene_file_path})
			while _ws.get_available_packet_count() > 0:
				var text := _ws.get_packet().get_string_from_utf8()
				if _auth.consume(text):
					continue  # challenge / welcome。認証が済むまで、サーバーからのコマンドは、ゲームへ渡さない
				_handle(text)
		WebSocketPeer.STATE_CLOSED:
			if OS.get_environment("GODRA_KEEP_ALIVE") == "1":
				_pairing.on_closed_frame()
			else:
				# supervisor が居なくなったら、孤児にならないよう自分も終わる
				get_tree().quit()
	if _journal != null:
		_journal.on_tick(self, completed)
	if _said_ready:
		_stepper.drive(completed)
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
			_send({"id": id, "ok": true, "result": Query.find(get_tree(), str(args.get("pattern", "")), str(args.get("type", "")), int(args.get("max", 20)))})
		"exec":
			var er: Dictionary = _evaluator.exec(str(args.get("code", "")))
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
			Shot.shot(self, id, args)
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


func _to_frames(d, default_f: int) -> int:
	if d == null:
		return default_f
	if d.has("f"):
		return int(d["f"])
	if _fps <= 0:
		return -1
	return maxi(1, int(round(float(d["ms"]) * _fps / 1000.0)))


# ---------------------------------------------------------------- 拡張の窓口
# 拡張（bridge/ext/*.gd）と SDK が b._xxx の名前で呼ぶ関数。名前と引数は変えない。中身は lib/ へ渡すだけ。

func _ser(v, depth: int):
	return Serialize.ser(v, depth)


func _state(args: Dictionary) -> Dictionary:
	return Query.state(get_tree(), args)


func _watched(groups: Array, fields: Array, max_n: int) -> Array:
	return Query.watched(get_tree(), groups, fields, max_n)


func _make_evaluator(code: String) -> Dictionary:
	return _evaluator.make_evaluator(code)


func _eval(obj) -> Dictionary:
	return _evaluator.eval(obj)


func _start_step(id, args: Dictionary) -> void:
	_stepper.start_step(id, args)


func _queue_input(id, args: Dictionary) -> void:
	InputStage.queue_input(self, id, args)


func _stage(spec: Dictionary, staged: Array, warnings: Array) -> Dictionary:
	return InputStage.stage(self, spec, staged, warnings)


# 待ち行列に積む前の上限の検査（積む経路は、必ず通す）。{"err": [...]} か {}
func _check_capacity(staged: Array) -> Dictionary:
	return InputStage.check_capacity(self, staged)


func _inject_due() -> void:
	_injector.inject_due()


func _dispatch(q: Dictionary) -> void:
	_injector.dispatch(q)


func _key_event(name: String, pressed: bool) -> InputEventKey:
	return InputEvents.key_event(name, pressed)
