extends RefCounted
# スクリーンショット（GUI のみ。headless では WRONG_MODE）: 画面全体、または Control の矩形を PNG に保存する。状態を持たない（static だけ）。
# 呼び出し: bridge.gd の _handle（shot）。b は、ブリッジのノード（b.get_tree() / b.get_viewport() を読み、応答を b._send / b._err で返す）。

# Control の矩形を、撮った画像のピクセルにする（godra crop と同じ変換: CanvasLayer / カメラ、stretch の拡大を含む）
static func image_rect(b, c: Control) -> Rect2i:
	var root: Window = b.get_tree().root
	var to_image := root.get_stretch_transform() * root.global_canvas_transform * c.get_global_transform_with_canvas()
	var a := to_image * Rect2(Vector2.ZERO, c.size)
	var p0 := Vector2(snappedf(a.position.x, 0.01), snappedf(a.position.y, 0.01)).floor()
	var p1 := Vector2(snappedf(a.end.x, 0.01), snappedf(a.end.y, 0.01)).ceil()
	return Rect2i(Vector2i(p0), Vector2i(p1 - p0))


static func shot(b, id, args: Dictionary) -> void:
	if DisplayServer.get_name() == "headless":
		return b._err(id, "WRONG_MODE", "headless では撮れません", "godra start --gui --restart")
	await RenderingServer.frame_post_draw
	var img: Image = b.get_viewport().get_texture().get_image()
	var node_path := str(args.get("node", ""))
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
	var max_w := int(args.get("maxWidth", 0))
	if max_w > 0 and img.get_width() > max_w:
		img.resize(max_w, maxi(1, int(round(float(img.get_height()) * max_w / img.get_width()))), Image.INTERPOLATE_LANCZOS)
	var out := str(args.get("path", ""))
	var err := img.save_png(out)
	if err != OK:
		return b._err(id, "SAVE_FAILED", "PNG を保存できません: %s（%d）" % [out, err])
	b._send({"id": id, "ok": true, "result": {"path": out, "width": img.get_width(), "height": img.get_height()}})
