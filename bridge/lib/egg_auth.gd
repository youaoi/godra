extends RefCounted
# supervisor（godra egg serve など）との認証: チャレンジ応答（proto 2）と、loopback だけの proto 1 へのフォールバック。
# 持ち主: bridge.gd が 1 つ作る（EggAuth.new(self)）。b は、そのブリッジのノード。
#   - この lib が持つ（ほかは触らない）: state / since / nonce / cnonce / expected
#   - bridge.gd の次のものを読み書きする: b._ws / b._said_hello（hello を送ったら true）/ b._send / b._pairing（失敗の処理）
#
# 流れ（接続が開くたびに、begin() から）:
#   1. サーバーが {"ev":"challenge","v":2,"nonce":"<16 バイトの乱数の hex>"} を送る（接続ごとに新しい値）。
#   2. こちらが cnonce（16 バイトの乱数の hex）を作り、hello を送る。トークンは載せない:
#        {"ev":"hello","proto":2,"cnonce":…,"proof":hex(HMAC-SHA256(トークン, "godra-egg/v2 client|"+nonce+"|"+cnonce)),"godot":…,"headless":…}
#   3. サーバーが {"ev":"welcome","proof":hex(HMAC-SHA256(トークン, "godra-egg/v2 server|"+nonce+"|"+cnonce))} を返す。
#      こちらは、これを定数時間で検証する（== で比べない）。合わなければ（来ない・形が違う・間違い）、サーバーはトークンを知らない = 偽のサーバー。
#      接続を閉じ、自動の再接続を止め、godra_pair_state を "server_unverified" にして、server_unverified を emit する（retry_pairing で再開）。
#   4. welcome を検証できるまで、サーバーからのコマンドは、実行しない（ready も送らない）。
#
# challenge が CHALLENGE_WAIT_MS 来ないとき（proto 2 に未対応のサーバー）:
#   - 接続先が loopback（127.x / ::1 / localhost）のときだけ、proto 1 の hello（トークン入り）で続ける。
#   - それ以外（LAN / Tailscale など）では、トークンを送らず、接続を閉じる。godra_pair_state は "server_unsupported"。自動の再接続は続ける。
#   proto 2 のブリッジが、challenge に応じない相手に、トークンを送る道は、この loopback だけ（ダウングレード耐性）。
#   godra start の Godot（GODRA_HB_PORT がある = 同じマシンの supervisor に 127.0.0.1 で逆接続する通常の経路）は、待たずに proto 1 で続ける。
#   環境変数 GODRA_EGG_PROTO2_ONLY=1 なら、loopback でも proto 1 に戻らない（厳しい側にだけ働く。検証にも使う）。

const LABEL_CLIENT := "godra-egg/v2 client|"
const LABEL_SERVER := "godra-egg/v2 server|"
const CHALLENGE_WAIT_MS := 2000   # challenge を待つ時間
const WELCOME_WAIT_MS := 5000     # hello を送ってから、welcome を待つ時間（サーバーの hello の期限と同じ）
const NONCE_HEX_LEN := 32         # 16 バイトの hex
const PROOF_HEX_LEN := 64         # HMAC-SHA256 の hex
const PROTO2 := 2
const PROTO1 := 1

enum { IDLE, WAIT_CHALLENGE, WAIT_WELCOME, VERIFIED, LEGACY, FAILED }

var b   # ブリッジのノード（bridge.gd）
var state := IDLE
var since := 0          # 今の待ちを始めた時刻（Time.get_ticks_msec()。実時間）
var nonce := ""
var cnonce := ""
var expected := ""      # welcome で、サーバーが返すはずの proof（hex）


func _init(owner) -> void:
	b = owner


# 接続が開いたとき（pairing.gd の on_open が、開いた最初のフレームで呼ぶ）。前の接続の状態は捨てる
func begin() -> void:
	nonce = ""
	cnonce = ""
	expected = ""
	since = Time.get_ticks_msec()
	state = WAIT_CHALLENGE
	if _local_session() and is_loopback_url(OS.get_environment("GODRA_URL")):
		state = LEGACY  # 同じマシンの supervisor（godra start）。challenge を待たず、今までどおり


# hello を送ってよい・送った状態か（ready を送ってよい）
func established() -> bool:
	return state == VERIFIED or state == LEGACY


# サーバーからのコマンドを、ゲームへ渡してよいか
func accepts_commands() -> bool:
	return established()


# 毎フレーム（接続が開いている間）。challenge の待ち・welcome の待ち・proto 1 の hello の送信
func tick() -> void:
	if state == IDLE:
		begin()
	var now := Time.get_ticks_msec()
	match state:
		WAIT_CHALLENGE:
			if now - since >= CHALLENGE_WAIT_MS:
				_no_challenge()
		WAIT_WELCOME:
			if now - since >= WELCOME_WAIT_MS:
				_unverified("welcome が来ません")
		LEGACY:
			if not b._said_hello:
				_send_hello_v1()


