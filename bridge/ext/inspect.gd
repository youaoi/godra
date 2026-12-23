extends RefCounted
# godra の拡張（読み取り専用）:
#   tree_dump … ノードツリーを深く・プロパティ多めに 1 回で取る（snapshot / diff の元）
#   ui_list   … いま画面で操作できる Control の一覧（隠れているものの判定つき）
#   ui_why    … 1 つの Control が「なぜ押せないか」の診断
# 画面座標は、click の既定と同じ「ビューポート座標」（stretch の拡大を含まない）。
# 隠れている / 重なっているかは、get_global_rect や gui_get_hovered_control に頼らず、親から子へ自前で走査し、
# 描画順（CanvasLayer.layer → z_index → ツリーの順）で最上位を決める。

const COMMANDS := ["tree_dump", "ui_list", "ui_why"]
const TOP_LAYER := 1 << 30
const SKIP_PREFIX := ["theme_override_", "_"]
const SKIP_NAMES := ["name", "scene_file_path"]


# 走査で集める 1 ノード（Control と、埋め込み Window の枠）の記録
class _E:
	var node: Node
	var path := ""
	var is_ctl := false
	var is_window := false
	var xform := Transform2D.IDENTITY   # ローカル → そのビューポートの座標
	var size := Vector2.ZERO
	var vis := true                     # 自分と、親（CanvasItem / CanvasLayer / Window）がすべて表示
	var hidden_by := ""                 # 表示されていない最初のノードのパス（自分のこともある）
	var layer := 0
	var z := 0
	var order := 0
	var vp := 0
	var kind := "root"                  # root | subviewport | window
	var clips: Array = []               # 祖先の clip_contents: [{xform, size, path}]
	var mf := 0                         # 実効の mouse_filter
	# 解析の結果
	var center := Vector2.ZERO
	var onscreen := true
	var blocked_by: _E = null
	var modal := false
	var clipped_by := ""
	var gui_off := false


func handle(b, id, cmd: String, args: Dictionary) -> void:
	var r: Dictionary
	match cmd:
		"tree_dump":
			r = _tree_dump(b, args)
		"ui_list":
			r = _ui_list(b, args)
		"ui_why":
			r = _ui_why(b, args)
		_:
			r = {"error": {"code": "UNKNOWN_CMD", "message": "未対応のコマンド: %s" % cmd}}
	if r.has("error"):
		var e: Dictionary = r["error"]
		b._err(id, str(e.get("code", "ERROR")), str(e.get("message", "")), str(e.get("hint", "")))
	else:
		b._send({"id": id, "ok": true, "result": r})


# ---------------------------------------------------------------- tree_dump

func _tree_dump(b, args: Dictionary) -> Dictionary:
	var tree: SceneTree = b.get_tree()
	var path := str(args.get("path", ""))
	if path == "" or path == "/":
		path = "/root"
	var n := tree.root.get_node_or_null(path) if path != "/root" else tree.root
	if n == null:
		return {"error": {"code": "NODE_NOT_FOUND", "message": "ノードが見つかりません: %s" % path, "hint": "godra find <pattern> で探せます"}}
	var fields: Array = args.get("fields", [])
	var depth := int(args.get("depth", 32))
	var budget := [int(args.get("max", 5000)), false]   # 残りの件数, 打ち切ったか
	var info := _dump(b, n, fields, depth, budget)
	var scene := tree.current_scene
	return {
		"scene": scene.scene_file_path if scene != null else "",
		"frames": Engine.get_process_frames(),
		"root": str(n.get_path()),
		"depth": depth,
		"fields": fields,
		"nodes": tree.get_node_count(),
		"truncated": budget[1],
		"tree": info,
	}


