extends RefCounted
# godra の拡張（画面まわり。docs/features/shotkit.md）:
#   shotkit_rects   … ノードの矩形と、座標の変換（ビューポート → 画像・ウィンドウ）
#   shotkit_overlay … 矩形と名前を一時的に重ねて 1 枚撮る（annotate）
#   shotkit_apply   … 画面の大きさ・ロケール・テーマ・セーフエリアを変える（matrix / store）。shotkit_restore で戻す
#   textcheck       … 文字の切れ・はみ出し・兄弟との重なりを調べる（headless でも使える）
# 座標は、click の既定と同じ「ビューポート座標」。

const COMMANDS := ["shotkit_rects", "shotkit_overlay", "shotkit_apply", "shotkit_restore", "textcheck"]
const EPS := 1.0

var _orig: Dictionary = {}   # 最初に shotkit_apply する前の状態


func handle(b, id, cmd: String, args: Dictionary) -> void:
	match cmd:
		"shotkit_rects":
			_rects(b, id, args)
		"shotkit_overlay":
			_overlay(b, id, args)
		"shotkit_apply":
			_apply(b, id, args)
		"shotkit_restore":
			_restore(b, id)
		"textcheck":
			_textcheck(b, id, args)


func _headless() -> bool:
	return DisplayServer.get_name() == "headless"


func _xf(t: Transform2D) -> Array:
	return [t.x.x, t.y.y, t.origin.x, t.origin.y]


# 画像（get_texture の中身）は stretch の変換、ウィンドウは final の変換（黒帯のぶんを含む）
func _screen(b) -> Dictionary:
	var root: Window = b.get_tree().root
	var vis := root.get_visible_rect().size
	var win := root.size
	return {
		"window": [win.x, win.y],
		"visible": [vis.x, vis.y],
		"stretch": _xf(root.get_stretch_transform() * root.global_canvas_transform),
		"final": _xf(root.get_final_transform()),
		"headless": _headless(),
	}


func _aabb(ci: CanvasItem, local: Rect2) -> Rect2:
	var t := ci.get_global_transform_with_canvas()
	var r := Rect2(t * local.position, Vector2.ZERO)
	for p in [Vector2(local.end.x, local.position.y), local.end, Vector2(local.position.x, local.end.y)]:
		r = r.expand(t * p)
	return r


# ノードの矩形（ビューポート座標）。大きさの無いノードは null
func _node_rect(n: Node):
	if n is Control:
		return _aabb(n as Control, Rect2(Vector2.ZERO, (n as Control).size))
	if n is CanvasItem and n.has_method("get_rect"):
		var r: Rect2 = n.call("get_rect")
		return _aabb(n as CanvasItem, r)
	return null


func _arr(r: Rect2) -> Array:
	return [snappedf(r.position.x, 0.01), snappedf(r.position.y, 0.01), snappedf(r.size.x, 0.01), snappedf(r.size.y, 0.01)]


func _rects(b, id, args: Dictionary) -> void:
	var tree: SceneTree = b.get_tree()
	var out: Array = []
	var paths: Array = args.get("paths", [])
	for p in paths:
		var n := tree.root.get_node_or_null(str(p))
		if n == null:
			return b._err(id, "NODE_NOT_FOUND", "ノードが見つかりません: %s" % p, "godra find <pattern> で探せます")
		if n.get_viewport() != tree.root:
			return b._err(id, "NODE_NOT_SUPPORTED", "SubViewport / Window の中のノードには対応していません: %s" % p)
		var r = _node_rect(n)
		if r == null:
			return b._err(id, "NODE_NOT_SUPPORTED", "矩形を持たないノードです（Control か、get_rect を持つ Node2D を指定してください）: %s（%s）" % [p, n.get_class()])
		out.append({"path": str(n.get_path()), "type": n.get_class(), "rect": _arr(r), "visible": (n as CanvasItem).is_visible_in_tree()})
	if bool(args.get("all", false)):
		_collect_rects(b, tree.root, out, int(args.get("max", 500)))
	var res := _screen(b)
	res["rects"] = out
	b._send({"id": id, "ok": true, "result": res})


