extends RefCounted
# 3D の空間の計算: ノードの範囲（AABB）・狙う点・カメラから見た位置・手前で遮っているもの。状態を持たない（static だけ。何も変えない）。
# 呼び出し: lib/input_point.gd（*_node の 3D 対応）と ext/space.gd（godra space）。同じ関数を使うので、space の screen が、そのまま click_node の押す位置になる。

const RAY_MARGIN := 0.01
const MAX_VISIT := 50000   # 1 回の探索で見るノードの数の上限（超えたら打ち切って、truncated で知らせる）
const MAX_RAYS := 200      # 1 回の space で撃つレイの数の上限（超えた分は blocked_by を調べない）


# そのノード自身の見た目の範囲（グローバル座標）。測れなければ null。
# 光源・プローブ・パーティクルは、AABB が見た目の大きさではない（影響範囲）ので、数えない
static func own_bounds(n: Node):
	if n is GridMap:
		var out = null
		var parts: Array = (n as GridMap).get_meshes()   # [Transform3D, Mesh, Transform3D, Mesh, …]（GridMap のローカル座標）
		for i in range(0, parts.size() - 1, 2):
			if parts[i + 1] is Mesh:
				var ma := (parts[i + 1] as Mesh).get_aabb()
				if ma.size != Vector3.ZERO:   # 空のメッシュ（面が無い）は、原点に点を 1 つ足してしまうので数えない
					out = _merge(out, _finite((n as GridMap).global_transform * (parts[i] as Transform3D) * ma))
		return out
	if n is GeometryInstance3D and not (n is GPUParticles3D or n is CPUParticles3D):
		var a := (n as GeometryInstance3D).get_aabb()
		return null if a.size == Vector3.ZERO else _finite((n as Node3D).global_transform * a)
	return null


# 範囲が有限でなければ（位置・スケールが NaN / inf のノード）null。親や root の集計に混ぜると、健全なノードの範囲まで壊れる（AABB.merge は NaN を伝える）
static func _finite(a):
	if a == null:
		return null
	var b := a as AABB
	return b if b.position.is_finite() and b.size.is_finite() and b.end.is_finite() else null


static func _collision_bounds(n: Node):
	if not (n is CollisionShape3D) or (n as CollisionShape3D).disabled:
		return null
	var shape := (n as CollisionShape3D).shape
	if shape == null or shape is WorldBoundaryShape3D or shape is SeparationRayShape3D:
		return null
	var a = _shape_aabb(shape)
	return null if a == null or (a as AABB).size == Vector3.ZERO else _finite((n as Node3D).global_transform * (a as AABB))


# 形のローカルの範囲。単純な形は寸法から計算する（get_debug_mesh() は、呼ぶとデバッグ用のメッシュを作って持ち続けるので、普段使わないゲームに残したくない）。
# それ以外の形だけ get_debug_mesh() を使う。作れなければ null
static func _shape_aabb(shape: Shape3D):
	if shape is BoxShape3D:
		var sz := (shape as BoxShape3D).size
		return AABB(-sz / 2.0, sz)
	if shape is SphereShape3D:
		var r := (shape as SphereShape3D).radius
		return AABB(Vector3(-r, -r, -r), Vector3(2.0 * r, 2.0 * r, 2.0 * r))
	if shape is CapsuleShape3D:
		var r := (shape as CapsuleShape3D).radius
		var h := maxf((shape as CapsuleShape3D).height, 2.0 * r)
		return AABB(Vector3(-r, -h / 2.0, -r), Vector3(2.0 * r, h, 2.0 * r))
	if shape is CylinderShape3D:
		var r := (shape as CylinderShape3D).radius
		var h := (shape as CylinderShape3D).height
		return AABB(Vector3(-r, -h / 2.0, -r), Vector3(2.0 * r, h, 2.0 * r))
	var dm := shape.get_debug_mesh()
	return null if dm == null else dm.get_aabb()


static func _merge(a, c):
	if a == null:
		return c
	return a if c == null else (a as AABB).merge(c)


