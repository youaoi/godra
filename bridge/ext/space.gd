extends RefCounted
# godra の拡張「space」（読み取り専用の観測）: 3D ノードの位置・向き・大きさ・範囲（AABB）と、いまのカメラからの見え方。docs/features/space.md
# 計算は lib/space3d.gd（click_node などの 3D 対応と同じもの）。

const COMMANDS := ["space"]
const S3 := preload("../lib/space3d.gd")


func handle(b, id, _cmd: String, args: Dictionary) -> void:
	var tree: SceneTree = b.get_tree()
	var path := str(args.get("path", ""))
	var root: Node = tree.current_scene if path == "" else tree.root.get_node_or_null(path)
	if root == null:
		return b._err(id, "NODE_NOT_FOUND", "ノードが見つかりません: %s" % (path if path != "" else "(現在のシーン)"), "godra find <pattern> で探せます")
	var children := path == "" or bool(args.get("children", false))
	if not children and not (root is Node3D):
		return b._err(id, "NOT_NODE3D", "%s は Node3D ではありません（%s）" % [path, root.get_class()], "下にある 3D ノードを見るには --children")
	var within = null
	var w = args.get("region")
	if w is Array and w.size() == 6:
		within = AABB(Vector3(w[0], w[1], w[2]), Vector3(w[3], w[4], w[5]))
	var found: Array = []
	_find(root, b, children, str(args.get("type", "")), within, found)
	var max_n := int(args.get("max", 50))
	var nodes: Array = []
	for n in found.slice(0, max_n):
		nodes.append(_info(b, n))
	var all := S3.bounds(root)
	var notes: Array = []
	if tree.paused:
		notes.append("凍結中です。コライダーの位置は、直前の物理フレームの値です（godra step 1 で更新できます）")
	var cam := root.get_viewport().get_camera_3d()
	if cam == null:
		notes.append("有効な Camera3D が無いので、画面での位置（view）は出せません")
	b._send({"id": id, "ok": true, "result": {"root": str(root.get_path()), "frozen": tree.paused, "camera": _camera(cam), "bounds": _aabb(all["aabb"]), "bounds_from": all["from"], "bounds_nodes": all["count"],
		"nodes": nodes, "total": found.size(), "truncated": found.size() > max_n, "notes": notes}})


func _find(n: Node, skip: Node, children: bool, type: String, within, out: Array) -> void:
	if n == skip:
		return
	if n is Node3D and _is_type(n, type) and (within == null or _inside(n, within)):
		out.append(n)
	if children:
		for c in n.get_children():
			_find(c, skip, true, type, within, out)


func _is_type(n: Node, type: String) -> bool:
	if type == "" or n.is_class(type):
		return true
	var sc = n.get_script()
	while sc != null:
		if str(sc.get_global_name()) == type:
			return true
		sc = sc.get_base_script()
	return false


# 原点が中にあるか、自分のメッシュが領域に重なる
func _inside(n: Node3D, area: AABB) -> bool:
	if area.has_point(n.global_position):
		return true
	var a = S3.own_bounds(n)
	return a != null and area.intersects(a)


func _info(b, n: Node3D) -> Dictionary:
	var bd := S3.bounds(n)
	var basis := n.global_transform.basis
	var out := {"path": str(n.get_path()), "type": n.get_class(), "position": _v3(n.global_position), "rotation_deg": _v3(basis.get_euler() * (180.0 / PI)), "scale": _v3(basis.get_scale()),
		"visible": n.is_visible_in_tree(), "bounds": _aabb(bd["aabb"]), "bounds_from": bd["from"], "view": null}
	var v := S3.view(n, bd)
	if not v.is_empty() and v["camera"] != n:
		var by = S3.blocker(n, bd, v)
		var vp := n.get_viewport()
		out["view"] = {"viewport": null if vp == b.get_tree().root else str(vp.get_path()), "screen": null if v["screen"] == null else [_r(v["screen"].x, 0.01), _r(v["screen"].y, 0.01)], "in_view": v["in_view"], "touches_view": v["touches_view"], "behind": v["behind"],
			"distance": _r(v["distance"]), "turn_deg": [_r(v["turn"].x, 0.01), _r(v["turn"].y, 0.01)], "blocked_by": null if by == null else str(by.get_path())}
	return out


func _camera(c: Camera3D):
	if c == null:
		return null
	var t := c.get_camera_transform()
	return {"path": str(c.get_path()), "position": _v3(t.origin), "forward": _v3(-t.basis.z.normalized()), "projection": ["perspective", "orthogonal", "frustum"][c.projection],
		"fov": _r(c.fov) if c.projection == Camera3D.PROJECTION_PERSPECTIVE else null, "size": null if c.projection == Camera3D.PROJECTION_PERSPECTIVE else _r(c.size)}


func _aabb(a):
	return null if a == null else {"min": _v3(a.position), "max": _v3(a.end), "size": _v3(a.size), "center": _v3(a.get_center())}


func _v3(v: Vector3) -> Array:
	return [_r(v.x), _r(v.y), _r(v.z)]


# JSON に NaN / inf は書けないので、文字にする（壊れた変換も、そのまま見えるように）
func _r(x: float, unit := 0.0001):
	return snappedf(x, unit) + 0.0 if is_finite(x) else str(x)
