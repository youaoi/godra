extends RefCounted
# godra の拡張: 高水準マルチプレイヤー（SceneMultiplayer）への、遅延・欠落・切断の注入。
# ゲームの MultiplayerPeer をラッパーで包む。SceneMultiplayer は peer を差し替えると接続の一覧を捨てるので、接続が成立する前にだけ包む。

const COMMANDS := ["net_info", "net_set", "net_disconnect"]

var _b
var _cfg: Dictionary = {}     # マルチプレイヤーのパス（"" = 既定）→ 設定


# 中身（inner）の MultiplayerPeer を、遅らせながら中継する
class _Peer extends MultiplayerPeerExtension:
	var inner: MultiplayerPeer
	var cfg: Dictionary
	var b
	var inbox: Array = []      # 届いたが、まだ渡さないもの
	var ready_q: Array = []    # ゲームに渡せるもの
	var outbox: Array = []
	var last_at: Dictionary = {}   # 順序を保つ流れごとの、最後に渡す時刻
	var target := 0
	var channel := 0
	var mode := MultiplayerPeer.TRANSFER_MODE_RELIABLE
	var stats := {"in": 0, "out": 0, "dropped": 0}

	func wrap(p: MultiplayerPeer, c: Dictionary, bridge) -> void:
		inner = p
		cfg = c
		b = bridge
		channel = p.transfer_channel
		mode = p.transfer_mode
		p.peer_connected.connect(_on_connected)
		p.peer_disconnected.connect(_on_disconnected)

	func _on_connected(id: int) -> void:
		peer_connected.emit(id)

	func _on_disconnected(id: int) -> void:
		inbox = inbox.filter(func(e): return e["peer"] != id)
		ready_q = ready_q.filter(func(e): return e["peer"] != id)
		peer_disconnected.emit(id)

	func now() -> float:
		return b._clock * 1000.0 / b._fps if b._fps > 0 else float(Time.get_ticks_msec())

	# 渡す時刻を決めて積む。捨てるときは積まない
	func _push(q: Array, e: Dictionary, dir: String) -> void:
		var t := now()
		var delay := float(cfg["latency"])
		if float(cfg["jitter"]) > 0.0:
			delay += cfg["rng"].randf() * float(cfg["jitter"])
		var lost: bool = float(cfg["loss"]) > 0.0 and cfg["rng"].randf() < float(cfg["loss"])
		var reliable: bool = e["mode"] == MultiplayerPeer.TRANSFER_MODE_RELIABLE
		if not reliable and (lost or t < float(cfg["cut_until"])):
			stats["dropped"] += 1
			return
		if lost:
			delay += maxf(2.0 * float(cfg["latency"]), 50.0)   # 届く保証のある送り方では、失われたぶんは再送で遅れる
		e["t"] = t
		e["delay"] = delay
		e["key"] = "" if e["mode"] == MultiplayerPeer.TRANSFER_MODE_UNRELIABLE else "%s:%d:%d:%d" % [dir, e["peer"], e["ch"], e["mode"]]
		_schedule(e)
		q.append(e)

	func _schedule(e: Dictionary) -> void:
		var at := maxf(float(e["t"]), float(cfg["cut_until"])) + float(e["delay"])
		var key: String = e["key"]
		if key != "":
			at = maxf(at, float(last_at.get(key, 0.0)))
			last_at[key] = at
		e["at"] = at

	# 遮断を解いた（短くした）とき: 前の遮断の終わりを元にした時刻（期間なしなら INF）が残るので、待っているものを決め直す。
	# last_at も、待っているものだけから作り直す（順番は、積んだ順のまま）
	func reschedule() -> void:
		last_at.clear()
		for e in inbox + outbox:
			_schedule(e)

	func _take_due(q: Array) -> Array:
		var t := now()
		var due: Array = []
		var i := 0
		while i < q.size():
			if float(q[i]["at"]) <= t:
				due.append(q[i])
				q.remove_at(i)
			else:
				i += 1
		return due

	func _send_due() -> void:
		for e in _take_due(outbox):
			inner.set_target_peer(e["peer"])
			inner.transfer_channel = e["ch"]
			inner.transfer_mode = e["mode"]
			inner.put_packet(e["data"])
			stats["out"] += 1

	func _poll() -> void:
		if inner.get_connection_status() == MultiplayerPeer.CONNECTION_CONNECTED:
			_send_due()
		inner.poll()
		while inner.get_connection_status() != MultiplayerPeer.CONNECTION_DISCONNECTED and inner.get_available_packet_count() > 0:
			var e := {"peer": inner.get_packet_peer(), "ch": inner.get_packet_channel(), "mode": inner.get_packet_mode()}
			e["data"] = inner.get_packet()
			_push(inbox, e, "in")
		var due := _take_due(inbox)
		stats["in"] += due.size()
		ready_q.append_array(due)

	func _get_available_packet_count() -> int:
		return ready_q.size()

	func _get_packet_script() -> PackedByteArray:
		return ready_q.pop_front()["data"] if not ready_q.is_empty() else PackedByteArray()

	func _get_packet_peer() -> int:
		return ready_q[0]["peer"] if not ready_q.is_empty() else 0

	func _get_packet_channel() -> int:
		return ready_q[0]["ch"] if not ready_q.is_empty() else 0

	func _get_packet_mode() -> MultiplayerPeer.TransferMode:
		return ready_q[0]["mode"] if not ready_q.is_empty() else MultiplayerPeer.TRANSFER_MODE_RELIABLE

	func _put_packet_script(data: PackedByteArray) -> Error:
		if inner.get_connection_status() != MultiplayerPeer.CONNECTION_CONNECTED:
			return ERR_UNCONFIGURED
		_push(outbox, {"peer": target, "ch": channel, "mode": mode, "data": data}, "out")
		_send_due()   # 遅延が無ければ、その場で送る
		return OK

	func _get_max_packet_size() -> int:
		return 1 << 24

	func _set_target_peer(p: int) -> void:
		target = p

	func _set_transfer_channel(c: int) -> void:
		channel = c

	func _get_transfer_channel() -> int:
		return channel

	func _set_transfer_mode(m: MultiplayerPeer.TransferMode) -> void:
		mode = m

	func _get_transfer_mode() -> MultiplayerPeer.TransferMode:
		return mode

	func _is_server() -> bool:
		return inner.get_unique_id() == 1

	func _get_unique_id() -> int:
		return inner.get_unique_id()

	func _get_connection_status() -> MultiplayerPeer.ConnectionStatus:
		return inner.get_connection_status()

	func _is_server_relay_supported() -> bool:
		return inner.is_server_relay_supported()

	func _set_refuse_new_connections(v: bool) -> void:
		inner.refuse_new_connections = v

	func _is_refusing_new_connections() -> bool:
		return inner.refuse_new_connections

	func _close() -> void:
		inbox.clear()
		ready_q.clear()
		outbox.clear()
		inner.close()

	func _disconnect_peer(p: int, force: bool) -> void:
		inner.disconnect_peer(p, force)


