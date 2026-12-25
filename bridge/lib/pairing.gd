extends RefCounted
# supervisor（godra egg serve など）との接続の、つなぎ直しとペアリングの管理（GODRA_KEEP_ALIVE=1 のとき）。
# 持ち主: bridge.gd が 1 つ作る（Pairing.new(self)）。b は、そのブリッジのノード。
#   - この lib が持つ（ほかは触らない）: reconnect_at / wait_step / rejected / close_seen / first_try / opened_at
#   - bridge.gd の次のものを読み書きする: b._ws（つなぎ直すたびに作り替える）、b._said_hello / b._said_ready（つなぎ直したら false）、
#     b.pairing_rejected（4401 のとき emit）、b.server_unverified（サーバーの proof が合わないとき emit）、Engine のメタ godra_pair_state
#     （"rejected" = 4401、"server_unverified" = サーバーを確かめられなかった、"server_unsupported" = サーバーが proto 2 に未対応）
#   - 認証（challenge / hello / welcome）は lib/egg_auth.gd。ここは、その失敗のあと（閉じる・つなぎ直すか）の方針だけ
#   - WebSocket の送受信と hello / ready は bridge.gd のまま（ここは「閉じたあと、いつ・つなぎ直すか」の方針だけ）
# 4401 で止まったあとは、bridge.gd の公開メソッド retry_pairing(url, token) → retry() が再開する。

# supervisor が、認証に失敗した接続を閉じるときの WebSocket close コード
const CLOSE_UNAUTHORIZED := 4401   # トークン違い・hello の形が不正 = ペアリングが無効。古いトークンで試し続けない
const CLOSE_HELLO_TIMEOUT := 4408  # hello が間に合わなかった（一時的）
const CLOSE_TOO_MANY := 4429       # 認証の失敗が続いて、拒否されている（一時的。サーバー側の拒否は 1 分続く）
const RECONNECT_WAITS := [2.0, 5.0, 10.0, 30.0]  # つなぎ直すまでの待ち（秒）。4408 / 4429 のたびに、次の段へ（30 秒が上限）
const ACCEPTED_AFTER_MS := 1500    # 認証が確立してから（established）、この間、閉じられずに開いたままなら、受け入れられたとみなす

var b   # ブリッジのノード（bridge.gd）
var reconnect_at := 0         # GODRA_KEEP_ALIVE=1 のとき、つなぎ直す時刻（Time.get_ticks_msec()。実時間で数える。--fixed-fps でも秒は秒）
var wait_step := 0            # RECONNECT_WAITS の何段目か（4408 / 4429 で上がり、受け入れられるか、それ以外で閉じると 0 に戻る）
var rejected := false         # 4401 / server_unverified で止まっている（自動の再接続をしない）
var unverified := false       # サーバーを確かめられず（welcome の proof が合わない）止まっている。godra_pair_state は "server_unverified"（4401 の "rejected" と区別する）
var close_seen := true        # 今の接続の「閉じた」を、もう処理したか（接続を作るたびに false に戻す）
var first_try := true         # 最初の接続の失敗だけは、待たずにもう一度つなぐ（今までどおり）
var opened_at := -1           # 今の接続が開いた時刻（ms）。-1 は、まだ開いていない


func _init(owner) -> void:
	b = owner


# 最初の接続を張る（_enter_tree から）。以後、閉じたかどうかを close_seen で見る
func connect_first(url: String) -> void:
	close_seen = false
	b._ws.connect_to_url(url)


# 接続が開いている間、毎フレーム呼ばれる
func on_open() -> void:
	if opened_at < 0:
		opened_at = Time.get_ticks_msec()
		b._auth.begin()  # 開いた最初のフレーム: 認証（challenge を待つ）を最初から
	elif wait_step > 0 and b._auth.established() and Time.get_ticks_msec() - opened_at >= ACCEPTED_AFTER_MS:
		# 閉じられずに開き続けた、かつ認証が確立した（proto 2 は welcome を検証できた）= 受け入れられた。待ちを 2 秒に戻す。
		# 認証が通らないまま開いているだけ（サーバーが 5 秒で 4408 を返す）では戻さない。戻すと、間隔が伸びない（5 → 10 → 30 秒）
		wait_step = 0


# 接続が閉じている間、毎フレーム呼ばれる（GODRA_KEEP_ALIVE=1 のときだけ）
func on_closed_frame() -> void:
	# Egg（端末のアプリ）: 終わるとアプリごと落ちる。終わらずに、待ってつなぎ直す
	if not close_seen:
		close_seen = true
		_on_closed()
	if not rejected and Time.get_ticks_msec() >= reconnect_at:  # 4401 のあとは、retry_pairing が呼ばれるまで、つながない
		reconnect()


# GODRA_KEEP_ALIVE=1: supervisor が居ない・切れたときに、終わらずにつなぎ直す
func reconnect() -> void:
	b._ws = WebSocketPeer.new()
	b._ws.outbound_buffer_size = 16 * 1024 * 1024
	b._ws.inbound_buffer_size = 16 * 1024 * 1024
	b._said_hello = false
	b._said_ready = false
	opened_at = -1
	close_seen = false
	b._ws.connect_to_url(OS.get_environment("GODRA_URL"))


