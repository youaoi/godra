extends Node
# net.gd が作る、サーバー側（S）とクライアント側（C）
var got: Array = []      # [フレーム, 内容]
var events: Array = []


@rpc("any_peer", "call_remote", "reliable")
func rel(v: int) -> void:
	got.append([get_parent().f, v])


@rpc("any_peer", "call_remote", "unreliable")
func unrel(v: int) -> void:
	got.append([get_parent().f, v])