func _dump(b, n: Node, fields: Array, depth: int, budget: Array) -> Dictionary:
	budget[0] -= 1
	var info := {"path": str(n.get_path()), "type": n.get_class(), "props": _props(b, n, fields)}
	var sc = n.get_script()
	if sc != null and sc.get_global_name() != &"":
		info["class"] = str(sc.get_global_name())
	var groups: Array = []
	for g in n.get_groups():
		if not str(g).begins_with("_"):
			groups.append(str(g))
	if not groups.is_empty():
		groups.sort()
		info["groups"] = groups
	if depth > 0:
		var kids: Array = []
		for c in n.get_children():
			if c == b:
				continue
			if budget[0] <= 0:
				budget[1] = true
				break
			kids.append(_dump(b, c, fields, depth - 1, budget))
		info["children"] = kids
	else:
		var cnt := 0
		for c in n.get_children():
			if c != b:
				cnt += 1
		info["child_count"] = cnt
		if cnt > 0:
			budget[1] = true
	return info


func _props(b, n: Node, fields: Array) -> Dictionary:
	var out := {}
	var usage := {}
	for p in n.get_property_list():
		usage[str(p["name"])] = int(p["usage"])
	if fields.size() > 0:
		for f in fields:
			if usage.has(str(f)):
				out[str(f)] = _val(b, n.get(str(f)), 0)
		return out
	var names: Array = usage.keys()
	names.sort()
	var skip_mask: int = PROPERTY_USAGE_GROUP | PROPERTY_USAGE_CATEGORY | PROPERTY_USAGE_SUBGROUP
	for name in names:
		var s := str(name)
		var u: int = usage[s]
		if (u & skip_mask) != 0 or (u & (PROPERTY_USAGE_EDITOR | PROPERTY_USAGE_SCRIPT_VARIABLE)) == 0:
			continue
		if SKIP_NAMES.has(s):
			continue
		var skip := false
		for pre in SKIP_PREFIX:
			if s.begins_with(pre):
				skip = true
				break
		if skip:
			continue
		out[s] = _val(b, n.get(s), 0)
	return out


# スナップショット用の値。実行のたびに変わる ID（Resource の #123 など）を出さない
func _val(b, v, depth: int):
	match typeof(v):
		TYPE_OBJECT:
			if not is_instance_valid(v):
				return null
			if v is Node:
				return b._ser(v, 0)
			if v is Resource and (v as Resource).resource_path != "":
				return (v as Resource).resource_path
			return "<%s>" % v.get_class()
		TYPE_PACKED_BYTE_ARRAY:
			return "PackedByteArray(%d)" % v.size()
		TYPE_ARRAY:
			if depth >= 3:
				return "[…]"
			var out: Array = []
			for i in mini(v.size(), 50):
				out.append(_val(b, v[i], depth + 1))
			return out
		TYPE_DICTIONARY:
			if depth >= 3:
				return "{…}"
			var d := {}
			for k in v:
				d[str(k)] = _val(b, v[k], depth + 1)
			return d
		_:
			return b._ser(v, depth)


# ---------------------------------------------------------------- 走査

func _mf(c: Control) -> int:
	if c.has_method("get_mouse_filter_with_override"):
		return int(c.call("get_mouse_filter_with_override"))
	return int(c.mouse_filter)


func _collect(b) -> Dictionary:
	var tree: SceneTree = b.get_tree()
	var root := tree.root
	var st := {"b": b, "entries": [], "order": 0, "vps": {}, "next_vp": 1, "modal": null}
	st["vps"][0] = {"kind": "root", "node": root, "rect": root.get_visible_rect()}
	var ctx := {"xform": root.get_canvas_transform(), "base": root.get_canvas_transform(), "layer": 0, "z": 0,
		"vis": true, "hidden_by": "", "vp": 0, "kind": "root", "clips": []}
	for c in root.get_children():
		_walk(c, ctx, st)
	return st


func _new_entry(n: Node, ctx: Dictionary, st: Dictionary) -> _E:
	var e := _E.new()
	e.node = n
	e.path = str(n.get_path())
	e.vis = ctx["vis"]
	e.hidden_by = ctx["hidden_by"]
	e.layer = ctx["layer"]
	e.z = ctx["z"]
	e.vp = ctx["vp"]
	e.kind = ctx["kind"]
	e.clips = ctx["clips"]
	st["order"] += 1
	e.order = st["order"]
	return e