func setup(b) -> void:
	_b = b
	b.get_tree().process_frame.connect(_scan_later)
	if OS.get_environment("GODRA_NET") == "1":
		_cfg[""] = _new_cfg()
		_scan_later()


func _new_cfg() -> Dictionary:
	var rng := RandomNumberGenerator.new()
	rng.seed = 1   # 欠落とゆらぎは、毎回同じになる
	return {"latency": 0.0, "jitter": 0.0, "loss": 0.0, "cut_until": 0.0, "rng": rng}


# ゲームがこのフレームで作った接続を、次の poll（次のフレームの先頭）より前に包む
func _scan_later() -> void:
	if not _cfg.is_empty():
		_scan.call_deferred()


func _scan() -> void:
	for path in _cfg:
		_wrap(str(path))


func _mp(path: String) -> MultiplayerAPI:
	return _b.get_tree().get_multiplayer(NodePath(path)) if path != "" else _b.get_tree().get_multiplayer()


# → "wrapped"（注入できる）| "waiting"（まだ接続していない）| "late"（接続が成立していて包めない）
func _wrap(path: String) -> String:
	var mp := _mp(path)
	var p := mp.multiplayer_peer if mp != null else null
	if p is _Peer:
		return "wrapped"
	if p == null or p is OfflineMultiplayerPeer or p.get_connection_status() == MultiplayerPeer.CONNECTION_DISCONNECTED:
		return "waiting"
	if mp.get_peers().size() > 0:
		return "late"
	var w := _Peer.new()
	w.wrap(p, _cfg[path], _b)
	mp.multiplayer_peer = w
	return "wrapped"


