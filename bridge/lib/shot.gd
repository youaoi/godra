extends RefCounted
# スクリーンショット（GUI のみ。headless では WRONG_MODE）: 画面全体、または Control の矩形を撮る。状態を持たない（static だけ）。
# - 既定（inline でない）: PNG（format:"jpeg" なら JPEG）を path に保存して {path, width, height} を返す。
# - inline:true: ファイルには保存せず、{format, data(base64), width, height, view, drawn, frozen} を返す。
#   view = 画像が写している範囲を、入力の座標系（godra input の既定 = 画面（ビューポート）座標）で表した {x, y, width, height}（縮小しても縮小前のまま）。
#   drawn = 撮った時点の Engine.get_frames_drawn()、frozen = ツリーが止まっているか。
# 呼び出し: bridge.gd の _handle（shot）。b は、ブリッジのノード（b.get_tree() / b.get_viewport() を読み、応答を b._send / b._err で返す）。

# Control の矩形を、撮った画像のピクセルにする（godra crop と同じ変換: CanvasLayer / カメラ、stretch の拡大を含む）
static func image_rect(b, c: Control) -> Rect2i:
	var root: Window = b.get_tree().root
	var to_image := root.get_stretch_transform() * root.global_canvas_transform * c.get_global_transform_with_canvas()
	var a := to_image * Rect2(Vector2.ZERO, c.size)
	var p0 := Vector2(snappedf(a.position.x, 0.01), snappedf(a.position.y, 0.01)).floor()
	var p1 := Vector2(snappedf(a.end.x, 0.01), snappedf(a.end.y, 0.01)).ceil()
	return Rect2i(Vector2i(p0), Vector2i(p1 - p0))


const INLINE_MAX_WIDTH := 1920                 # inline の幅の上限（これを超える maxWidth や、maxWidth なしは、ここまで縮める）
const INLINE_MAX_BYTES := 9 * 1024 * 1024      # inline の画像のバイト数の上限。base64 で約 12MiB。ブリッジ⇔supervisor の ws（16MiB）の内側に収める
const QUALITY_MIN := 0.3
const QUALITY_MAX := 0.95
const QUALITY_DEFAULT := 0.7


# Rect2 を、含む最小の Rect2i にする（image_rect と同じ丸め）
static func _rect_i(a: Rect2) -> Rect2i:
	var p0 := Vector2(snappedf(a.position.x, 0.01), snappedf(a.position.y, 0.01)).floor()
	var p1 := Vector2(snappedf(a.end.x, 0.01), snappedf(a.end.y, 0.01)).ceil()
	return Rect2i(Vector2i(p0), Vector2i(p1 - p0))


static func _view_dict(r: Rect2i) -> Dictionary:
	return {"x": r.position.x, "y": r.position.y, "width": r.size.x, "height": r.size.y}


# 数値（または数字の文字列）を int にする。それ以外（null など）は 0
static func _int_arg(v) -> int:
	var t := typeof(v)
	return int(v) if (t == TYPE_INT or t == TYPE_FLOAT or t == TYPE_STRING) else 0


static func shot(b, id, args: Dictionary) -> void:
	if DisplayServer.get_name() == "headless":
		return b._err(id, "WRONG_MODE", "headless では撮れません", "godra start --gui --restart")
	var inline: bool = args.get("inline", false) == true
	var fmt := str(args.get("format", "png")).to_lower()
	if fmt == "jpg":
		fmt = "jpeg"
	if fmt != "png" and fmt != "jpeg":
		return b._err(id, "BAD_ARGS", "format は png か jpeg です: %s" % fmt)
	var qv = args.get("quality", QUALITY_DEFAULT)
	var quality: float = clampf(float(qv) if (typeof(qv) == TYPE_INT or typeof(qv) == TYPE_FLOAT) else QUALITY_DEFAULT, QUALITY_MIN, QUALITY_MAX)
	var nv = args.get("node", "")  # null などは、指定なし（str(null) は "<null>" になる）
	var node_path: String = nv if typeof(nv) == TYPE_STRING else ""
	var pv = args.get("path", "")
	if not inline and typeof(pv) != TYPE_STRING:
		return b._err(id, "BAD_ARGS", "path は文字列で指定してください")
	await RenderingServer.frame_post_draw
	var drawn := Engine.get_frames_drawn()
	var frozen: bool = b.get_tree().paused
	var tex = b.get_viewport().get_texture()  # null のことがある（型は付けない）
	var img: Image = tex.get_image() if tex != null else null
	if img == null or img.is_empty():
		return b._err(id, "ENCODE_FAILED", "画面の画像を取得できません", "窓が最小化されている、または大きさが 0 かもしれません")
	var root: Window = b.get_tree().root
	var vsz := root.get_visible_rect().size
	var view := Rect2i(0, 0, int(round(vsz.x)), int(round(vsz.y)))
	if node_path != "":
		var n: Node = b.get_tree().root.get_node_or_null(node_path)
		if n == null:
			return b._err(id, "NODE_NOT_FOUND", "ノードが見つかりません: %s" % node_path)
		if not (n is Control):
			return b._err(id, "NODE_NOT_SUPPORTED", "--node は Control のノードだけ対応しています: %s" % n.get_class())
		var r := image_rect(b, n as Control).intersection(Rect2i(Vector2i.ZERO, img.get_size()))
		if r.size.x < 1 or r.size.y < 1:
			return b._err(id, "NODE_OFFSCREEN", "ノードが画面の外にあります: %s" % node_path)
		img = img.get_region(r)
		# 切り出した範囲を、画像のピクセルから画面（ビューポート）座標に戻す（stretch の拡大の逆）
		view = _rect_i(root.get_stretch_transform().affine_inverse() * Rect2(r))
	var max_w := _int_arg(args.get("maxWidth", 0))
	if inline:
		max_w = INLINE_MAX_WIDTH if max_w <= 0 else mini(max_w, INLINE_MAX_WIDTH)
	if max_w > 0 and img.get_width() > max_w:
		# 既存の保存（path）の縮小は今までどおり Lanczos。inline は軽い bilinear
		img.resize(max_w, maxi(1, int(round(float(img.get_height()) * max_w / img.get_width()))), Image.INTERPOLATE_BILINEAR if inline else Image.INTERPOLATE_LANCZOS)
	if fmt == "jpeg":
		img.convert(Image.FORMAT_RGB8)  # JPEG にアルファは無い
	if not inline:
		var out: String = pv
		var err: int = img.save_jpg(out, quality) if fmt == "jpeg" else img.save_png(out)
		if err != OK:
			return b._err(id, "SAVE_FAILED", "%s を保存できません: %s（%d）" % ["JPEG" if fmt == "jpeg" else "PNG", out, err])
		b._send({"id": id, "ok": true, "result": {"path": out, "width": img.get_width(), "height": img.get_height()}})
		return
	var buf: PackedByteArray = img.save_jpg_to_buffer(quality) if fmt == "jpeg" else img.save_png_to_buffer()
	if buf.is_empty():
		return b._err(id, "ENCODE_FAILED", "画像を %s にできません" % fmt.to_upper())
	if buf.size() > INLINE_MAX_BYTES:
		return b._err(id, "TOO_LARGE", "画像が大きすぎます（%d バイト。上限 %d バイト）" % [buf.size(), INLINE_MAX_BYTES], "maxWidth を小さくするか、format を jpeg にしてください")
	b._send({"id": id, "ok": true, "result": {
		"format": fmt, "data": Marshalls.raw_to_base64(buf), "width": img.get_width(), "height": img.get_height(),
		"view": _view_dict(view), "drawn": drawn, "frozen": frozen,
	}})