func _walk(n: Node, ctx: Dictionary, st: Dictionary) -> void:
	if n == st["b"]:
		return
	var c := ctx
	if n is CanvasLayer:
		var cl := n as CanvasLayer
		c = ctx.duplicate()
		var t: Transform2D = cl.get_final_transform() if cl.has_method("get_final_transform") else cl.transform
		c["xform"] = t
		c["base"] = t
		c["layer"] = cl.layer
		c["z"] = 0
		if not cl.visible and c["vis"]:
			c["vis"] = false
			c["hidden_by"] = str(n.get_path())
	elif n is Window:
		var w := n as Window
		c = ctx.duplicate()
		var vid: int = st["next_vp"]
		st["next_vp"] = vid + 1
		if w.is_embedded():
			# 埋め込みの Window は、埋め込み先の上に重なる枠として、入力を止める
			var we := _new_entry(n, ctx, st)
			we.is_window = true
			we.vis = ctx["vis"] and w.visible
			if ctx["vis"] and not w.visible:
				we.hidden_by = we.path
			var pos := Vector2(w.get_position_with_decorations()) if w.has_method("get_position_with_decorations") else Vector2(w.position)
			var sz := Vector2(w.get_size_with_decorations()) if w.has_method("get_size_with_decorations") else Vector2(w.size)
			we.xform = Transform2D(0.0, pos)
			we.size = sz
			we.layer = TOP_LAYER
			we.mf = Control.MOUSE_FILTER_STOP
			st["entries"].append(we)
			if we.vis and w.exclusive and st["modal"] == null:
				st["modal"] = we
		st["vps"][vid] = {"kind": "window", "node": w, "rect": Rect2(Vector2.ZERO, Vector2(w.size))}
		c["vp"] = vid
		c["kind"] = "window"
		c["xform"] = w.get_canvas_transform()
		c["base"] = w.get_canvas_transform()
		c["layer"] = 0
		c["z"] = 0
		c["clips"] = []
		if not w.visible and c["vis"]:
			c["vis"] = false
			c["hidden_by"] = str(n.get_path())
	elif n is SubViewport:
		var sv := n as SubViewport
		c = ctx.duplicate()
		var vid2: int = st["next_vp"]
		st["next_vp"] = vid2 + 1
		st["vps"][vid2] = {"kind": "subviewport", "node": sv, "rect": sv.get_visible_rect()}
		c["vp"] = vid2
		c["kind"] = "subviewport"
		c["xform"] = sv.canvas_transform
		c["base"] = sv.canvas_transform
		c["layer"] = 0
		c["z"] = 0
		c["clips"] = []
	elif n is CanvasItem:
		var ci := n as CanvasItem
		c = ctx.duplicate()
		c["xform"] = (ctx["base"] if ci.top_level else ctx["xform"]) * ci.get_transform()
		if ci.z_as_relative and not ci.top_level:
			c["z"] = clampi(int(ctx["z"]) + ci.z_index, -4096, 4096)
		else:
			c["z"] = ci.z_index
		if not ci.visible and c["vis"]:
			c["vis"] = false
			c["hidden_by"] = str(n.get_path())
		if n is Control:
			var ctl := n as Control
			var e := _new_entry(n, ctx, st)
			e.is_ctl = true
			e.xform = c["xform"]
			e.size = ctl.size
			e.vis = c["vis"]
			e.hidden_by = c["hidden_by"]
			e.z = c["z"]
			e.mf = _mf(ctl)
			st["entries"].append(e)
			if ctl.clip_contents:
				var clips: Array = (ctx["clips"] as Array).duplicate()
				clips.append({"xform": c["xform"], "size": ctl.size, "path": e.path})
				c["clips"] = clips
		else:
			st["order"] += 1
	# Window（AcceptDialog など）は、OK ボタンなどを内部の子に持つので、内部の子も辿る
	for ch in n.get_children(n is Window):
		_walk(ch, c, st)


# ---------------------------------------------------------------- 当たり判定と解析

func _above(a: _E, b: _E) -> bool:
	if a.layer != b.layer:
		return a.layer > b.layer
	if a.z != b.z:
		return a.z > b.z
	return a.order > b.order


