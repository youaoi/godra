extends RefCounted
# ノードの調べもの: state（シーンと、指定したノード・グループ・watch 対象の状態）と find（ノードの検索）。
# 状態を持たない（static だけ）。ツリーは引数で受け取る（bridge.gd の get_tree()）。値の変換は lib/serialize.gd。
# 呼び出し: bridge.gd の _handle（state / find）と、拡張が使う b._state / b._watched。

const Serialize := preload("serialize.gd")

const BUILTIN_PROPS := ["position", "global_position", "rotation", "scale", "visible", "text", "modulate", "z_index", "size", "disabled", "value"]


static func state(tree: SceneTree, args: Dictionary) -> Dictionary:
	var scene := tree.current_scene
	var out := {
		"scene": scene.scene_file_path if scene != null else "",
		"frames": Engine.get_process_frames(),
		"time": Time.get_ticks_msec() / 1000.0,
		"paused": tree.paused,
		"fps": Engine.get_frames_per_second(),
		"nodes": tree.get_node_count(),
		"headless": DisplayServer.get_name() == "headless",
	}
	var fields: Array = args.get("fields", [])
	var depth := int(args.get("depth", 1))
	var max_n := int(args.get("max", 40))
	var path := str(args.get("path", ""))
	var group := str(args.get("group", ""))
	if path != "":
		var n := tree.root.get_node_or_null(path)
		if n == null:
			return {"error": {"code": "NODE_NOT_FOUND", "message": "ノードが見つかりません: %s" % path, "hint": "godra find <pattern> で探せます"}}
		var budget := [max_n]
		out["node"] = node_info(n, fields, depth, budget)
	elif group != "":
		out["group"] = watched(tree, [group], fields, max_n)
	else:
		out["watched"] = watched(tree, ["godra_watch", "mcp_watch"], fields, max_n)
	return out


static func watched(tree: SceneTree, groups: Array, fields: Array, max_n: int) -> Array:
	var out: Array = []
	var seen := {}
	for g in groups:
		for n in tree.get_nodes_in_group(g):
			if seen.has(n) or out.size() >= max_n:
				continue
			seen[n] = true
			var entry := {"path": str(n.get_path()), "type": n.get_class()}
			if n.has_method("_godra_state"):
				entry["state"] = Serialize.ser(n._godra_state(), 0)
			elif n.has_method("_mcp_state"):
				entry["state"] = Serialize.ser(n._mcp_state(), 0)
			else:
				entry["state"] = props(n, fields)
			out.append(entry)
	return out


static func node_info(n: Node, fields: Array, depth: int, budget: Array) -> Dictionary:
	budget[0] -= 1
	var info := {"path": str(n.get_path()), "type": n.get_class(), "props": props(n, fields)}
	var sc = n.get_script()
	if sc != null and sc.get_global_name() != &"":
		info["class"] = str(sc.get_global_name())
	if depth > 0:
		var kids: Array = []
		for c in n.get_children():
			if budget[0] <= 0:
				break
			kids.append(node_info(c, fields, depth - 1, budget))
		info["children"] = kids
	else:
		info["child_count"] = n.get_child_count()
	return info


static func props(n: Node, fields: Array) -> Dictionary:
	var out := {}
	var names := {}
	for p in n.get_property_list():
		names[p["name"]] = p["usage"]
	if fields.size() > 0:
		for f in fields:
			if names.has(str(f)):
				out[str(f)] = Serialize.ser(n.get(str(f)), 0)
		return out
	for b in BUILTIN_PROPS:
		if names.has(b):
			out[b] = Serialize.ser(n.get(b), 0)
	for name in names:
		if (int(names[name]) & PROPERTY_USAGE_SCRIPT_VARIABLE) != 0 and not str(name).begins_with("_"):
			out[name] = Serialize.ser(n.get(name), 0)
	return out


static func find(tree: SceneTree, pattern: String, type: String, max_n: int) -> Dictionary:
	var out: Array = []
	var total := [0]
	walk(tree, tree.root, pattern, type, max_n, out, total)
	return {"matches": out, "total": total[0]}


static func walk(tree: SceneTree, n: Node, pattern: String, type: String, max_n: int, out: Array, total: Array) -> void:
	var ok := true
	if pattern != "" and not (str(n.name).match(pattern) or str(n.get_path()).match(pattern)):
		ok = false
	if ok and type != "":
		var sc = n.get_script()
		if not (n.is_class(type) or (sc != null and str(sc.get_global_name()) == type)):
			ok = false
	if ok and n != tree.root:
		total[0] += 1
		if out.size() < max_n:
			out.append({"path": str(n.get_path()), "type": n.get_class()})
	for c in n.get_children():
		walk(tree, c, pattern, type, max_n, out, total)
