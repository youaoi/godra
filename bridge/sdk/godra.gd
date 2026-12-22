class_name Godra
extends RefCounted
# godra のゲーム側 SDK（このファイル 1 つ）。`godra init --sdk` で res://addons/godra/godra.gd にコピーします。
#   Godra.mark("checkpoint")            いつ・どのフレームで通ったかを記録する（godra marks で読む）
#   Godra.hook("give_coins", callable)  テスト用のフックを登録する（godra hook give_coins --arg 10）
# godra がゲームを動かしていないとき（普通の起動、書き出した本番ビルド）は、何もしません。
# mark / hook は、メインスレッドから呼んでください。

const META := "godra_sdk"
const MAX_MARKS := 10000


# /root/Godra に置くノード。godra call /root/Godra run --arg '"名前"' --arg '[引数…]' の受け口
class _Host extends Node:
	func run(hook_name: String, args: Array = []) -> Variant:
		var hooks: Dictionary = Engine.get_meta(META)["hooks"]
		var fn: Callable = hooks.get(hook_name, Callable())
		if not fn.is_valid():
			push_error("godra: フックがありません（または、登録したノードは消えています）: %s" % hook_name)
			return null
		return fn.callv(args)


# /root/Godra/marks/<名前>。式を評価しない wait_for --node / expect node でも、通過が分かる
class _Mark extends Node:
	var count := 0
	var frame := 0
	var clock := 0


# godra が動かしているときだけ true。本番の書き出し（template）は、機能タグ godra を付けたものだけ
static func active() -> bool:
	if OS.get_environment("GODRA_URL") == "":
		return false
	return not OS.has_feature("template") or OS.has_feature("godra")


static func _state() -> Dictionary:
	if not Engine.has_meta(META):
		var host := _Host.new()
		host.name = "Godra"
		host.process_mode = Node.PROCESS_MODE_ALWAYS
		var marks := Node.new()
		marks.name = "marks"
		host.add_child(marks)
		Engine.set_meta(META, {"marks": [], "counts": {}, "hooks": {}, "host": host, "dropped": 0})
		var tree := Engine.get_main_loop() as SceneTree
		if tree != null:
			# シーンの _ready の中からでも置けるように、フレームの終わりに足す
			tree.root.add_child.call_deferred(host)
	return Engine.get_meta(META)


static func mark(mark_name: String, data: Variant = null) -> void:
	if not active():
		return
	var s := _state()
	var clock := -1
	var tree := Engine.get_main_loop() as SceneTree
	var bridge := tree.root.get_node_or_null("GodraBridge") if tree != null else null
	if bridge != null:
		clock = int(bridge.get("_clock"))
	var entry := {"name": mark_name, "frame": Engine.get_process_frames(), "clock": clock, "ms": Time.get_ticks_msec(), "data": data}
	var list: Array = s["marks"]
	list.append(entry)
	if list.size() > MAX_MARKS:
		list.pop_front()
		s["dropped"] += 1
	s["counts"][mark_name] = int(s["counts"].get(mark_name, 0)) + 1
	var parent: Node = (s["host"] as Node).get_node("marks")
	var node_name := mark_name.validate_node_name()
	if node_name == "":
		return
	var n := parent.get_node_or_null(NodePath(node_name)) as _Mark
	if n == null:
		n = _Mark.new()
		n.name = node_name
		parent.add_child(n)
	n.count += 1
	n.frame = entry["frame"]
	n.clock = clock


static func count(mark_name: String) -> int:
	if not active() or not Engine.has_meta(META):
		return 0
	return int(Engine.get_meta(META)["counts"].get(mark_name, 0))


static func marked(mark_name: String) -> bool:
	return count(mark_name) > 0


static func hook(hook_name: String, fn: Callable) -> void:
	if not active():
		return
	_state()["hooks"][hook_name] = fn


static func unhook(hook_name: String) -> void:
	if active() and Engine.has_meta(META):
		Engine.get_meta(META)["hooks"].erase(hook_name)