func _hits(o: _E, p: Vector2) -> bool:
	if absf(o.xform.determinant()) < 0.000001:
		return false
	var local := o.xform.affine_inverse() * p
	if not Rect2(Vector2.ZERO, o.size).has_point(local):
		return false
	if o.is_ctl and o.node.has_method("_has_point") and not o.node.call("_has_point", local):
		return false
	for cl in o.clips:
		var xf: Transform2D = cl["xform"]
		if absf(xf.determinant()) < 0.000001:
			return false
		if not Rect2(Vector2.ZERO, cl["size"]).has_point(xf.affine_inverse() * p):
			return false
	return true


func _analyze(e: _E, st: Dictionary) -> void:
	var vpi: Dictionary = st["vps"][e.vp]
	var vrect: Rect2 = vpi["rect"]
	e.center = e.xform * (e.size / 2.0)
	e.onscreen = vrect.has_point(e.center)
	if vpi["node"] is Viewport:
		e.gui_off = bool((vpi["node"] as Viewport).gui_disable_input)
	for cl in e.clips:
		var xf: Transform2D = cl["xform"]
		if absf(xf.determinant()) < 0.000001 or not Rect2(Vector2.ZERO, cl["size"]).has_point(xf.affine_inverse() * e.center):
			e.clipped_by = str(cl["path"])
			break
	var modal = st["modal"]
	if modal != null and e.vis and not (modal.node as Node).is_ancestor_of(e.node) and modal.node != e.node:
		e.modal = true
		e.blocked_by = modal
		return
	e.blocked_by = _find_blocker(e, st)


func _find_blocker(e: _E, st: Dictionary) -> _E:
	var best: _E = null
	for o in st["entries"]:
		if o == e or o.vp != e.vp or not o.vis or o.mf == Control.MOUSE_FILTER_IGNORE:
			continue
		if o.size.x <= 0.0 or o.size.y <= 0.0 or not _above(o, e):
			continue
		if not _hits(o, e.center):
			continue
		if best == null or _above(o, best):
			best = o
	if best == null:
		return null
	if not best.is_window and e.node.is_ancestor_of(best.node):
		# 自分の子が上に乗っている。子と、自分までの間がすべて PASS なら、入力は自分まで届く
		var n: Node = best.node
		while n != e.node:
			if n is Control and _mf(n as Control) == Control.MOUSE_FILTER_STOP:
				return best
			n = n.get_parent()
		return null
	return best


func _interactive(e: _E) -> bool:
	var n := e.node
	if n is SubViewportContainer:
		return false   # 入力は中の SubViewport に渡るだけ。中のものを一覧する
	if n is BaseButton or n is LineEdit or n is TextEdit or n is Slider or n is SpinBox or n is ScrollBar \
			or n is TabBar or n is TabContainer or n is ItemList or n is Tree:
		return true
	return e.mf != Control.MOUSE_FILTER_IGNORE and (n as Control).focus_mode != Control.FOCUS_NONE


func _clickable(e: _E) -> bool:
	return e.vis and e.size.x > 0.0 and e.size.y > 0.0 and e.mf != Control.MOUSE_FILTER_IGNORE and e.onscreen \
			and e.blocked_by == null and e.clipped_by == "" and not e.gui_off


func _has(n: Object, prop: String) -> bool:
	for p in n.get_property_list():
		if str(p["name"]) == prop:
			return true
	return false


func _r2(v: float) -> float:
	return snappedf(v, 0.01)


func _mf_name(m: int) -> String:
	match m:
		Control.MOUSE_FILTER_STOP:
			return "stop"
		Control.MOUSE_FILTER_PASS:
			return "pass"
		_:
			return "ignore"


func _disabled(n: Control) -> bool:
	if n is BaseButton and (n as BaseButton).disabled:
		return true
	if (n is LineEdit or n is TextEdit or n is Range) and _has(n, "editable") and not bool(n.get("editable")):
		return true
	return false