func _collect_rects(b, n: Node, out: Array, max_n: int) -> void:
	if n == b or out.size() >= max_n:
		return
	if n != b.get_tree().root and n is Viewport:
		return
	if n is CanvasItem and (n as CanvasItem).is_visible_in_tree():
		var r = _node_rect(n)
		if r != null and r.size.x > 0 and r.size.y > 0:
			out.append({"path": str(n.get_path()), "type": n.get_class(), "rect": _arr(r), "visible": true})
	for c in n.get_children():
		_collect_rects(b, c, out, max_n)


class _Overlay extends Control:
	var boxes: Array = []
	var labels := true
	func _draw() -> void:
		var font := ThemeDB.fallback_font
		var vis := get_viewport_rect().size
		var i := 0
		for bx in boxes:
			var r := Rect2(bx["rect"][0], bx["rect"][1], bx["rect"][2], bx["rect"][3])
			var col := Color.from_hsv(fmod(i * 0.381966, 1.0), 0.9, 1.0)
			i += 1
			draw_rect(r, col, false, 2.0)
			if not labels:
				continue
			var text := str(bx.get("label", ""))
			var fs := 12
			var sz := font.get_string_size(text, HORIZONTAL_ALIGNMENT_LEFT, -1, fs)
			var pos := r.position + Vector2(0, -sz.y - 1)
			if pos.y < 0:
				pos.y = r.position.y + 1
			pos.x = clampf(pos.x, 0, maxf(0, vis.x - sz.x - 2))
			draw_rect(Rect2(pos, sz + Vector2(2, 0)), Color(0, 0, 0, 0.75))
			draw_string(font, pos + Vector2(1, font.get_ascent(fs)), text, HORIZONTAL_ALIGNMENT_LEFT, -1, fs, col)


func _overlay(b, id, args: Dictionary) -> void:
	if _headless():
		return b._err(id, "WRONG_MODE", "headless では撮れません", "godra start --gui --restart か、godra annotate --wireframe <out.svg>")
	var tree: SceneTree = b.get_tree()
	var layer := CanvasLayer.new()
	layer.layer = 128
	layer.process_mode = Node.PROCESS_MODE_ALWAYS
	var o := _Overlay.new()
	o.boxes = args.get("boxes", [])
	o.labels = bool(args.get("labels", true))
	o.mouse_filter = Control.MOUSE_FILTER_IGNORE
	o.set_anchors_preset(Control.PRESET_FULL_RECT)
	layer.add_child(o)
	tree.root.add_child(layer)
	await RenderingServer.frame_post_draw
	await RenderingServer.frame_post_draw
	var img := tree.root.get_texture().get_image()
	layer.queue_free()
	var out := str(args.get("path", ""))
	var err := img.save_png(out)
	if err != OK:
		return b._err(id, "SAVE_FAILED", "PNG を保存できません: %s（%d）" % [out, err])
	b._send({"id": id, "ok": true, "result": {"path": out, "width": img.get_width(), "height": img.get_height()}})


func _settle(b) -> void:
	for i in 4:
		await b.get_tree().process_frame
	if not _headless():
		await RenderingServer.frame_post_draw