# ノードとその下をまとめた範囲。{aabb（無ければ null）, count, from: "mesh" | "collision" | "none"}。
# 見えているメッシュを合わせる。1 つも無ければ、当たり判定の形。別の Viewport の中（別の世界かもしれない）には入らない
static func bounds(root: Node) -> Dictionary:
	return bounds_of(scan(root), 0)


# 木を 1 回だけ走る（反復。再帰しないので深い木でも落ちない）。ノードごとに配下を走り直さず、子の集計を親に足していくので、全体で O(ノード数)。
# 見るのは MAX_VISIT ノードまで（超えたら truncated）。skip は、入らないノード（ブリッジ自身）
# 戻り: {nodes（先行順。0 が root）, parent（親の添字）, own（そのノード自身のメッシュの範囲。測れなければ null）, agg, truncated}
#   agg[i] = [見えているものだけのメッシュ（範囲, 数）, 当たり判定（範囲, 数）, 非表示も含めたメッシュ, 当たり判定] を平らに並べた 8 要素
static func scan(root: Node, skip: Node = null, limit := MAX_VISIT) -> Dictionary:
	var nodes: Array = []
	var parent := PackedInt32Array()
	var stack_n: Array = [root]
	var stack_p := PackedInt32Array([-1])
	var truncated := false
	while not stack_n.is_empty():
		var n: Node = stack_n.pop_back()
		var p: int = stack_p[stack_p.size() - 1]
		stack_p.resize(stack_p.size() - 1)
		if n == skip and p != -1:
			continue
		if nodes.size() >= limit:
			truncated = true
			break
		var idx := nodes.size()
		nodes.append(n)
		parent.append(p)
		var cs := n.get_children()
		for i in range(cs.size() - 1, -1, -1):
			stack_n.append(cs[i])
			stack_p.append(idx)
	var own: Array = []
	var agg: Array = []
	own.resize(nodes.size())
	agg.resize(nodes.size())
	for i in nodes.size():
		var m = own_bounds(nodes[i])
		var c = _collision_bounds(nodes[i])
		own[i] = m
		agg[i] = [m, 0 if m == null else 1, c, 0 if c == null else 1, m, 0 if m == null else 1, c, 0 if c == null else 1]
	# 子から親へ。先行順の逆に回せば、子孫がすべて先に集計される。別の Viewport は、親の範囲に入れない。非表示は、「見えているものだけ」から外す
	for i in range(nodes.size() - 1, 0, -1):
		var n: Node = nodes[i]
		if n is Viewport:
			continue
		var a: Array = agg[i]
		var pa: Array = agg[parent[i]]
		var visible_ok: bool = not (n is Node3D) or (n as Node3D).visible
		for k in [4, 6] + ([0, 2] if visible_ok else []):
			pa[k] = _merge(pa[k], a[k])
			pa[k + 1] += a[k + 1]
	return {"nodes": nodes, "parent": parent, "own": own, "agg": agg, "truncated": truncated}


# scan の i 番目のノードの範囲（bounds と同じ形）
static func bounds_of(sc: Dictionary, i: int) -> Dictionary:
	var n: Node = sc["nodes"][i]
	var a: Array = sc["agg"][i]
	var o := 0 if (not (n is Node3D) or (n as Node3D).is_visible_in_tree()) else 4
	if a[o + 1] > 0:
		return {"aabb": a[o], "count": a[o + 1], "from": "mesh"}
	if a[o + 3] > 0:
		return {"aabb": a[o + 2], "count": a[o + 3], "from": "collision"}
	return {"aabb": null, "count": 0, "from": "none"}


# 狙う点: 範囲の中心。範囲が無ければ、ノードの原点
static func focus(n: Node3D, bd: Dictionary) -> Vector3:
	return n.global_position if bd["aabb"] == null else (bd["aabb"] as AABB).get_center()


# カメラの変換が使えるか（NaN・inf でなく、つぶれていない）。使えないと、画面への写像がすべて壊れる
static func camera_ok(cam: Camera3D) -> bool:
	var t := cam.get_camera_transform()
	return t.origin.is_finite() and t.basis.x.is_finite() and t.basis.y.is_finite() and t.basis.z.is_finite() and absf(t.basis.determinant()) > 1e-9