func _row(e: _E, st: Dictionary) -> Dictionary:
	var n := e.node as Control
	# 4 隅を変換した外接矩形
	var pts := [e.xform * Vector2.ZERO, e.xform * Vector2(e.size.x, 0), e.xform * e.size, e.xform * Vector2(0, e.size.y)]
	var mn: Vector2 = pts[0]
	var mx: Vector2 = pts[0]
	for p in pts:
		mn = Vector2(minf(mn.x, p.x), minf(mn.y, p.y))
		mx = Vector2(maxf(mx.x, p.x), maxf(mx.y, p.y))
	var row := {
		"path": e.path, "type": n.get_class(),
		"center": [_r2(e.center.x), _r2(e.center.y)],
		"rect": [_r2(mn.x), _r2(mn.y), _r2(mx.x - mn.x), _r2(mx.y - mn.y)],
		"size": [_r2(e.size.x), _r2(e.size.y)],
		"text": "", "disabled": _disabled(n), "focus": n.has_focus(), "focusable": n.focus_mode != Control.FOCUS_NONE,
		"mouse_filter": _mf_name(e.mf),
		"visible": e.vis, "onscreen": e.onscreen,
		"hidden": e.blocked_by != null or e.clipped_by != "",
		"blocked_by": e.blocked_by.path if e.blocked_by != null else null,
		"clipped_by": e.clipped_by if e.clipped_by != "" else null,
		"clickable": _clickable(e),
		"in_subviewport": e.kind == "subviewport",
		"layer": e.layer, "z": e.z,
	}
	if e.kind == "window":
		row["in_window"] = true
		var wn = st["vps"][e.vp]["node"]
		if wn is Window and (wn as Window).is_embedded():
			# 座標は Window 内のもの。埋め込み先の画面座標にするには、この原点を足す
			row["window_origin"] = [_r2((wn as Window).position.x), _r2((wn as Window).position.y)]
	var sc = n.get_script()
	if sc != null and sc.get_global_name() != &"":
		row["class"] = str(sc.get_global_name())
	if n is TabBar:
		var tb := n as TabBar
		row["text"] = tb.get_tab_title(tb.current_tab) if tb.tab_count > 0 and tb.current_tab >= 0 else ""
		row["value"] = tb.current_tab
	elif n is TabContainer:
		var tc := n as TabContainer
		row["text"] = tc.get_tab_title(tc.current_tab) if tc.get_tab_count() > 0 and tc.current_tab >= 0 else ""
		row["value"] = tc.current_tab
	elif n is ItemList:
		var il := n as ItemList
		var sel := il.get_selected_items()
		row["text"] = il.get_item_text(sel[0]) if sel.size() > 0 else ""
		row["value"] = Array(sel)
	elif n is Range:
		row["value"] = (n as Range).value
		if _has(n, "text"):
			row["text"] = str(n.get("text"))
	elif _has(n, "text"):
		var t := str(n.get("text"))
		row["text"] = t.substr(0, 80) + ("…" if t.length() > 80 else "")
	if _has(n, "placeholder_text") and str(n.get("placeholder_text")) != "":
		row["placeholder"] = str(n.get("placeholder_text"))
	if n.tooltip_text != "":
		row["tooltip"] = n.tooltip_text
	return row


# ---------------------------------------------------------------- 重ねた Label

# ボタンに文字を持たせず、Label を重ねて名前を出す作りのためのもの。表示されている Label ごとに、
# その中心をクリックしたときに反応する Control を返す（反応するものが無い Label は含めない）: [{text, label, target, center}]
func label_targets(b, st: Dictionary = {}) -> Array:
	if st.is_empty():
		st = _collect(b)
	var out: Array = []
	var modal = st["modal"]
	for e in st["entries"]:
		if not e.is_ctl or not (e.node is Label) or not e.vis or e.vp != 0:
			continue
		var l := e.node as Label
		var text := l.atr(l.text).strip_edges()
		if text == "" or (modal != null and not (modal.node as Node).is_ancestor_of(l)):
			continue
		var center: Vector2 = e.xform * (e.size / 2.0)
		var top: _E = null
		for o in st["entries"]:
			if o.vp != e.vp or not o.vis or o.mf == Control.MOUSE_FILTER_IGNORE or o.size.x <= 0.0 or o.size.y <= 0.0 or not _hits(o, center):
				continue
			if top == null or _above(o, top):
				top = o
		if top == null or top.is_window:
			continue
		var target := _receiver(top.node)
		if target != null:
			out.append({"text": text, "label": l, "target": target, "center": center})
	return out