func _apply(b, id, args: Dictionary) -> void:
	var tree: SceneTree = b.get_tree()
	var root := tree.root
	var scene := tree.current_scene
	# 変える前に、すべて確かめる
	var theme_path := str(args.get("theme", ""))
	var theme: Theme = null
	if theme_path != "" and theme_path != "default":
		if not theme_path.begins_with("res://") or theme_path.contains(".."):
			return b._err(id, "BAD_ARGS", "テーマは res:// のパスで指定してください: %s" % theme_path)
		var res = load(theme_path) if ResourceLoader.exists(theme_path) else null
		if not (res is Theme):
			return b._err(id, "THEME_NOT_FOUND", "テーマを読めません: %s" % theme_path)
		theme = res
	if _orig.is_empty():
		_orig = {
			"size": root.size, "borderless": DisplayServer.window_get_flag(DisplayServer.WINDOW_FLAG_BORDERLESS),
			"locale": TranslationServer.get_locale(), "root_theme": root.theme,
			"scene": weakref(scene) if scene is Control else null,
			"scene_theme": (scene as Control).theme if scene is Control else null,
		}
	if args.has("size"):
		var s := Vector2i(int(args["size"][0]), int(args["size"][1]))
		if _headless():
			root.size = s
		else:
			# 枠のある窓は画面の大きさに丸められるので、枠を外す
			DisplayServer.window_set_flag(DisplayServer.WINDOW_FLAG_BORDERLESS, true)
			DisplayServer.window_set_size(s)
	if args.has("locale"):
		TranslationServer.set_locale(str(args["locale"]))
	if theme_path != "":
		root.theme = theme if theme != null else _orig["root_theme"]
		if scene is Control and _orig["scene_theme"] != null:
			(scene as Control).theme = theme if theme != null else _orig["scene_theme"]
	await _settle(b)
	if args.has("safe"):
		var sa: Array = args["safe"]
		var win := Vector2(root.size)
		var r := Rect2(Vector2(sa[3], sa[0]), win - Vector2(float(sa[1]) + float(sa[3]), float(sa[0]) + float(sa[2])))
		root.set_meta("godra_safe_area", root.get_final_transform().affine_inverse() * r)
	var out := _screen(b)
	out["locale"] = TranslationServer.get_locale()
	b._send({"id": id, "ok": true, "result": out})


func _restore(b, id) -> void:
	var root: Window = b.get_tree().root
	if root.has_meta("godra_safe_area"):
		root.remove_meta("godra_safe_area")
	if not _orig.is_empty():
		if _headless():
			root.size = _orig["size"]
		else:
			DisplayServer.window_set_flag(DisplayServer.WINDOW_FLAG_BORDERLESS, _orig["borderless"])
			DisplayServer.window_set_size(_orig["size"])
		TranslationServer.set_locale(_orig["locale"])
		root.theme = _orig["root_theme"]
		if _orig["scene"] != null and _orig["scene"].get_ref() != null:
			_orig["scene"].get_ref().theme = _orig["scene_theme"]
		_orig = {}
		await _settle(b)
	b._send({"id": id, "ok": true, "result": _screen(b)})


# ---------------------------------------------------------------- textcheck

func _textcheck(b, id, args: Dictionary) -> void:
	var tree: SceneTree = b.get_tree()
	var within := str(args.get("within", ""))
	var start: Node = tree.root
	if within != "":
		start = tree.root.get_node_or_null(within)
		if start == null:
			return b._err(id, "NODE_NOT_FOUND", "ノードが見つかりません: %s" % within, "godra find <pattern> で探せます")
	await _settle(b)
	var controls: Array = []
	_visible_controls(b, start, controls)
	var issues: Array = []
	var checked := 0
	var safe = tree.root.get_meta("godra_safe_area") if tree.root.has_meta("godra_safe_area") else null
	for c in controls:
		if _text_of(c) == "":
			continue
		checked += 1
		_check_cut(c, issues)
		_check_bounds(c, issues, safe)
		_check_overlap(c, issues, bool(args.get("strict", false)))
	var res := _screen(b)
	res["locale"] = TranslationServer.get_locale()
	res["checked"] = checked
	res["translations"] = TranslationServer.get_loaded_locales().size()
	res["issues"] = issues
	b._send({"id": id, "ok": true, "result": res})


func _visible_controls(b, n: Node, out: Array) -> void:
	if n == b:
		return
	if n is Control and (n as Control).is_visible_in_tree() and _alpha(n as Control) > 0.01:
		out.append(n)
	for c in n.get_children():
		_visible_controls(b, c, out)


func _alpha(c: CanvasItem) -> float:
	var a := c.self_modulate.a
	var n: Node = c
	while n is CanvasItem:
		a *= (n as CanvasItem).modulate.a
		n = n.get_parent()
	return a


