extends RefCounted
# godra 拡張「coverage」: 通ったシーンとスクリプトを、デバッガ経由で coverage の受け側へ知らせる。
# 関数の呼び出し回数は、エンジンのプロファイラが数える（src/core/testkit-debugger.js）。ここは何も数えない。
# `godra coverage` が GODRA_COVERAGE=1 と --remote-debug を付けて起動したときだけ働く。説明は docs/features/testkit.md。

const COMMANDS := []

var _b
var _sent := {}


func setup(b) -> void:
	if OS.get_environment("GODRA_COVERAGE") != "1" or not EngineDebugger.is_active():
		return
	_b = b
	b.get_tree().node_added.connect(_seen)
	_walk.call_deferred(b.get_tree().root)


func handle(b, id, _cmd: String, _args: Dictionary) -> void:
	b._err(id, "UNKNOWN_CMD", "coverage にコマンドはありません")


# 読み込みより前から居るノード（先に読まれた autoload など）も数える
func _walk(n: Node) -> void:
	_seen(n)
	for c in n.get_children():
		_walk(c)


func _seen(n: Node) -> void:
	if n == _b:
		return
	var sc = n.get_script()
	var scene := str(n.scene_file_path)
	var script := str(sc.resource_path) if sc != null else ""
	var key := scene + "|" + script
	if (scene == "" and script == "") or _sent.has(key):
		return
	_sent[key] = true
	EngineDebugger.send_message("godra:seen", [scene, script])