# サーバーからの 1 通を、認証の途中なら、ここで処理する。true なら、ゲーム側（_handle）へ渡さない
func consume(text: String) -> bool:
	match state:
		VERIFIED, LEGACY:
			return false
		WAIT_CHALLENGE:
			var msg = JSON.parse_string(text)
			if typeof(msg) == TYPE_DICTIONARY and str(msg.get("ev", "")) == "challenge":
				_on_challenge(msg)
			return true  # challenge 以外は、認証の前なので捨てる
		WAIT_WELCOME:
			var msg = JSON.parse_string(text)
			if typeof(msg) == TYPE_DICTIONARY and str(msg.get("ev", "")) == "welcome" and typeof(msg.get("proof")) == TYPE_STRING and ct_equal(str(msg["proof"]), expected):
				state = VERIFIED
				if str(Engine.get_meta("godra_pair_state", "")) == "server_unsupported":
					Engine.remove_meta("godra_pair_state")
			else:
				_unverified("サーバーの proof が合いません")
			return true
		_:
			return true  # FAILED / IDLE: 何も渡さない


func _on_challenge(msg: Dictionary) -> void:
	var n = msg.get("nonce")
	if typeof(msg.get("v")) not in [TYPE_INT, TYPE_FLOAT] or int(msg["v"]) != PROTO2 or typeof(n) != TYPE_STRING or not _is_hex(n, NONCE_HEX_LEN):
		_unverified("challenge の形が不正です")
		return
	var token := OS.get_environment("GODRA_TOKEN")
	if token == "":
		_unverified("トークンがありません")
		return
	nonce = n
	cnonce = Crypto.new().generate_random_bytes(16).hex_encode()
	expected = proof(token, LABEL_SERVER, nonce, cnonce)
	b._send({"ev": "hello", "proto": PROTO2, "cnonce": cnonce, "proof": proof(token, LABEL_CLIENT, nonce, cnonce),
		"godot": Engine.get_version_info()["string"],
		"headless": DisplayServer.get_name() == "headless"})
	b._said_hello = true
	since = Time.get_ticks_msec()
	state = WAIT_WELCOME


# challenge が来なかった
func _no_challenge() -> void:
	if OS.get_environment("GODRA_EGG_PROTO2_ONLY") != "1" and is_loopback_url(OS.get_environment("GODRA_URL")):
		state = LEGACY
		_send_hello_v1()
		return
	# loopback 以外: トークンを送らない。つなぎ直しは続ける（サーバーが更新されれば、つながる）
	state = FAILED
	b._pairing.server_unsupported()


# proto 1 の hello（トークン入り）。loopback のときだけ、ここへ来る
func _send_hello_v1() -> void:
	b._said_hello = true
	b._send({"ev": "hello", "token": OS.get_environment("GODRA_TOKEN"), "proto": PROTO1,
		"godot": Engine.get_version_info()["string"],
		"headless": DisplayServer.get_name() == "headless"})


func _unverified(reason: String) -> void:
	state = FAILED
	b._pairing.server_unverified(reason)


# 同じマシンの supervisor（godra start）が起動した Godot か。通常の経路は GODRA_HB_PORT（心拍の UDP）を持つ
func _local_session() -> bool:
	return OS.get_environment("GODRA_HB_PORT") != "" and OS.get_environment("GODRA_EGG_PROTO2_ONLY") != "1"


# ---------------------------------------------------------------- 部品（static）

# HMAC-SHA256(key = トークンの UTF-8 バイト列, msg = label + nonce + "|" + cnonce) の hex
static func proof(token: String, label: String, nonce_hex: String, cnonce_hex: String) -> String:
	var msg := (label + nonce_hex + "|" + cnonce_hex).to_utf8_buffer()
	return Crypto.new().hmac_digest(HashingContext.HASH_SHA256, token.to_utf8_buffer(), msg).hex_encode()


# 定数時間の比較（手書きの XOR の集計。途中で抜けない）。長さが違うことは、秘密ではない（proof は固定長）ので、先に落とす
static func ct_equal(a: String, c: String) -> bool:
	var x := a.to_utf8_buffer()
	var y := c.to_utf8_buffer()
	if x.size() != y.size():
		return false
	var diff := 0
	for i in x.size():
		diff |= x[i] ^ y[i]
	return diff == 0


static func _is_hex(s: String, length: int) -> bool:
	if s.length() != length:
		return false
	for i in s.length():
		var c := s.unicode_at(i)
		if not ((c >= 48 and c <= 57) or (c >= 97 and c <= 102)):
			return false
	return true


# ws:// / wss:// の URL の接続先が loopback か（localhost / ::1 / 127.x.x.x）。ユーザー情報・ポート・パスは読み飛ばす。読めなければ false（安全側）
static func is_loopback_url(url: String) -> bool:
	var rest := url.strip_edges()
	var scheme := rest.find("://")
	if scheme < 0:
		return false
	rest = rest.substr(scheme + 3)
	for stop in ["/", "?", "#"]:
		var i := rest.find(stop)
		if i >= 0:
			rest = rest.substr(0, i)
	var at := rest.rfind("@")
	if at >= 0:
		rest = rest.substr(at + 1)
	var host := rest
	if rest.begins_with("["):
		var close := rest.find("]")
		if close < 0:
			return false
		host = rest.substr(1, close - 1)
	else:
		var colon := rest.rfind(":")
		if colon >= 0:
			host = rest.substr(0, colon)
	host = host.to_lower()
	if host == "localhost" or host == "::1":
		return true
	var parts := host.split(".")
	if parts.size() != 4 or parts[0] != "127":
		return false
	for p in parts:
		if p == "" or not p.is_valid_int() or int(p) < 0 or int(p) > 255 or p.length() > 3:
			return false
	return true
