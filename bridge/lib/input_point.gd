extends RefCounted
# 入力の送り先の座標: 「画面（ビューポート）座標」「ウィンドウ座標」「ノードの中心（SubViewport 経由を含む）」を、送る位置に直す。
# 状態を持たない（static だけ）。b は、ブリッジのノード（b.get_tree() と b.get_node_or_null() を読むだけ。何も書かない）。
# 呼び出し: lib/input_stage.gd

const Ev := preload("input_events.gd")
const S3 := preload("space3d.gd")
const COORD_MAX := 1000000.0     # 座標（x,y）の絶対値の上限（CLI の src/core/input-kinds.js の COORD_MAX と同じ。float32 を超えて INF にならないように）

static func warn_outside(b, pos: Vector2, label: String, space: String, warnings: Array) -> void:
	var wsz := Vector2(b.get_tree().root.size)
	if pos.x < 0.0 or pos.y < 0.0 or pos.x > wsz.x or pos.y > wsz.y:
		warnings.append("%s はウィンドウの外です（座標系=%s。ウィンドウ %dx%d、画面 %dx%d、画面→ウィンドウの倍率 %.4f）" % [label, space, int(wsz.x), int(wsz.y), int(b.get_tree().root.get_visible_rect().size.x), int(b.get_tree().root.get_visible_rect().size.y), b.get_tree().root.get_final_transform().get_scale().x])


# 画面（ビューポート）座標の「向き」を、ウィンドウ座標の向きに直す（平行移動は含めない）。space=window のときはそのまま
static func xf_vec(b, v: Vector2, space: String) -> Vector2:
	return v if space == "window" else b.get_tree().root.get_final_transform().basis_xform(v)


# 座標の指定 → 送る位置。既定は「画面（ビューポート）座標」。godra_state の座標と同じで、stretch の拡大を含めてウィンドウ座標へ直す。
# space=window のときだけ、渡した値をそのまま使う。
static func coord_point(b, spec: Dictionary, kx: String, ky: String, name: String, warnings: Array) -> Dictionary:
	if not Ev.is_num(spec.get(kx)) or not Ev.is_num(spec.get(ky)):
		return Ev.in_err("BAD_ARGS", "%s には x,y の数値が必要です" % name)
	if absf(float(spec[kx])) > COORD_MAX or absf(float(spec[ky])) > COORD_MAX:
		return Ev.in_err("BAD_ARGS", "%s の x,y は絶対値 %d 以下です（指定: %s,%s）" % [name, int(COORD_MAX), str(spec[kx]), str(spec[ky])])
	var p := Vector2(float(spec[kx]), float(spec[ky]))
	var space := str(spec.get("space", "viewport"))
	var label := "%s %s,%s" % [name, Ev.num(p.x), Ev.num(p.y)]
	var w: Vector2 = p if space == "window" else b.get_tree().root.get_final_transform() * p
	warn_outside(b, w, label, space, warnings)
	return {"pos": w, "vp": 0, "label": label}