# クリックを受けた Control から、親へ届く範囲で、実際に反応するものを探す
func _receiver(n: Node) -> Control:
	while n is Control:
		var c := n as Control
		if c is BaseButton or c is LineEdit or c is TextEdit or c is Range or c is ItemList or c is Tree or c is TabBar \
				or c.has_method("_gui_input") or not c.gui_input.get_connections().is_empty():
			return c
		if _mf(c) == Control.MOUSE_FILTER_STOP:
			return null
		n = n.get_parent()
	return null


# ---------------------------------------------------------------- ui_list

func _ui_list(b, args: Dictionary) -> Dictionary:
	var tree: SceneTree = b.get_tree()
	var st := _collect(b)
	var all := bool(args.get("all", false))
	var max_n := int(args.get("max", 200))
	var within := str(args.get("within", ""))
	var within_node: Node = null
	if within != "":
		within_node = tree.root.get_node_or_null(within)
		if within_node == null:
			return {"error": {"code": "NODE_NOT_FOUND", "message": "ノードが見つかりません: %s" % within, "hint": "godra find <pattern> で探せます"}}
	var rows: Array = []
	var total := 0
	var hidden := 0
	var blocked := {}
	var inactive := 0
	var labels := {}   # 文字の無い Control → 重ねた Label の文字
	for t in label_targets(b, st):
		var id: int = (t["target"] as Node).get_instance_id()
		labels[id] = (labels.get(id, []) as Array) + [(t["text"] as String).substr(0, 80)]
	for e in st["entries"]:
		if not e.is_ctl or not _interactive(e):
			continue
		if within_node != null and e.node != within_node and not within_node.is_ancestor_of(e.node):
			continue
		_analyze(e, st)
		total += 1
		var ok := _clickable(e)
		if not ok:
			if e.vis and e.onscreen and e.mf != Control.MOUSE_FILTER_IGNORE and e.size.x > 0.0 and e.size.y > 0.0 and (e.blocked_by != null or e.clipped_by != ""):
				hidden += 1
				if e.blocked_by != null:
					blocked[e.blocked_by.path] = int(blocked.get(e.blocked_by.path, 0)) + 1
			else:
				inactive += 1
		if ok or all:
			if rows.size() < max_n:
				var row := _row(e, st)
				if str(row["text"]) == "" and labels.has(e.node.get_instance_id()):
					row["labels"] = labels[e.node.get_instance_id()]
				rows.append(row)
	var vr: Rect2 = st["vps"][0]["rect"]
	var by: Array = []
	for k in blocked:
		by.append({"path": k, "count": blocked[k]})
	return {
		"viewport": [vr.size.x, vr.size.y],
		"total": total, "listed": rows.size(), "truncated": (total if all else total - hidden - inactive) > rows.size(),
		"hidden": hidden, "inactive": inactive, "blocked_by": by,
		"controls": rows,
	}


# ---------------------------------------------------------------- ui_why