# 画面に出る文字（翻訳後）。文字を持たないものは ""
func _text_of(c: Control) -> String:
	if c is Label:
		return c.atr((c as Label).text)
	if c is Button:
		return c.atr((c as Button).text)
	if c is LinkButton:
		return c.atr((c as LinkButton).text)
	if c is RichTextLabel:
		return (c as RichTextLabel).get_parsed_text()
	if c is LineEdit:
		var le := c as LineEdit
		return le.text if le.text != "" else c.atr(le.placeholder_text)
	return ""


func _issue(c: Control, kind: String, level: String, message: String, extra: Dictionary = {}) -> Dictionary:
	var t := _text_of(c)
	var d := {
		"path": str(c.get_path()), "type": c.get_class(), "kind": kind, "level": level, "message": message,
		"text": t.substr(0, 60) + ("…" if t.length() > 60 else ""),
		"rect": _arr(_node_rect(c)),
		"size": [c.size.x, c.size.y], "minimum": [c.get_combined_minimum_size().x, c.get_combined_minimum_size().y],
	}
	d.merge(extra)
	return d


func _text_size(c: Control, text: String, width: float = -1.0) -> Vector2:
	var font := c.get_theme_font("font")
	var fs := c.get_theme_font_size("font_size")
	return font.get_multiline_string_size(text, HORIZONTAL_ALIGNMENT_LEFT, width, fs)


func _padding(c: Control, name: String) -> Vector2:
	var sb := c.get_theme_stylebox(name)
	return sb.get_minimum_size() if sb != null else Vector2.ZERO


func _check_cut(c: Control, issues: Array) -> void:
	var text := _text_of(c)
	var cut_w := "文字の幅が足りず、切れて（省略されて）います"
	var cut_h := "行が表示しきれていません"
	var min_size := c.get_combined_minimum_size()
	if c.size.x < min_size.x - EPS or c.size.y < min_size.y - EPS:
		issues.append(_issue(c, "below_minimum", "error", "大きさが最小サイズより小さくなっています"))
	if c is Label:
		var l := c as Label
		var avail := l.size - _padding(l, "normal")
		var trims := l.clip_text or l.text_overrun_behavior != TextServer.OVERRUN_NO_TRIMMING
		if l.autowrap_mode == TextServer.AUTOWRAP_OFF:
			var need := _text_size(l, text).x
			if trims and need > avail.x + EPS:
				issues.append(_issue(l, "truncated_width", "error", cut_w, {"need": need, "available": avail.x}))
		elif l.autowrap_mode == TextServer.AUTOWRAP_WORD:
			for w in text.split(" ", false):
				var need := _text_size(l, w).x
				if need > avail.x + EPS:
					issues.append(_issue(l, "truncated_width", "error", "1 語が幅に収まりません（%s）" % w, {"need": need, "available": avail.x}))
					break
		var total := l.get_line_count()
		var shown := l.get_visible_line_count()
		if shown < total:
			issues.append(_issue(l, "truncated_lines", "error", cut_h, {"lines": total, "visibleLines": shown}))
	elif c is Button:
		var bt := c as Button
		var avail := bt.size - _padding(bt, "normal")
		if bt.icon != null and bt.icon_alignment != HORIZONTAL_ALIGNMENT_CENTER and not bt.expand_icon:
			avail.x -= bt.icon.get_width() + bt.get_theme_constant("h_separation")
		if bt is CheckBox or bt is CheckButton:
			var ic := bt.get_theme_icon("unchecked")
			if ic != null:
				avail.x -= ic.get_width() + bt.get_theme_constant("h_separation")
		if bt.autowrap_mode != TextServer.AUTOWRAP_OFF:
			var need_h := _text_size(bt, text, maxf(1.0, avail.x)).y
			if need_h > avail.y + EPS:
				issues.append(_issue(bt, "truncated_lines", "error", cut_h, {"need": need_h, "available": avail.y}))
		elif bt.clip_text or bt.text_overrun_behavior != TextServer.OVERRUN_NO_TRIMMING:
			var need := _text_size(bt, text).x
			if need > avail.x + EPS:
				issues.append(_issue(bt, "truncated_width", "error", cut_w, {"need": need, "available": avail.x}))
	elif c is RichTextLabel:
		var r := c as RichTextLabel
		var avail := r.size - _padding(r, "normal")
		var h := r.get_content_height()
		if h > avail.y + EPS and not r.fit_content:
			if r.scroll_active:
				issues.append(_issue(r, "scrollable", "info", "はみ出しは、スクロールで読めます", {"need": h, "available": avail.y}))
			else:
				issues.append(_issue(r, "truncated_lines", "error", cut_h, {"need": h, "available": avail.y}))
		var w := r.get_content_width()
		if w > avail.x + EPS and not r.fit_content:
			issues.append(_issue(r, "truncated_width", "error", cut_w, {"need": w, "available": avail.x}))
	elif c is LineEdit:
		var le := c as LineEdit
		var avail := le.size.x - _padding(le, "normal").x
		var need := _text_size(le, text).x
		if need > avail + EPS:
			issues.append(_issue(le, "scrollable", "info", "入力欄の幅より長い文字です", {"need": need, "available": avail}))


