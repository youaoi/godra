extends RefCounted
# godra の拡張「開発体験」: プロジェクトのプラグイン、_godra_state() を持つノード、SDK の mark / hook の読み出し、シェル補完の候補。
# 説明は docs/features/dx.md。
# プラグインは任意コードなので、読み込むかどうかは CLI が決めて環境変数 GODRA_PLUGINS で渡す（--no-exec のセッションでは渡らない）。
# プラグインのコマンドは /root/GodraPlugins の run を通す（godra plugin call は、ops の call を使う。exec 扱いで、記録と再生に入る）。

const COMMANDS := ["dx_state", "dx_marks", "dx_complete", "plugin_list"]
const DIR := "res://godra_plugins"
const SDK_META := "godra_sdk"
const COMPLETE_LIMIT := 500

var _plugins: Dictionary = {}    # 名前 → {"obj", "path"}
var _errors: Array = []
var _runner: Node = null
var _set_up := false


class _Runner extends Node:
	var plugins: Dictionary
	func run(spec: String, args: Array = []) -> Variant:
		var i := spec.find(".")
		var p: Dictionary = plugins.get(spec.left(i), {})
		var cmds: Dictionary = p["obj"].godra_commands() if not p.is_empty() and p["obj"].has_method("godra_commands") else {}
		var fn: Variant = cmds.get(spec.substr(i + 1))
		if not (fn is Callable) or not (fn as Callable).is_valid():
			push_error("godra: プラグインのコマンドがありません: %s" % spec)
			return null
		return (fn as Callable).callv(args)


func setup(b) -> void:
	var raw := OS.get_environment("GODRA_PLUGINS")
	if raw == "":
		return
	var spec = JSON.parse_string(raw)
	if typeof(spec) != TYPE_DICTIONARY:
		return
	var paths: Array = []
	if bool(spec.get("dir", false)):
		var d := DirAccess.open(DIR)
		if d != null:
			var files := Array(d.get_files())
			files.sort()
			for fn in files:
				if str(fn).ends_with(".gd"):
					paths.append("%s/%s" % [DIR, fn])
	for p in spec.get("paths", []):
		if not paths.has(str(p)):
			paths.append(str(p))
	if paths.is_empty():
		return
	_runner = _Runner.new()
	_runner.name = "GodraPlugins"
	_runner.process_mode = Node.PROCESS_MODE_ALWAYS
	_runner.plugins = _plugins
	for path in paths:
		_load(path)
	b.get_tree().root.add_child.call_deferred(_runner)


func _load(path: String) -> void:
	var pname := path.get_file().get_basename()
	if _plugins.has(pname):
		_errors.append({"path": path, "message": "同じ名前のプラグインがあります: %s" % pname})
		return
	var sc = load(path) if ResourceLoader.exists(path) else null
	if not (sc is Script) or not (sc as Script).can_instantiate():
		_errors.append({"path": path, "message": "読み込めません（ファイルが無いか、スクリプトのエラーです。godra logs --errors）"})
		push_error("godra: プラグインを読み込めません: %s" % path)
		return
	var o = sc.new()
	if o is Node:
		o.name = pname
		_runner.add_child(o)
	_plugins[pname] = {"obj": o, "path": path}


# godra_setup(tree) は、シーンが用意できてから 1 回だけ呼ぶ
func on_frame(b, _completed: bool) -> void:
	if _set_up:
		return
	_set_up = true
	for name in _plugins:
		var o = _plugins[name]["obj"]
		if o.has_method("godra_setup"):
			o.godra_setup(b.get_tree())


func handle(b, id, cmd: String, args: Dictionary) -> void:
	var result: Dictionary = {}
	match cmd:
		"dx_state":
			result = _state(b, int(args.get("max", 40)))
		"dx_marks":
			result = _marks(b, str(args.get("name", "")), int(args.get("limit", 100)))
		"dx_complete":
			result = _complete(b, str(args.get("kind", "")), str(args.get("prefix", "")))
		"plugin_list":
			result = _list()
	b._send({"id": id, "ok": true, "result": result})


# _godra_state() を持つノード（どのグループでも）と、各プラグインの godra_state()
func _state(b, max_n: int) -> Dictionary:
	var nodes: Array = []
	var stack: Array = [b.get_tree().root]
	while not stack.is_empty() and nodes.size() < max_n:
		var n: Node = stack.pop_back()
		if n.has_method("_godra_state"):
			nodes.append({"path": str(n.get_path()), "type": n.get_class(), "state": b._ser(n._godra_state(), 0)})
		var kids := n.get_children()
		kids.reverse()
		stack.append_array(kids)
	var states := {}
	for name in _plugins:
		var o = _plugins[name]["obj"]
		if o.has_method("godra_state"):
			states[name] = b._ser(o.godra_state(), 0)
	return {"nodes": nodes, "plugins": states}


func _list() -> Dictionary:
	var out: Array = []
	for name in _plugins:
		var o = _plugins[name]["obj"]
		var cmds: Array = o.godra_commands().keys() if o.has_method("godra_commands") else []
		out.append({"name": name, "path": _plugins[name]["path"], "commands": cmds, "state": o.has_method("godra_state")})
	return {"plugins": out, "errors": _errors}


func _marks(b, mark_name: String, limit: int) -> Dictionary:
	var out := {"sdk": Engine.has_meta(SDK_META), "marks": [], "counts": {}, "hooks": [], "dropped": 0, "total": 0, "frozen": b.get_tree().paused}
	if not out["sdk"]:
		return out
	var s: Dictionary = Engine.get_meta(SDK_META)
	var hits: Array = []
	for m in s["marks"]:
		if mark_name == "" or m["name"] == mark_name:
			hits.append(m)
	out["total"] = hits.size()
	for m in hits.slice(maxi(0, hits.size() - limit)):
		out["marks"].append({"name": m["name"], "frame": m["frame"], "clock": m["clock"], "ms": m["ms"], "data": b._ser(m["data"], 0)})
	out["counts"] = s["counts"].duplicate()
	out["dropped"] = s["dropped"]
	for h in s["hooks"]:
		if (s["hooks"][h] as Callable).is_valid():
			out["hooks"].append(h)
	return out


func _complete(b, kind: String, prefix: String) -> Dictionary:
	var items: Array = []
	if kind == "action":
		for a in InputMap.get_actions():
			if str(a).begins_with(prefix):
				items.append(str(a))
	elif kind == "node":
		var stack: Array = [b.get_tree().root]
		while not stack.is_empty() and items.size() < COMPLETE_LIMIT:
			var n: Node = stack.pop_back()
			var path := str(n.get_path())
			if path.begins_with(prefix):
				items.append(path)
			# 前方一致しうる枝だけをたどる
			if path.begins_with(prefix) or prefix.begins_with(path + "/"):
				var kids := n.get_children()
				kids.reverse()
				stack.append_array(kids)
	return {"items": items}
