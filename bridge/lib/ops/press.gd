extends RefCounted
# ops の press: 見えている表示テキスト（Control の text、重ねた Label、tooltip）で押す対象を探し、クリックを入力の待ち行列に積む。状態を持たない（static だけ）。
# 呼び出し: ext/ops.gd。o は、その ops 拡張（o._b = ブリッジ）。

static func text_of(n: Node) -> String:
	if not (n is Control) or not ("text" in n):
		return ""
	var t = n.get("text")
	return t if typeof(t) == TYPE_STRING else ""


static func type_ok(n: Node, type: String) -> bool:
	if type == "":
		return true
	var sc = n.get_script()
	return n.is_class(type) or (sc != null and str(sc.get_global_name()) == type)


static func collect_text(o, n: Node, out: Array) -> void:
	if n is Control and (n as Control).is_visible_in_tree() and n.get_viewport() == o._b.get_tree().root and text_of(n) != "":
		out.append(n)
	for ch in n.get_children():
		collect_text(o, ch, out)


static func visible_controls(o, n: Node, out: Array) -> void:
	if n is Control and (n as Control).is_visible_in_tree() and n.get_viewport() == o._b.get_tree().root:
		out.append(n)
	for ch in n.get_children():
		visible_controls(o, ch, out)


# 見えている文字のうち、query に合う候補。exact が真なら完全一致、偽なら部分一致
static func matches(t: String, query: String, exact: bool) -> bool:
	if exact:
		return t == query or t.strip_edges() == query
	return t.findn(query) >= 0


# 重ねた Label・tooltip で指す候補（{node, text, point, by}）。同じ Control は 1 回だけ
static func alt_candidates(labels: Array, controls: Array, query: String, type: String, scope: Node, by: String, exact: bool) -> Array:
	var out: Array = []
	var seen := {}
	if by == "label":
		for t in labels:
			var n: Control = t["target"]
			if seen.has(n) or not type_ok(n, type) or not (scope == t["label"] or scope.is_ancestor_of(t["label"]) or scope == n or scope.is_ancestor_of(n)):
				continue
			if matches(t["text"], query, exact):
				seen[n] = true
				out.append({"node": n, "text": t["text"], "point": t["center"], "by": by})
	else:
		for c in controls:
			var ctl := c as Control
			if ctl.mouse_filter == Control.MOUSE_FILTER_IGNORE or ctl.tooltip_text == "" or not type_ok(ctl, type):
				continue
			if matches(ctl.tooltip_text, query, exact):
				out.append({"node": ctl, "text": ctl.tooltip_text, "point": null, "by": by})
	return out


static func press(o, id, args: Dictionary) -> void:
	var query := str(args.get("text", ""))
	var type := str(args.get("type", ""))
	var index := int(args.get("index", -1))
	var within := str(args.get("within", ""))
	if query == "":
		return o._b._err(id, "BAD_ARGS", "押す対象の表示テキストが空です")
	var scope: Node = o._b.get_tree().root
	if within != "":
		scope = o._node(id, within)
		if scope == null:
			return
	var all: Array = []
	collect_text(o, scope, all)
	# 既定では、マウスを受けない Control（Label など）は押せないので、候補にしない。--type を付けたら、型で絞るだけ
	var exact: Array = []
	var partial: Array = []
	for n in all:
		if not type_ok(n, type) or (type == "" and (n as Control).mouse_filter == Control.MOUSE_FILTER_IGNORE):
			continue
		var t := text_of(n)
		if matches(t, query, true):
			exact.append({"node": n, "text": t, "point": null, "by": "text"})
		elif matches(t, query, false):
			partial.append({"node": n, "text": t, "point": null, "by": "text"})
	var list: Array = exact if not exact.is_empty() else partial
	var labels: Array = []
	if list.is_empty():
		# Control の文字に無ければ、重ねた Label の文字と tooltip で探す（完全一致 → 部分一致、Label → tooltip）
		var ui = o._b._ext_cmds.get("ui_list")
		if ui != null:
			labels = ui.label_targets(o._b)
		var controls: Array = []
		visible_controls(o, o._b.get_tree().root if within == "" else scope, controls)
		for attempt in [["label", true], ["tooltip", true], ["label", false], ["tooltip", false]]:
			list = alt_candidates(labels, controls, query, type, scope, attempt[0], attempt[1])
			if not list.is_empty():
				break
	if list.is_empty():
		var seen: Array = []
		var shown: Array = []
		for n in all:
			shown.append("\"%s\"(%s)" % [text_of(n).replace("\n", " "), n.get_class()])
		for t in labels:
			if scope == t["target"] or scope.is_ancestor_of(t["target"]):
				shown.append("\"%s\"(%s に重ねた Label)" % [(t["text"] as String).replace("\n", " "), (t["target"] as Node).get_class()])
		for x in shown:
			if seen.size() >= 20:
				seen.append("…")
				break
			seen.append(x)
		return o._b._err(id, "NOT_FOUND", "表示テキスト \"%s\" の押せる Control が見つかりません%s" % [query, "（--type %s）" % type if type != "" else ""], "見えているテキスト: %s" % (", ".join(seen) if not seen.is_empty() else "（なし）"))
	var pick: Dictionary = {}
	if index >= 0:
		if index >= list.size():
			return o._b._err(id, "BAD_ARGS", "--index %d は範囲外です（候補は %d 個）" % [index, list.size()])
		pick = list[index]
	elif list.size() > 1:
		var lines: Array = []
		for i in list.size():
			var node: Node = list[i]["node"]
			lines.append("  [%d] %s (%s) \"%s\"" % [i, node.get_path(), node.get_class(), (list[i]["text"] as String).replace("\n", " ")])
		return o._b._err(id, "AMBIGUOUS", "表示テキスト \"%s\" の候補が %d 個あります:\n%s" % [query, list.size(), "\n".join(lines)], "--index N で選ぶか、--type / --within で絞ってください")
	else:
		pick = list[0]
	var c := pick["node"] as Control
	var warnings: Array = []
	if c is BaseButton and (c as BaseButton).disabled:
		warnings.append("%s は disabled です（押しても反応しません）" % c.get_path())
	var spec: Dictionary = {"kind": "click_node", "path": str(c.get_path())}
	if pick["point"] != null:
		# 重ねた Label で指したときは、その Label の中心を押す（利用者がその文字を押すのと同じ）
		var p: Vector2 = pick["point"]
		spec = {"kind": "click", "x": p.x, "y": p.y, "space": "viewport"}
	else:
		var center: Vector2 = o._b.get_tree().root.get_final_transform() * (c.get_global_transform_with_canvas() * (c.size / 2.0))
		var wsz := Vector2(o._b.get_tree().root.size)
		if center.x < 0.0 or center.y < 0.0 or center.x > wsz.x or center.y > wsz.y:
			warnings.append("%s の中心はウィンドウの外です" % c.get_path())
	var before: int = o._b._queue.size()
	o._b._queue_input(o.STEP_ID, {"events": [spec]})
	var queued: int = o._b._queue.size() - before
	if queued == 0:
		return o._b._err(id, "PRESS_FAILED", "%s を押す入力を積めませんでした" % c.get_path())
	var result := {
		"path": str(c.get_path()), "type": c.get_class(), "text": pick["text"], "matches": list.size(),
		"queued": queued, "frozen": o._b.get_tree().paused, "warnings": warnings,
	}
	if pick["by"] != "text":
		result["matched_by"] = pick["by"]
	o._b._send({"id": id, "ok": true, "result": result})