func _ui_why(b, args: Dictionary) -> Dictionary:
	var tree: SceneTree = b.get_tree()
	var path := str(args.get("path", ""))
	var n := tree.root.get_node_or_null(path) if path != "" else null
	if n == null:
		return {"error": {"code": "NODE_NOT_FOUND", "message": "ノードが見つかりません: %s" % path, "hint": "godra find <pattern> で探せます"}}
	var st := _collect(b)
	var e: _E = null
	for o in st["entries"]:
		if o.node == n and not o.is_window:
			e = o
			break
	var reasons: Array = []
	var res := {"path": str(n.get_path()), "type": n.get_class()}
	if e == null:
		# Control でない。表示の連鎖だけは調べる
		reasons.append({"code": "NOT_CONTROL", "level": "block", "message": "Control ではない（%s）ので、GUI の入力（クリック）を受けません。押したい Control のパスを指定してください" % n.get_class()})
		if n is CanvasItem and not (n as CanvasItem).is_visible_in_tree():
			reasons.append({"code": "INVISIBLE", "level": "block", "message": "表示されていません（自分か親が visible=false）"})
		res["reasons"] = reasons
		res["clickable"] = false
		return res
	_analyze(e, st)
	var c := n as Control
	if not e.vis:
		if e.hidden_by == e.path:
			reasons.append({"code": "INVISIBLE", "level": "block", "message": "自分が visible=false です"})
		else:
			var hn := tree.root.get_node_or_null(e.hidden_by)
			var what := "親 %s が非表示です（visible=false）" % e.hidden_by
			if hn != null and hn is CanvasLayer:
				what = "CanvasLayer %s が非表示です（visible=false）" % e.hidden_by
			elif hn != null and hn is Window:
				what = "Window %s が非表示です" % e.hidden_by
			reasons.append({"code": "PARENT_HIDDEN", "level": "block", "message": what, "node": e.hidden_by})
	if _disabled(c):
		var why := "disabled=true です" if c is BaseButton else "editable=false です"
		reasons.append({"code": "DISABLED", "level": "block", "message": why})
	if e.mf == Control.MOUSE_FILTER_IGNORE:
		var msg := "mouse_filter=IGNORE です（マウスを受け取りません）"
		if c.mouse_filter != Control.MOUSE_FILTER_IGNORE:
			var anc: Node = c.get_parent()
			var from := ""
			while anc != null:
				if anc is Control and _has(anc, "mouse_behavior_recursive") and int(anc.get("mouse_behavior_recursive")) == 1:
					from = str(anc.get_path())
					break
				anc = anc.get_parent()
			msg = "親 %s の mouse_behavior_recursive=DISABLED により、マウスを受け取りません" % from if from != "" else "実効の mouse_filter が IGNORE です（mouse_behavior_recursive など）"
		reasons.append({"code": "MOUSE_IGNORE", "level": "block", "message": msg})
	if e.size.x <= 0.0 or e.size.y <= 0.0:
		reasons.append({"code": "ZERO_SIZE", "level": "block", "message": "大きさが 0 です（size=%s）。レイアウトか custom_minimum_size を確認してください" % str(c.size)})
	if e.gui_off:
		reasons.append({"code": "GUI_DISABLED", "level": "block", "message": "所属するビューポートが gui_disable_input=true です"})
	if e.vis and not e.onscreen:
		var vr: Rect2 = st["vps"][e.vp]["rect"]
		reasons.append({"code": "OFFSCREEN", "level": "block", "message": "中心 (%s, %s) が画面の外です（画面 %sx%s）" % [_r2(e.center.x), _r2(e.center.y), vr.size.x, vr.size.y]})
	if e.clipped_by != "":
		reasons.append({"code": "CLIPPED", "level": "block", "message": "親 %s の clip_contents で、中心が切り取られています" % e.clipped_by, "node": e.clipped_by})
	if e.blocked_by != null:
		var o: _E = e.blocked_by
		var otype := o.node.get_class()
		if e.modal:
			reasons.append({"code": "MODAL", "level": "block", "message": "モーダルの Window %s（%s）が入力を止めています" % [o.path, otype], "node": o.path, "type": otype})
		elif o.is_window:
			reasons.append({"code": "COVERED", "level": "block", "message": "上に重なる Window %s（%s）に隠れています" % [o.path, otype], "node": o.path, "type": otype})
		else:
			reasons.append({"code": "COVERED", "level": "block", "message": "上に重なる Control %s（%s、mouse_filter=%s）に隠れています（中心の点で最上位）" % [o.path, otype, _mf_name(o.mf)], "node": o.path, "type": otype})
	if e.kind == "subviewport":
		reasons.append({"code": "IN_SUBVIEWPORT", "level": "block", "message": "SubViewport の中にあります。座標は SubViewport 内のもので、画面座標へは変換していません（click_node は使えません）。隠れているかの判定も、同じ SubViewport の中だけです"})
	elif e.kind == "window":
		reasons.append({"code": "IN_WINDOW", "level": "info", "message": "Window の中にあります。座標は Window 内のもので、画面座標へは変換していません"})
	res["reasons"] = reasons
	var blocking := false
	for r in reasons:
		if r["level"] == "block":
			blocking = true
	res["clickable"] = not blocking
	res["row"] = _row(e, st)
	return res