# ノードのパス → 送る位置（ノードの中心。いま計算する。--at で遅らせても、押す位置は送った時点のもの）。
# SubViewport の中のノードは、SubViewportContainer を通る座標（実際のユーザーの操作と同じ経路）に直す。
# 通れないとき（コンテナが無い・見えない・IGNORE など）は、SubViewport.push_input でローカル座標のまま直接送り、警告する。
static func node_point(b, path: String, name: String, warnings: Array) -> Dictionary:
	var cn: Node = b.get_node_or_null(path)
	if cn == null:
		return Ev.in_err("NODE_NOT_FOUND", "ノードが見つかりません: %s" % path, "godra find <pattern> で探せます")
	if not (cn is CanvasItem or cn is Node3D):
		return Ev.in_err("NOT_CLICKABLE", "%s は Control / Node2D / Node3D ではありません（%s）" % [path, cn.get_class()], "指したいノードのパスを指定してください")
	var root: Window = b.get_tree().root
	var vp: Viewport = cn.get_viewport()
	if vp != root and not (vp is SubViewport):
		return Ev.in_err("NOT_IN_ROOT_VIEWPORT", "%s は %s の中にあります（ルートでも SubViewport でもありません）" % [path, vp.get_class() if vp != null else "ビューポート無し"], "Window の中のノードは未対応です。画面座標を調べて x,y で指してください")
	if not cn.is_visible_in_tree():
		return Ev.in_err("NOT_VISIBLE", "%s は表示されていません（自分か親が visible=false）" % path, "押せる状態になってから、もう一度")
	var cpos: Vector2
	if cn is Node3D:
		var t := _point_3d(cn, path, name, warnings)
		if t.has("err"):
			return t
		cpos = t["pos"]
	else:
		var local_center := (cn as Control).size / 2.0 if cn is Control else Vector2.ZERO
		cpos = (cn as CanvasItem).get_global_transform_with_canvas() * local_center
	var label := "%s %s（中心 %s,%s）" % [name, path, Ev.num(cpos.x), Ev.num(cpos.y)]
	if cn is BaseButton and (cn as BaseButton).disabled:
		warnings.append("%s は disabled です（押しても反応しません）" % path)
	elif cn is Control and (cn as Control).mouse_filter == Control.MOUSE_FILTER_IGNORE:
		warnings.append("%s は mouse_filter=IGNORE です（押しても届きません）" % path)
	if vp == root:
		var w: Vector2 = root.get_final_transform() * cpos
		warn_outside(b, w, label, "viewport", warnings)
		return {"pos": w, "vp": 0, "label": label}
	var sv := vp as SubViewport
	if sv.gui_disable_input:
		return Ev.in_err("VIEWPORT_INPUT_DISABLED", "%s の SubViewport（%s）は gui_disable_input=true で、入力を受け取りません" % [path, sv.name], "SubViewport の Disable Input を外してください")
	var cont := sv.get_parent() as SubViewportContainer
	var why := ""
	if cont != null:
		if cont.get_viewport() != root:
			why = "SubViewportContainer がルートのビューポートの外にあります（入れ子の SubViewport）"
		elif not cont.is_visible_in_tree():
			why = "SubViewportContainer が表示されていません"
		elif cont.mouse_filter == Control.MOUSE_FILTER_IGNORE:
			why = "SubViewportContainer が mouse_filter=IGNORE です"
		if why != "":
			# コンテナの子の SubViewport は、ホバー（Button の押下など）をルート側の通常のマウス位置で決めるので、push_input で直接送っても反応しない（Godot の仕様）
			return Ev.in_err("SUBVIEWPORT_UNREACHABLE", "%s は SubViewport（%s）の中にあり、%s。実際のマウス操作でも届かない状態です" % [path, sv.name, why], "SubViewportContainer を表示して mouse_filter を STOP か PASS にするか、ルートの外にある場合はその外側のコンテナから順に操作してください")
		# コンテナ → SubViewport の変換は、stretch のとき 1/stretch_shrink。逆にたどる
		var shrink := float(cont.stretch_shrink) if cont.stretch else 1.0
		var clocal := cpos * shrink
		if not Rect2(Vector2.ZERO, cont.size).has_point(clocal):
			warnings.append("%s は SubViewportContainer の外にあります（コンテナ内の位置 %s,%s、コンテナ %dx%d）" % [path, Ev.num(clocal.x), Ev.num(clocal.y), int(cont.size.x), int(cont.size.y)])
		var w2: Vector2 = root.get_final_transform() * (cont.get_global_transform_with_canvas() * clocal)
		warn_outside(b, w2, label, "viewport", warnings)
		return {"pos": w2, "vp": 0, "label": label + "（SubViewportContainer 経由）"}
	# コンテナの無い SubViewport。ルートの入力は届かないので、SubViewport.push_input でローカル座標のまま直接送る
	warnings.append("%s は SubViewportContainer の無い SubViewport（%s）の中にあるので、SubViewport.push_input で直接送ります（Input の押下状態やルート側の UI には反映されません）" % [path, sv.name])
	if not Rect2(Vector2.ZERO, Vector2(sv.size)).has_point(cpos):
		warnings.append("%s は SubViewport の外にあります（位置 %s,%s、SubViewport %dx%d）" % [path, Ev.num(cpos.x), Ev.num(cpos.y), sv.size.x, sv.size.y])
	return {"pos": cpos, "vp": sv.get_instance_id(), "label": label + "（push_input）"}


# 3D ノード → そのノードの Viewport の座標。範囲の中心を、いまのカメラで画面に写す。
# 画面に無いもの（背後・画面の外）は、別の場所を押してしまうので、警告ではなくエラーにする
static func _point_3d(n: Node3D, path: String, _name: String, warnings: Array) -> Dictionary:
	var bd := S3.bounds(n)
	var v := S3.view(n, bd)
	if v.is_empty():
		return Ev.in_err("NO_CAMERA_3D", "%s を写している Camera3D がありません" % path, "current な Camera3D のある画面になってから、もう一度")
	if not v["in_view"]:
		var where := "カメラの背後" if v["behind"] else "画面の外"
		return Ev.in_err("OFFSCREEN", "%s の中心は%sにあります（カメラの正面から、右へ %.1f 度・上へ %.1f 度、距離 %.2f）" % [path, where, v["turn"].x, v["turn"].y, v["distance"]], "視点を向けてから、もう一度（godra input look <dx,dy>。向きは godra space %s で確かめられます）" % path)
	var by = S3.blocker(n, bd, v)
	if by != null:
		warnings.append("%s の手前に %s があります（カメラからのレイが先に当たります）" % [path, by.get_path()])
	if Input.mouse_mode == Input.MOUSE_MODE_CAPTURED:
		# drag_node は始点と終点の両方がここを通る。同じ警告を 2 回出さない（name に依らない文面にして、重複を除く）
		var cap := "マウスがキャプチャされています。3D ノードの座標はゲームに使われないことが多く、カーソルの移動で視点も回ります（input look で画面の中央に合わせて、input click を中央に送ってください）"
		if not warnings.has(cap):
			warnings.append(cap)
	return {"pos": v["screen"]}
