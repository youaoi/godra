extends RefCounted
# godra の拡張「nodeedit」: 範囲を限ったノードの編集（add / rm / set）。--no-exec でも使えるので、任意のコードに
# あたるもの（script の差し替え、Object / Resource / Callable を入れること、シーンの読み込み）はすべて断る。
# 値は文字列から型ごとに自分で読む。str_to_var は Object(...) でオブジェクトを作れるので使わない。

const COMMANDS := ["node_add", "node_rm", "node_set"]

const MATH_SUBS := [TYPE_VECTOR2, TYPE_VECTOR2I, TYPE_VECTOR3, TYPE_VECTOR3I, TYPE_VECTOR4, TYPE_VECTOR4I, TYPE_COLOR, TYPE_RECT2, TYPE_RECT2I, TYPE_QUATERNION, TYPE_TRANSFORM2D, TYPE_TRANSFORM3D, TYPE_BASIS]


func handle(b, id, cmd: String, args: Dictionary) -> void:
	match cmd:
		"node_add":
			_add(b, id, args)
		"node_rm":
			_rm(b, id, args)
		"node_set":
			_set_cmd(b, id, args)


func _target(b, id, path: String) -> Node:
	if not path.begins_with("/root"):
		b._err(id, "BAD_PATH", "パスは /root から始めてください: %s" % path, "godra state で確かめられます")
		return null
	var n: Node = b.get_tree().root if path == "/root" else b.get_tree().root.get_node_or_null(NodePath(path))
	if n == null:
		b._err(id, "NODE_NOT_FOUND", "ノードがありません: %s" % path, "godra find <名前> で探せます")
		return null
	if n == b or b.is_ancestor_of(n):
		b._err(id, "NODE_PROTECTED", "godra 自身のノードは変えられません")
		return null
	return n


func _add(b, id, args: Dictionary) -> void:
	var parent := _target(b, id, str(args.get("parent", "")))
	if parent == null:
		return
	var type := str(args.get("type", ""))
	if not ClassDB.class_exists(type) or not (type == "Node" or ClassDB.is_parent_class(type, "Node")):
		b._err(id, "BAD_TYPE", "Node の組み込みクラスではありません: %s" % type, "シーンやスクリプトのクラスは、任意のコードが動くので追加できません（exec を使ってください）")
		return
	if not ClassDB.can_instantiate(type) or type.begins_with("Editor"):
		b._err(id, "BAD_TYPE", "作れないクラスです: %s" % type)
		return
	var n: Node = ClassDB.instantiate(type)
	var name := str(args.get("name", ""))
	if name != "":
		n.name = name
	var done := {}
	for k in (args.get("props", {}) as Dictionary):
		var r := _assign(n, str(k), str(args["props"][k]))
		if r.has("error"):
			n.free()
			b._err(id, r["error"], r["message"], r.get("hint", ""))
			return
		done[k] = b._ser(r["after"], 0)
	parent.add_child(n, true)
	b._send({"id": id, "ok": true, "result": {"path": str(n.get_path()), "type": type, "props": done}})


func _rm(b, id, args: Dictionary) -> void:
	var n := _target(b, id, str(args.get("path", "")))
	if n == null:
		return
	var tree: SceneTree = b.get_tree()
	if n == tree.root:
		b._err(id, "NODE_PROTECTED", "/root は消せません")
		return
	if (n.get_parent() == tree.root or n == tree.current_scene) and not bool(args.get("force", false)):
		b._err(id, "NODE_PROTECTED", "現在のシーンや autoload は、そのままでは消せません: %s" % n.get_path(), "--force で消します")
		return
	var path := str(n.get_path())
	var count := _size(n)
	n.get_parent().remove_child(n)
	n.queue_free()
	b._send({"id": id, "ok": true, "result": {"removed": path, "nodes": count}})


func _size(n: Node) -> int:
	var c := 1
	for x in n.get_children(true):
		c += _size(x)
	return c


func _set_cmd(b, id, args: Dictionary) -> void:
	var n := _target(b, id, str(args.get("path", "")))
	if n == null:
		return
	var props: Dictionary = args.get("props", {})
	if props.is_empty():
		b._err(id, "BAD_ARGS", "設定するプロパティがありません")
		return
	# 全部を先に確かめる（途中で失敗して、半分だけ変わらないように）
	var plan: Array = []
	for k in props:
		var r := _prepare(n, str(k), str(props[k]))
		if r.has("error"):
			b._err(id, r["error"], r["message"], r.get("hint", ""))
			return
		plan.append(r)
	var changed := {}
	var done: Array = []   # [{base, before}]
	for r in plan:
		var was = n.get(r["base"])
		if typeof(was) in [TYPE_ARRAY, TYPE_DICTIONARY]:
			was = was.duplicate()
		var res := _apply(n, r)
		if res.has("error"):
			# 型付きの配列のように、書いてみないと分からない失敗は、書き換えた分を戻す
			done.reverse()
			for d in done:
				n.set(d["base"], d["before"])
			b._err(id, res["error"], res["message"], res.get("hint", ""))
			return
		done.append({"base": r["base"], "before": was})
		changed[r["key"]] = {"before": b._ser(res["before"], 0), "after": b._ser(res["after"], 0)}
	b._send({"id": id, "ok": true, "result": {"path": str(n.get_path()), "changed": changed}})