func _encloses(outer: Rect2, inner: Rect2) -> bool:
	return outer.grow(EPS).encloses(inner)


func _check_bounds(c: Control, issues: Array, safe) -> void:
	var r: Rect2 = _node_rect(c)
	# ScrollContainer の中は、はみ出していて当たり前なので、そこから外側は見ない
	var n: Node = c.get_parent()
	while n != null:
		if n is ScrollContainer:
			return
		n = n.get_parent()
	var vp := Rect2(Vector2.ZERO, c.get_viewport().get_visible_rect().size)
	if not _encloses(vp, r):
		issues.append(_issue(c, "offscreen", "error", "画面の外にはみ出しています", {"viewport": [vp.size.x, vp.size.y]}))
	var p: Node = c.get_parent()
	var first := true
	while p is Control:
		var pc := p as Control
		var pr: Rect2 = _node_rect(pc)
		if pc.clip_contents and not _encloses(pr, r):
			issues.append(_issue(c, "clipped", "error", "親の clip_contents で切れています", {"other": str(pc.get_path())}))
			break
		if first and not _encloses(pr, r) and pr.size.x > 0 and pr.size.y > 0:
			issues.append(_issue(c, "outside_parent", "warn", "親の矩形からはみ出しています", {"other": str(pc.get_path())}))
		first = false
		p = p.get_parent()
	if safe != null and not _encloses(safe as Rect2, r):
		issues.append(_issue(c, "outside_safe_area", "warn", "セーフエリアの外にはみ出しています", {"safeArea": _arr(safe as Rect2)}))


# 兄弟との重なり。文字どうしは順序を問わず、文字の無いものは、上に描かれる場合だけ
# ボタンに文字の Label を重ねた作り（Label はクリックを通す）は、意図した配置
func _overlay_pair(a: Control, b: Control) -> bool:
	var label := a if a is Label else b
	var button := b if label == a else a
	return label is Label and button is BaseButton and label.mouse_filter == Control.MOUSE_FILTER_IGNORE


func _check_overlap(c: Control, issues: Array, strict := false) -> void:
	var p := c.get_parent()
	if p == null:
		return
	var r: Rect2 = _node_rect(c)
	for s in p.get_children():
		if s == c or not (s is Control):
			continue
		var o := s as Control
		if not o.is_visible_in_tree() or _alpha(o) <= 0.01:
			continue
		var has_text := _text_of(o) != ""
		if has_text:
			if o.get_index() < c.get_index():
				continue   # 組は 1 回だけ出す
		elif o.get_index() < c.get_index() or o.get_class() == "Control" or o is Container:
			continue
		if not strict and _overlay_pair(c, o):
			continue
		var i := r.intersection(_node_rect(o))
		if i.size.x > EPS and i.size.y > EPS:
			issues.append(_issue(c, "overlap", "warn", "兄弟のノードと重なっています", {"other": str(o.get_path()), "area": _arr(i)}))
