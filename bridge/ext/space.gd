extends RefCounted
# godra の拡張「space」（読み取り専用の観測）: 3D ノードの位置・向き・大きさ・範囲（AABB）と、いまのカメラからの見え方。docs/features/space.md
# 計算は lib/space3d.gd（click_node などの 3D 対応と同じもの）。

const COMMANDS := ["space"]
const S3 := preload("../lib/space3d.gd")
const MAX_RESULTS := 1000          # max の上限（CLI と同じ）
const COORD_MAX := 1000000.0       # region の値の上限（src/core/input-kinds.js の COORD_MAX と同じ）


func handle(b, id, _cmd: String, args: Dictionary) -> void:
	# 引数の検証（CLI を通らないブリッジへの直接の要求でも、固まらず・上限をすり抜けず、BAD_ARGS で返す）
	var within = null
	if args.has("region"):
		var w = args["region"]
		var why := _region_problem(w)
		if why != "":
			return b._err(id, "BAD_ARGS", "region が不正です（%s）" % why, "例: [-5, 0, -5, 10, 3, 10]（最小の角 x,y,z と、0 以上の大きさ w,h,d）")
		within = AABB(Vector3(float(w[0]), float(w[1]), float(w[2])), Vector3(float(w[3]), float(w[4]), float(w[5])))
	var max_n := 50
	if args.has("max"):
		if not _is_num(args["max"]):
			return b._err(id, "BAD_ARGS", "max は数値で指定してください", "1〜%d（範囲外は、その範囲に丸めます）" % MAX_RESULTS)
		max_n = clampi(int(clampf(float(args["max"]), 1.0, float(MAX_RESULTS))), 1, MAX_RESULTS)
	var tree: SceneTree = b.get_tree()
	var path := str(args.get("path", ""))
	var root: Node = tree.current_scene if path == "" else tree.root.get_node_or_null(path)
	if root == null:
		return b._err(id, "NODE_NOT_FOUND", "ノードが見つかりません: %s" % (path if path != "" else "(現在のシーン)"), "godra find <pattern> で探せます")
	var children := path == "" or bool(args.get("children", false))
	if not children and not (root is Node3D):
		return b._err(id, "NOT_NODE3D", "%s は Node3D ではありません（%s）" % [path, root.get_class()], "下にある 3D ノードを見るには --children")
	# 木は 1 回だけ走る（範囲の計算も、ここで全ノード分まとめて済む）
	var sc := S3.scan(root, b)
	var type := str(args.get("type", ""))
	var found: Array = []   # sc["nodes"] の添字
	for i in sc["nodes"].size():
		if i > 0 and not children:
			break
		var n: Node = sc["nodes"][i]
		if n is Node3D and _is_type(n, type) and (within == null or _inside(n as Node3D, within, sc["own"][i])):
			found.append(i)
	var rs := {"rays": 0, "off": false, "capped": false}
	var nodes: Array = []
	for i in found.slice(0, max_n):
		nodes.append(_info(b, sc, i, rs))
	var all := S3.bounds_of(sc, 0)
	var notes: Array = []
	if sc["truncated"]:
		notes.append("ノードが %d 個を超えたので、探索を打ち切りました。bounds・nodes・total は、探索した範囲だけです（path で絞ってください）" % S3.MAX_VISIT)
	if tree.paused:
		notes.append("凍結中です。コライダーの位置は、直前の物理フレームの値です（godra step 1 で更新できます）")
	var cam := root.get_viewport().get_camera_3d()
	if cam == null:
		notes.append("有効な Camera3D が無いので、画面での位置（view）は出せません")
	elif not S3.camera_ok(cam):
		notes.append("Camera3D の変換が壊れている（NaN・inf、またはつぶれている）ので、画面での位置（view）は出せません")
	if rs["off"]:
		notes.append("物理のレイを撃てないので（physics/3d/run_on_separate_thread を有効にしているなど）、遮蔽判定（blocked_by）をスキップしました")
	if rs["capped"]:
		notes.append("遮蔽判定のレイが %d 回の上限に達したので、残りのノードの blocked_by は調べていません（null）。path か --type で絞ってください" % S3.MAX_RAYS)
	b._send({"id": id, "ok": true, "result": {"root": str(root.get_path()), "frozen": tree.paused, "camera": _camera(cam), "bounds": _aabb(all["aabb"]), "bounds_from": all["from"], "bounds_nodes": all["count"],
		"nodes": nodes, "total": found.size(), "truncated": found.size() > max_n or sc["truncated"], "scan_truncated": sc["truncated"], "notes": notes}})