func _assign(n: Node, key: String, raw: String) -> Dictionary:
	var r := _prepare(n, key, raw)
	return r if r.has("error") else _apply(n, r)


func _fail(code: String, message: String, hint: String = "") -> Dictionary:
	return {"error": code, "message": message, "hint": hint}


func _info(n: Object, name: String) -> Dictionary:
	for p in n.get_property_list():
		if str(p["name"]) == name and (int(p["usage"]) & (PROPERTY_USAGE_CATEGORY | PROPERTY_USAGE_GROUP | PROPERTY_USAGE_SUBGROUP)) == 0:
			return p
	return {}


# 書いてよいかと、値の変換
func _prepare(n: Node, key: String, raw: String) -> Dictionary:
	var parts := key.split(":")
	var base := parts[0]
	if base == "script" or parts.size() > 2:
		return _fail("PROP_FORBIDDEN", "%s は書けません" % key, "スクリプトの差し替えは任意のコードにあたります（exec を使ってください）")
	var p := _info(n, base)
	if p.is_empty():
		return _fail("NO_PROPERTY", "%s に %s というプロパティはありません" % [n.get_class(), base], "godra state <path> --fields で確かめられます")
	var type := int(p["type"])
	if type in [TYPE_OBJECT, TYPE_RID, TYPE_CALLABLE, TYPE_SIGNAL]:
		return _fail("PROP_FORBIDDEN", "%s はオブジェクト（リソースなど）のプロパティなので書けません" % base, "必要なら exec を使ってください")
	var cls := n.get_class()
	var read_only := (int(p["usage"]) & PROPERTY_USAGE_READ_ONLY) != 0
	if (int(p["usage"]) & PROPERTY_USAGE_SCRIPT_VARIABLE) == 0 and ClassDB.class_get_property_list(cls).any(func(x): return x["name"] == base):
		read_only = read_only or ClassDB.class_get_property_setter(cls, base) == &""
	if read_only:
		return _fail("PROP_READONLY", "%s は読み取り専用です" % base)
	if parts.size() == 2:
		if not (type in MATH_SUBS):
			return _fail("PROP_FORBIDDEN", "%s の中の値は書けません（ベクトルや色などの成分だけです）" % base)
		var cur = n.get(base)
		# 成分があることも、ここで確かめる（書き始めてから気付くと、半分だけ変わる）
		var part = n.get_indexed(NodePath(":" + key))
		if part == null:
			return _fail("NO_PROPERTY", "%s はありません" % key, "ベクトルは x, y、色は r, g, b, a などです")
		if typeof(part) != TYPE_INT and typeof(part) != TYPE_FLOAT:
			return _fail("PROP_FORBIDDEN", "%s は数値の成分ではないので書けません" % key, "%s の値を丸ごと指定してください" % base)
		var v = _number(raw)
		if v == null:
			return _fail("BAD_VALUE", "%s は数値で指定してください: %s" % [key, raw])
		return {"key": key, "base": base, "sub": parts[1], "value": v, "before": cur}
	var conv := _convert(type, p, raw)
	if conv.has("error"):
		return conv
	return {"key": key, "base": base, "sub": "", "value": conv["value"], "before": n.get(base)}


func _apply(n: Node, r: Dictionary) -> Dictionary:
	var before = n.get_indexed(NodePath(":" + r["key"])) if r["sub"] != "" else n.get(r["base"])
	if r["sub"] != "":
		if before == null:
			return _fail("NO_PROPERTY", "%s はありません" % r["key"])
		n.set_indexed(NodePath(":" + r["key"]), r["value"])
		return {"before": before, "after": n.get_indexed(NodePath(":" + r["key"]))}
	n.set(r["base"], r["value"])
	var after = n.get(r["base"])
	# 型付きの配列・辞書は、要素の型が合わないと黙って無視される。値を丸めるプロパティ（Range など）は、そのまま報告する
	if typeof(r["value"]) in [TYPE_ARRAY, TYPE_DICTIONARY] and typeof(after) == typeof(r["value"]) and after != r["value"]:
		return _fail("BAD_VALUE", "%s に入りませんでした（要素の型が合いません）" % r["base"])
	return {"before": before, "after": after}


func _number(s: String):
	var t := s.strip_edges()
	return t.to_float() if t.is_valid_float() else null


