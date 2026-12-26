extends RefCounted
# 3D の空間の計算: ノードの範囲（AABB）・狙う点・カメラから見た位置・手前で遮っているもの。状態を持たない（static だけ。何も変えない）。
# 呼び出し: lib/input_point.gd（*_node の 3D 対応）と ext/space.gd（godra space）。同じ関数を使うので、space の screen が、そのまま click_node の押す位置になる。

const RAY_MARGIN := 0.01


# そのノード自身の見た目の範囲（グローバル座標）。測れなければ null。
# 光源・プローブ・パーティクルは、AABB が見た目の大きさではない（影響範囲）ので、数えない
static func own_bounds(n: Node):
	if n is GridMap:
		var out = null
		var parts: Array = (n as GridMap).get_meshes()   # [Transform3D, Mesh, Transform3D, Mesh, …]（GridMap のローカル座標）
		for i in range(0, parts.size() - 1, 2):
			if parts[i + 1] is Mesh:
				out = _merge(out, (n as GridMap).global_transform * (parts[i] as Transform3D) * (parts[i + 1] as Mesh).get_aabb())
		return out
	if n is GeometryInstance3D and not (n is GPUParticles3D or n is CPUParticles3D):
		var a := (n as GeometryInstance3D).get_aabb()
		return null if a.size == Vector3.ZERO else (n as Node3D).global_transform * a
	return null


static func _collision_bounds(n: Node):
	if not (n is CollisionShape3D) or (n as CollisionShape3D).disabled:
		return null
	var shape := (n as CollisionShape3D).shape
	if shape == null or shape is WorldBoundaryShape3D or shape is SeparationRayShape3D:
		return null
	var a := shape.get_debug_mesh().get_aabb()
	return null if a.size == Vector3.ZERO else (n as Node3D).global_transform * a


static func _merge(a, c):
	if a == null:
		return c
	return a if c == null else (a as AABB).merge(c)


# ノードとその下をまとめた範囲。{aabb（無ければ null）, count, from: "mesh" | "collision" | "none"}。
# 見えているメッシュを合わせる。1 つも無ければ、当たり判定の形。別の Viewport の中（別の世界かもしれない）には入らない
static func bounds(root: Node) -> Dictionary:
	var only_visible := not (root is Node3D) or (root as Node3D).is_visible_in_tree()
	for from in ["mesh", "collision"]:
		var acc := {"aabb": null, "count": 0, "from": from}
		_collect(root, root, only_visible, acc)
		if acc["count"] > 0:
			return acc
	return {"aabb": null, "count": 0, "from": "none"}


static func _collect(n: Node, root: Node, only_visible: bool, acc: Dictionary) -> void:
	if n != root and n is Viewport:
		return
	if only_visible and n is Node3D and not (n as Node3D).visible and n != root:
		return
	var a = own_bounds(n) if acc["from"] == "mesh" else _collision_bounds(n)
	if a != null:
		acc["aabb"] = _merge(acc["aabb"], a)
		acc["count"] += 1
	for c in n.get_children():
		_collect(c, root, only_visible, acc)


# 狙う点: 範囲の中心。範囲が無ければ、ノードの原点
static func focus(n: Node3D, bd: Dictionary) -> Vector3:
	return n.global_position if bd["aabb"] == null else (bd["aabb"] as AABB).get_center()


# カメラから見た位置。カメラが無ければ {}。
#   screen: ビューポート座標（カメラの背後なら null）/ in_view: 狙う点が画面の中 / touches_view: 範囲の一部でも画面に入りうる
#   turn: カメラの正面から [右へ何度, 上へ何度]
static func view(n: Node3D, bd: Dictionary) -> Dictionary:
	var vp := n.get_viewport()
	var cam: Camera3D = vp.get_camera_3d() if vp != null else null
	if cam == null or not cam.is_inside_tree():
		return {}
	var p := focus(n, bd)
	var local := cam.get_camera_transform().affine_inverse() * p
	var behind := cam.is_position_behind(p)
	var screen = null if behind else cam.unproject_position(p)
	return {
		"camera": cam,
		"point": p,
		"screen": screen,
		"behind": behind,
		"in_view": not behind and cam.is_position_in_frustum(p) and vp.get_visible_rect().has_point(screen),
		"touches_view": _touches(cam, bd["aabb"]) if bd["aabb"] != null else cam.is_position_in_frustum(p),
		"distance": cam.get_camera_transform().origin.distance_to(p),
		"turn": Vector2(rad_to_deg(atan2(local.x, -local.z)), rad_to_deg(atan2(local.y, Vector2(local.x, local.z).length()))),
	}


# 視錐台のどれか 1 つの面の外側に、8 つの角がすべてあれば、見えない（それ以外は「入りうる」）
static func _touches(cam: Camera3D, a: AABB) -> bool:
	for plane in cam.get_frustum():
		var outside := true
		for i in 8:
			if not (plane as Plane).is_point_over(a.get_endpoint(i)):
				outside = false
				break
		if outside:
			return false
	return true


# カメラと狙う点の間にある、最初のコライダー。無ければ null。
# 自分・子孫・親のコライダーと、自分の範囲の中で当たったもの（隣に置いた当たり判定）は、遮るものに数えない。
# 物理のレイなので、コライダーの無い見た目だけの壁は分からない
static func blocker(n: Node3D, bd: Dictionary, v: Dictionary):
	if v.is_empty() or v["screen"] == null:
		return null
	var world := n.get_world_3d()
	if world == null or world.direct_space_state == null:
		return null
	var q := PhysicsRayQueryParameters3D.create((v["camera"] as Camera3D).project_ray_origin(v["screen"]), v["point"])
	var hit := world.direct_space_state.intersect_ray(q)
	if hit.is_empty() or not (hit["collider"] is Node):
		return null
	var c: Node = hit["collider"]
	if c == n or n.is_ancestor_of(c) or c.is_ancestor_of(n):
		return null
	if (hit["position"] as Vector3).distance_to(v["point"]) <= RAY_MARGIN or (bd["aabb"] != null and (bd["aabb"] as AABB).grow(RAY_MARGIN).has_point(hit["position"])):
		return null
	return c
