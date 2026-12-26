extends RefCounted
# ops の type_into: LineEdit / TextEdit にフォーカスして、文字を unicode つきのキーイベントで入力の待ち行列（b._queue）に積む。状態を持たない（static だけ）。
# 呼び出し: ext/ops.gd。o は、その ops 拡張（o._b = ブリッジ）。

const MAX_TEXT := 10000  # text の文字数（lib/input_stage.gd の MAX_TEXT と同じ）

static func type_into(o, id, args: Dictionary) -> void:
	var path := str(args.get("path", ""))
	var node: Node = o._node(id, path)
	if node == null:
		return
	if not (node is LineEdit or node is TextEdit):
		return o._b._err(id, "NOT_TEXT_INPUT", "%s は LineEdit / TextEdit ではありません（%s）" % [path, node.get_class()], "文字を入れられるのは LineEdit・TextEdit（CodeEdit を含む）です")
	var c := node as Control
	if c.get_viewport() != o._b.get_tree().root:
		return o._b._err(id, "NOT_IN_ROOT_VIEWPORT", "%s は SubViewport の中にあります" % path)
	if not c.is_visible_in_tree():
		return o._b._err(id, "NOT_VISIBLE", "%s は表示されていません（自分か親が visible=false）" % path, "表示されてから、もう一度")
	if not bool(node.get("editable")):
		return o._b._err(id, "NOT_EDITABLE", "%s は editable=false です（入力できません）" % path)
	if c.focus_mode == Control.FOCUS_NONE:
		return o._b._err(id, "NOT_FOCUSABLE", "%s は focus_mode=None で、フォーカスできません" % path)
	var text := str(args.get("text", ""))
	if text.length() > MAX_TEXT:
		return o._b._err(id, "BAD_ARGS", "text は %d 文字までです（指定: %d 文字）" % [MAX_TEXT, text.length()], "分けて送ってください")
	# 文字は unicode つきのキーイベントで送る（IME は使わない。ASCII も日本語も同じ）。全部、同じフレームで届く。
	# 先に積むイベントを作って上限を確かめる（断るときに、フォーカスや内容を変えない）
	var at: int = o._b._clock
	var staged: Array = []
	for i in text.length():
		var ch := text.substr(i, 1)
		if ch == "\n":
			staged.append({"at": at, "ev": o._b._key_event("Enter", true)})
			staged.append({"at": at, "ev": o._b._key_event("Enter", false)})
			continue
		var k := InputEventKey.new()
		k.unicode = ch.unicode_at(0)
		k.keycode = OS.find_keycode_from_string(ch) & KEY_CODE_MASK
		k.pressed = true
		var k2 := InputEventKey.new()
		k2.unicode = k.unicode
		k2.keycode = k.keycode
		k2.pressed = false
		staged.append({"at": at, "ev": k})
		staged.append({"at": at, "ev": k2})
	if bool(args.get("submit", false)):
		staged.append({"at": at, "ev": o._b._key_event("Enter", true)})
		staged.append({"at": at, "ev": o._b._key_event("Enter", false)})
	var cap: Dictionary = o._b._check_capacity(staged)
	if cap.has("err"):
		return o._b._err(id, cap["err"][0], cap["err"][1], cap["err"][2])
	c.grab_focus()
	if bool(args.get("clear", false)):
		node.call("clear")
	elif node is LineEdit:
		(node as LineEdit).deselect()
		(node as LineEdit).caret_column = (node as LineEdit).text.length()
	else:
		var te := node as TextEdit
		te.deselect()
		te.set_caret_line(te.get_line_count() - 1)
		te.set_caret_column(te.get_line(te.get_line_count() - 1).length())
	o._b._queue.append_array(staged)
	o._b._send({"id": id, "ok": true, "result": {"path": path, "type": node.get_class(), "chars": text.length(), "queued": staged.size(), "frozen": o._b.get_tree().paused, "warnings": []}})