# カメラから見た位置。カメラが無い・変換が壊れていれば {}。
#   screen: ビューポート座標（カメラの背後・座標が壊れていれば null）/ in_view: 狙う点が画面の中 / touches_view: 範囲の一部でも画面に入りうる
#   turn: カメラの正面から [右へ何度, 上へ何度]
# 対象の位置か範囲が NaN・inf のときは、見えない扱い（screen null・in_view false・touches_view false。distance と turn は nan）
static func view(n: Node3D, bd: Dictionary) -> Dictionary:
	var vp := n.get_viewport()
	var cam: Camera3D = vp.get_camera_3d() if vp != null else null
	if cam == null or not cam.is_inside_tree() or not camera_ok(cam):
		return {}
	var p := focus(n, bd)
	if not p.is_finite():
		return {"camera": cam, "point": p, "screen": null, "behind": false, "in_view": false, "touches_view": false, "distance": NAN, "turn": Vector2(NAN, NAN)}
	var local := cam.get_camera_transform().affine_inverse() * p
	var behind := cam.is_position_behind(p)
	var screen = null
	if not behind:
		var sp := cam.unproject_position(p)
		if sp.is_finite():
			screen = sp
	return {
		"camera": cam,
		"point": p,
		"screen": screen,
		"behind": behind,
		"in_view": screen != null and cam.is_position_in_frustum(p) and vp.get_visible_rect().has_point(screen),
		"touches_view": _touches(cam, bd["aabb"]) if bd["aabb"] != null else (screen != null and cam.is_position_in_frustum(p)),
		"distance": cam.get_camera_transform().origin.distance_to(p),
		"turn": Vector2(rad_to_deg(atan2(local.x, -local.z)), rad_to_deg(atan2(local.y, Vector2(local.x, local.z).length()))),
	}


# 視錐台のどれか 1 つの面の外側に、8 つの角がすべてあれば、見えない（それ以外は「入りうる」）。範囲が壊れていれば、入らない扱い
static func _touches(cam: Camera3D, a: AABB) -> bool:
	if not (a.position.is_finite() and a.size.is_finite()):
		return false
	for plane in cam.get_frustum():
		var outside := true
		for i in 8:
			if not (plane as Plane).is_point_over(a.get_endpoint(i)):
				outside = false
				break
		if outside:
			return false
	return true


# 物理のレイを撃てるか。_process の中で物理サーバーが空間を貸してくれないとき（physics/3d/run_on_separate_thread を有効にしたプロジェクトなど）は、direct_space_state が null になる
static func can_ray(n: Node3D) -> bool:
	var world := n.get_world_3d()
	return world != null and world.direct_space_state != null


# カメラと狙う点の間にある、最初のコライダー。無ければ null。
# 画面の中（in_view）にあるものだけ調べる。座標が壊れていれば撃たない。
# 自分・子孫・親のコライダーと、自分の範囲の中で当たったもの（隣に置いた当たり判定）は、遮るものに数えない。
# 物理のレイなので、コライダーの無い見た目だけの壁は分からない。Area3D は、遮るものに数えない（レイが当たらない設定）
static func blocker(n: Node3D, bd: Dictionary, v: Dictionary):
	if v.is_empty() or v["screen"] == null or not v["in_view"]:
		return null
	if not can_ray(n):
		return null
	var origin: Vector3 = (v["camera"] as Camera3D).project_ray_origin(v["screen"])
	var target: Vector3 = v["point"]
	if not (origin.is_finite() and target.is_finite()) or origin.distance_squared_to(target) < 1e-8:
		return null
	var q := PhysicsRayQueryParameters3D.create(origin, target)
	var hit := n.get_world_3d().direct_space_state.intersect_ray(q)
	if hit.is_empty() or not (hit["collider"] is Node):
		return null
	var c: Node = hit["collider"]
	if c == n or n.is_ancestor_of(c) or c.is_ancestor_of(n):
		return null
	if (hit["position"] as Vector3).distance_to(v["point"]) <= RAY_MARGIN or (bd["aabb"] != null and (bd["aabb"] as AABB).grow(RAY_MARGIN).has_point(hit["position"])):
		return null
	return c
