extends Node
# m54 のフィクスチャ。デバッガで _ready の途中に止まったときと同じ状況を作る: ブリッジの _at_break を立て、_process が回らないまま、
# bridge/ext/debug.gd の _poll()（止まっている間、hub の知らせのたびに呼ばれる）を M54_POLL_MS の間、繰り返し呼ぶ。
# M54_POLL_MS が空なら、何もしない（通常のゲーム）。終わったら _at_break を戻す。

func _ready() -> void:
	var ms := int(OS.get_environment("M54_POLL_MS"))
	if ms <= 0:
		return
	var bridge: Node = get_node_or_null("/root/GodraBridge")
	if bridge == null or not bridge._ext_cmds.has("reload"):
		push_error("m54: ブリッジか debug 拡張がありません")
		return
	var dbg = bridge._ext_cmds["reload"]
	bridge._at_break = true
	var end := Time.get_ticks_msec() + ms
	while Time.get_ticks_msec() < end:
		dbg._poll()
		OS.delay_msec(20)
	bridge._at_break = false
