extends Node
# 1 つのプロセスの中で、サーバーとクライアントを別々の SceneMultiplayer で動かす
var f := 0


func _ready() -> void:
	for n in ["S", "C"]:
		var x = preload("res://side.gd").new()
		x.name = n
		add_child(x)
		get_tree().set_multiplayer(SceneMultiplayer.new(), x.get_path())
		x.multiplayer.peer_connected.connect(func(_i): x.events.append("peer_connected"))
		x.multiplayer.peer_disconnected.connect(func(_i): x.events.append("peer_disconnected"))
		x.multiplayer.server_disconnected.connect(func(): x.events.append("server_disconnected"))


# テストから、準備ができてから呼ぶ。空いているポートを選んで返す
func open() -> int:
	var s := ENetMultiplayerPeer.new()
	var port := 0
	for i in 50:
		port = 20000 + randi() % 20000
		if s.create_server(port) == OK:
			break
	$S.multiplayer.multiplayer_peer = s
	var c := ENetMultiplayerPeer.new()
	c.create_client("127.0.0.1", port)
	$C.multiplayer.multiplayer_peer = c
	return port


func send(kind: String, n: int) -> int:
	for i in n:
		$C.rpc_id(1, kind, i)
	return f


func _process(_d: float) -> void:
	f += 1