func handle(b, id, cmd: String, args: Dictionary) -> void:
	var path := str(args.get("path", ""))
	if path != "" and b.get_tree().root.get_node_or_null(path) == null:
		return b._err(id, "NODE_NOT_FOUND", "ノードが見つかりません: %s" % path, "SceneTree.set_multiplayer で割り当てたノードのパスを指定してください")
	match cmd:
		"net_info":
			b._send({"id": id, "ok": true, "result": _info(path)})
		"net_set":
			var fresh := not _cfg.has(path)
			if fresh:
				_cfg[path] = _new_cfg()
			if _wrap(path) == "late":
				if fresh:
					_cfg.erase(path)
				return b._err(id, "NET_TOO_LATE", "もう接続が成立しているので、注入できません（途中で差し替えると、接続の一覧が失われます）", "godra start --restart --net で起動するか、ゲームが接続する前に godra net set してください")
			var c: Dictionary = _cfg[path]
			c["rng"].seed = 1
			for k in ["latency", "jitter", "loss"]:
				if args.has(k):
					c[k] = float(args[k])
			if args.has("cutMs"):
				var ms := float(args["cutMs"])
				var t: float = b._clock * 1000.0 / b._fps if b._fps > 0 else float(Time.get_ticks_msec())
				var until := 0.0 if ms == 0.0 else (INF if ms < 0.0 else t + ms)
				var shorter: bool = until < float(c["cut_until"])
				c["cut_until"] = until
				var cut_mp := _mp(path)
				if shorter and cut_mp != null and cut_mp.multiplayer_peer is _Peer:
					(cut_mp.multiplayer_peer as _Peer).reschedule()
			b._send({"id": id, "ok": true, "result": _info(path)})
		"net_disconnect":
			var mp := _mp(path)
			var p := mp.multiplayer_peer if mp != null else null
			if p == null or p is OfflineMultiplayerPeer or p.get_connection_status() == MultiplayerPeer.CONNECTION_DISCONNECTED:
				return b._err(id, "NET_NOT_CONNECTED", "マルチプレイヤーの接続がありません")
			var peer := int(args.get("peer", 0))
			if peer != 0:
				if not Array(mp.get_peers()).has(peer):
					return b._err(id, "PEER_NOT_FOUND", "peer %d は接続していません" % peer, "接続中: %s" % str(Array(mp.get_peers())))
				p.disconnect_peer(peer)
			else:
				p.close()
			b._send({"id": id, "ok": true, "result": _info(path)})


const STATUS := ["disconnected", "connecting", "connected"]


func _info(path: String) -> Dictionary:
	var mp := _mp(path)
	var p := mp.multiplayer_peer if mp != null else null
	var out := {"path": path, "state": "off", "peer": "", "status": "disconnected", "id": 0, "peers": []}
	if p != null and not (p is OfflineMultiplayerPeer):
		var w := p as _Peer
		out["peer"] = w.inner.get_class() if w != null else p.get_class()
		out["status"] = STATUS[p.get_connection_status()]
		if p.get_connection_status() == MultiplayerPeer.CONNECTION_CONNECTED:
			out["id"] = mp.get_unique_id()
			out["peers"] = Array(mp.get_peers())
		if w != null:
			out["packets"] = w.stats.duplicate()
			out["packets"]["queued"] = w.inbox.size() + w.outbox.size()
	if _cfg.has(path):
		var c: Dictionary = _cfg[path]
		out["state"] = _wrap(path)
		out.merge({"latencyMs": c["latency"], "jitterMs": c["jitter"], "loss": c["loss"], "cut": float(c["cut_until"]) > (_b._clock * 1000.0 / _b._fps if _b._fps > 0 else float(Time.get_ticks_msec()))})
	return out