func _is_num(v) -> bool:
	return (typeof(v) == TYPE_FLOAT or typeof(v) == TYPE_INT) and is_finite(float(v))


# region: 長さ 6 の配列（最小の角 x,y,z と、大きさ w,h,d）。全部が有限の数で、絶対値が COORD_MAX 以下、大きさは 0 以上。問題が無ければ ""
func _region_problem(w) -> String:
	if typeof(w) != TYPE_ARRAY or (w as Array).size() != 6:
		return "x,y,z,w,h,d の 6 つの数値の配列です"
	for i in 6:
		if not _is_num(w[i]):
			return "%d 番目が有限の数値ではありません" % (i + 1)
		if absf(float(w[i])) > COORD_MAX:
			return "%d 番目が大きすぎます（絶対値 %d まで）" % [i + 1, int(COORD_MAX)]
	for i in range(3, 6):
		if float(w[i]) < 0.0:
			return "大きさ（w,h,d）は 0 以上です"
	return ""


func _is_type(n: Node, type: String) -> bool:
	if type == "" or n.is_class(type):
		return true
	var sc = n.get_script()
	while sc != null:
		if str(sc.get_global_name()) == type:
			return true
		sc = sc.get_base_script()
	return false


# 原点が中にあるか、自分のメッシュが領域に重なる（own は、scan が測った自分のメッシュの範囲）
func _inside(n: Node3D, area: AABB, own) -> bool:
	if area.has_point(n.global_position):
		return true
	return own != null and area.intersects(own)


func _info(b, sc: Dictionary, i: int, rs: Dictionary) -> Dictionary:
	var n: Node3D = sc["nodes"][i]
	var bd := S3.bounds_of(sc, i)
	var basis := n.global_transform.basis
	var out := {"path": str(n.get_path()), "type": n.get_class(), "position": _v3(n.global_position), "rotation_deg": _v3(_euler_deg(basis)), "scale": _v3(basis.get_scale()),
		"visible": n.is_visible_in_tree(), "bounds": _aabb(bd["aabb"]), "bounds_from": bd["from"], "view": null}
	var v := S3.view(n, bd)
	if not v.is_empty() and v["camera"] != n:
		var by = null
		if v["in_view"] and not rs["off"]:
			if not S3.can_ray(n):
				rs["off"] = true
			elif rs["rays"] >= S3.MAX_RAYS:
				rs["capped"] = true
			else:
				rs["rays"] += 1
				by = S3.blocker(n, bd, v)
		var vp := n.get_viewport()
		out["view"] = {"viewport": null if vp == b.get_tree().root else str(vp.get_path()), "screen": null if v["screen"] == null else [_r(v["screen"].x, 0.01), _r(v["screen"].y, 0.01)], "in_view": v["in_view"], "touches_view": v["touches_view"], "behind": v["behind"],
			"distance": _r(v["distance"]), "turn_deg": [_r(v["turn"].x, 0.01), _r(v["turn"].y, 0.01)], "blocked_by": null if by == null else str(by.get_path())}
	return out


# グローバルの向き（度）。スケールがあると get_euler() は誤った角度を返すので、スケールを除いた回転で求める（負のスケール＝反転も、符号ごと除く）。
# スケールが 0 に近い・値が壊れている・せん断で 2 軸がほぼ平行（行列式が 0 に近い）ときは、角度が決まらないので nan
func _euler_deg(basis: Basis) -> Vector3:
	var s := basis.get_scale()
	if not s.is_finite() or absf(s.x) < 1e-9 or absf(s.y) < 1e-9 or absf(s.z) < 1e-9:
		return Vector3(NAN, NAN, NAN)
	var lens := basis.x.length() * basis.y.length() * basis.z.length()
	if not is_finite(basis.determinant()) or absf(basis.determinant()) <= 1e-9 * lens:
		return Vector3(NAN, NAN, NAN)
	return Basis(basis.x / s.x, basis.y / s.y, basis.z / s.z).orthonormalized().get_euler() * (180.0 / PI)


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