func _schedule_reconnect(seconds: float) -> void:
	reconnect_at = Time.get_ticks_msec() + int(seconds * 1000.0)


# 接続が閉じたとき（GODRA_KEEP_ALIVE=1 のときだけ）。close コードを見て、止めるか、待ちを伸ばすか、今までどおりにするかを決める。
# get_close_code() は、close フレームを受けたときだけコードが入る（回線切れ・つながらなかったときは -1）
func _on_closed() -> void:
	if unverified:
		return  # こちらから閉じた（サーバーを確かめられなかった）。つなぎ直さない。retry_pairing が呼ばれるまで待つ
	var code: int = b._ws.get_close_code()
	if code == CLOSE_UNAUTHORIZED:
		# ペアリングが無効（トークンが違う）。古いトークンで試し続けない。アプリが新しい接続情報を渡すまで待つ
		rejected = true
		wait_step = 0
		Engine.set_meta("godra_pair_state", "rejected")
		push_warning("godra: ペアリングが無効です（サーバーが %d で接続を閉じました）。自動の再接続を止めました。新しい QR・トークンで retry_pairing(url, token) を呼んでください" % code)
		b.pairing_rejected.emit(code)
		return
	if code == CLOSE_HELLO_TIMEOUT or code == CLOSE_TOO_MANY:
		# 一時的なもの。つなぎ直すが、間隔を伸ばす（2 → 5 → 10 → 30 秒）
		wait_step = mini(wait_step + 1, RECONNECT_WAITS.size() - 1)
		_schedule_reconnect(RECONNECT_WAITS[wait_step])
		return
	# それ以外（回線切れ・サーバーの停止など）は、今までどおり 2 秒ごと
	wait_step = 0
	if first_try and code == -1 and opened_at < 0:
		_schedule_reconnect(0.0)  # 最初の接続が通らなかったときは、待たずにもう一度つなぐ
	else:
		_schedule_reconnect(RECONNECT_WAITS[0])
	first_try = false


# サーバーが、トークンを知っている証明（welcome の proof）を返さなかった・合わなかった = 偽のサーバーかもしれない。
# 接続を閉じ、自動の再接続を止める（トークンの proof を、これ以上送らない）。retry_pairing(url, token) で再開できる。
# reason は、ログ用の固定の文（トークン・nonce・proof は入れない）
func server_unverified(reason: String) -> void:
	rejected = true
	unverified = true
	wait_step = 0
	Engine.set_meta("godra_pair_state", "server_unverified")
	push_warning("godra: サーバーを確かめられませんでした（%s）。偽のサーバーかもしれないので、接続を閉じて、自動の再接続を止めました。接続先が正しいか確かめて、retry_pairing(url, token) で再開してください" % reason)
	if b._ws.get_ready_state() != WebSocketPeer.STATE_CLOSED:
		b._ws.close()
	b.server_unverified.emit()


# サーバーが challenge を送ってこなかった（proto 2 に未対応）。loopback 以外では、トークンを送らずに閉じる。自動の再接続は続ける（サーバーが更新されれば、つながる）
func server_unsupported() -> void:
	var first := str(Engine.get_meta("godra_pair_state", "")) != "server_unsupported"
	Engine.set_meta("godra_pair_state", "server_unsupported")
	if first:
		push_warning("godra: サーバーが proto 2（チャレンジ応答）に未対応のようです。トークンは送らずに、接続を閉じました（loopback 以外では、トークンを平文で送りません）。サーバー（godra egg serve）を更新してください")
		b.server_unsupported.emit()
	if b._ws.get_ready_state() != WebSocketPeer.STATE_CLOSED:
		b._ws.close()


# 4401 で止まったあと、新しいペアリング情報（QR の URL とトークン）で再開する。GODRA_KEEP_ALIVE=1 のときだけ意味がある。
# GODRA_URL / GODRA_TOKEN を更新して、すぐにつなぎ直す（hello もこのトークンで送る）。godra_pair_state のメタは消す。
# 接続中（開いている）ときに呼んでも、いったん閉じて、新しい情報でつなぎ直す
func retry(url: String, token: String) -> void:
	if OS.get_environment("GODRA_KEEP_ALIVE") != "1":
		push_warning("godra: retry_pairing は GODRA_KEEP_ALIVE=1 のときだけ使えます")
		return
	OS.set_environment("GODRA_URL", url)
	OS.set_environment("GODRA_TOKEN", token)
	rejected = false
	unverified = false
	wait_step = 0
	first_try = false
	if Engine.has_meta("godra_pair_state"):
		Engine.remove_meta("godra_pair_state")
	if b._ws.get_ready_state() != WebSocketPeer.STATE_CLOSED:
		# 閉じ終わるのを待たない。回線の切り替え直後などの「半開」の TCP は、close フレームの返事が来ず、
		# STATE_CLOSED になるまで数十秒かかる。古い接続は閉じる合図だけ送って手放し、新しい接続を、すぐ作る
		b._ws.close()
		reconnect()
	else:
		close_seen = true  # 古い接続の閉じた結果は見ない（4401 を、また拾わない）
		_schedule_reconnect(0.0)