func _numbers(raw: String, counts: Array) -> Array:
	var t := raw.strip_edges()
	var i := t.find("(")
	if i >= 0 and t.ends_with(")"):
		t = t.substr(i + 1, t.length() - i - 2)
	var out: Array = []
	for part in t.split(","):
		var v = _number(part)
		if v == null:
			return []
		out.append(v)
	return out if out.size() in counts else []


# JSON の値（数・文字列・真偽・配列・辞書だけ。オブジェクトは作れない）
func _json(raw: String) -> Dictionary:
	var j := JSON.new()
	if j.parse(raw) != OK:
		return {}
	return {"v": _ints(j.data)}


# JSON の数は float になるので、整数のものは int に戻す（Array[int] などに入るように）
func _ints(v):
	if typeof(v) == TYPE_FLOAT and v == floorf(v) and absf(v) < 9e15:
		return int(v)
	if typeof(v) == TYPE_ARRAY:
		return v.map(_ints)
	if typeof(v) == TYPE_DICTIONARY:
		for k in v:
			v[k] = _ints(v[k])
	return v


func _convert(type: int, p: Dictionary, raw: String) -> Dictionary:
	var t := raw.strip_edges()
	var bad := _fail("BAD_VALUE", "%s の値が読めません: %s（型: %s）" % [p["name"], raw, type_string(type)])
	match type:
		TYPE_NIL:
			var j := _json(t)
			return {"value": j["v"] if j.has("v") else raw}
		TYPE_BOOL:
			if t.to_lower() in ["true", "1", "yes", "on"]:
				return {"value": true}
			if t.to_lower() in ["false", "0", "no", "off"]:
				return {"value": false}
			return bad
		TYPE_INT:
			if t.is_valid_int():
				return {"value": t.to_int()}
			if int(p.get("hint", 0)) == PROPERTY_HINT_ENUM:
				var next := 0
				for item in str(p["hint_string"]).split(","):
					var kv := item.split(":")
					var num := kv[1].to_int() if kv.size() > 1 else next
					next = num + 1
					if kv[0].to_lower().replace(" ", "_") == t.to_lower().replace(" ", "_"):
						return {"value": num}
				return _fail("BAD_VALUE", "%s は次のどれかです: %s" % [p["name"], p["hint_string"]])
			return bad
		TYPE_FLOAT:
			var f = _number(t)
			return bad if f == null else {"value": f}
		TYPE_STRING:
			return {"value": raw}
		TYPE_STRING_NAME:
			return {"value": StringName(raw)}
		TYPE_NODE_PATH:
			return {"value": NodePath(raw)}
		TYPE_VECTOR2, TYPE_VECTOR2I:
			var a := _numbers(t, [2])
			if a.is_empty():
				return bad
			var v2 := Vector2(a[0], a[1])
			return {"value": v2 if type == TYPE_VECTOR2 else Vector2i(v2)}
		TYPE_VECTOR3, TYPE_VECTOR3I:
			var a := _numbers(t, [3])
			if a.is_empty():
				return bad
			var v3 := Vector3(a[0], a[1], a[2])
			return {"value": v3 if type == TYPE_VECTOR3 else Vector3i(v3)}
		TYPE_VECTOR4, TYPE_VECTOR4I:
			var a := _numbers(t, [4])
			if a.is_empty():
				return bad
			var v4 := Vector4(a[0], a[1], a[2], a[3])
			return {"value": v4 if type == TYPE_VECTOR4 else Vector4i(v4)}
		TYPE_RECT2, TYPE_RECT2I:
			var a := _numbers(t, [4])
			if a.is_empty():
				return bad
			var r := Rect2(a[0], a[1], a[2], a[3])
			return {"value": r if type == TYPE_RECT2 else Rect2i(r)}
		TYPE_QUATERNION:
			var a := _numbers(t, [4])
			return bad if a.is_empty() else {"value": Quaternion(a[0], a[1], a[2], a[3])}
		TYPE_COLOR:
			var a := _numbers(t, [3, 4])
			if not a.is_empty():
				return {"value": Color(a[0], a[1], a[2], a[3] if a.size() == 4 else 1.0)}
			var none := Color(-1, -1, -1, -1)
			var c := Color.from_string(t, none)
			return bad if c == none else {"value": c}
		TYPE_ARRAY, TYPE_DICTIONARY, TYPE_PACKED_STRING_ARRAY, TYPE_PACKED_INT32_ARRAY, TYPE_PACKED_INT64_ARRAY, TYPE_PACKED_FLOAT32_ARRAY, TYPE_PACKED_FLOAT64_ARRAY:
			var j := _json(t)
			var want := TYPE_DICTIONARY if type == TYPE_DICTIONARY else TYPE_ARRAY
			if not j.has("v") or typeof(j["v"]) != want:
				return bad
			return {"value": j["v"] if type in [TYPE_ARRAY, TYPE_DICTIONARY] else type_convert(j["v"], type)}
	return _fail("PROP_FORBIDDEN", "%s の型（%s）は書けません" % [p["name"], type_string(type)], "必要なら exec を使ってください")
