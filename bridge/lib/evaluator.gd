extends RefCounted
# 式とコードの評価（exec / step の --until・--report / wait_for の --expr）。
# 持ち主: bridge.gd が 1 つ作る（Evaluator.new(self)）。b は、そのブリッジのノード。
#   - 読む: b.get_tree()、b._cap（エラーを集めるロガー。拡張も b._cap.begin() / end() を使うので、持ち主は bridge.gd）
#   - 書く: なし
# 拡張は b._make_evaluator / b._eval を呼ぶ（bridge.gd の窓口がここへ渡す）。ブリッジの外へは、この lib を直接見せない。

const EXEC_HEADER_LINES := 6   # compile() が組むスクリプトの、ユーザーのコードより前の行数（エラーの行番号を引く）

const Serialize := preload("serialize.gd")

var b   # ブリッジのノード（bridge.gd）


func _init(owner) -> void:
	b = owner


# exec のエラーを集めるロガー
class Cap extends Logger:
	var mutex := Mutex.new()
	var errors: Array = []
	var capturing := false
	func _log_error(function, file, line, code, rationale, editor_notify, error_type, script_backtraces) -> void:
		mutex.lock()
		if capturing:
			errors.append({"file": str(file), "line": int(line), "message": str(rationale) if str(rationale) != "" else str(code)})
		mutex.unlock()
	func begin() -> void:
		mutex.lock(); errors = []; capturing = true; mutex.unlock()
	func end() -> Array:
		mutex.lock(); capturing = false; var out := errors.duplicate(); mutex.unlock()
		return out


func compile(body: String, as_expression: bool) -> Dictionary:
	var src := "extends RefCounted\nvar tree: SceneTree\nvar root: Node; var is_void: Callable\nfunc get_tree() -> SceneTree:\n\treturn tree\nfunc run():\n"
	if as_expression:
		src += "\treturn (%s)\n" % body
	else:
		for line in body.split("\n"):
			src += "\t%s\n" % line
		src += "\tpass\n"
	var script := GDScript.new()
	script.source_code = src
	b._cap.begin()
	var err := script.reload()
	var errors: Array = b._cap.end()
	return {"ok": err == OK and errors.is_empty(), "script": script, "errors": errors}


func fmt_errors(errors: Array) -> String:
	var lines: Array = []
	for e in errors:
		var ln := int(e["line"]) - EXEC_HEADER_LINES
		lines.append(("%d 行目: %s" % [ln, e["message"]]) if ln >= 1 else str(e["message"]))
	return "\n".join(lines)


# コードの最上位（文字列・コメント・括弧の外）を調べる。
# assign: 代入がある / dot: 最後の「.」の位置 / open: 最後の「(」の位置 / tail: その「(」の対が末尾 / chain: 空白や演算子の無い 1 つの呼び出し連鎖
func scan(code: String) -> Dictionary:
	var r := {"assign": false, "dot": -1, "open": -1, "tail": false, "chain": true}
	var depth := 0
	var quote := ""
	var i := 0
	while i < code.length():
		var ch := code[i]
		if quote != "":
			if ch == "\\":
				i += 1
			elif ch == quote:
				quote = ""
		elif ch == "\"" or ch == "'":
			quote = ch
		elif ch == "#":
			r["chain"] = false
			while i + 1 < code.length() and code[i + 1] != "\n":
				i += 1
		elif ch in "([{":
			if depth == 0 and ch == "(":
				r["open"] = i
			depth += 1
		elif ch in ")]}":
			depth -= 1
			if depth == 0 and ch == ")" and i == code.length() - 1:
				r["tail"] = true
		elif depth == 0:
			if ch == ".":
				r["dot"] = i
			elif ch == "=":
				var prev := code.substr(maxi(0, i - 1), 1)
				var shift := code.substr(maxi(0, i - 2), 2)
				if code.substr(i + 1, 1) == "=":
					i += 1
				elif not (prev in "!<>") or shift == "<<" or shift == ">>":
					r["assign"] = true
			if not (ch == "." or ch == "_" or ch == "$" or ch == "%" or ch == "/" or ("a" + ch).is_valid_identifier()):
				r["chain"] = false
		i += 1
	return r


# 文らしい（式として読むと必ず失敗する）コードか。先に式として読むと、そのたびに godot.log へ Parse Error が出るので、見分ける
func looks_like_statement(code: String) -> bool:
	if code.contains("\n"):
		return true
	var re := RegEx.new()
	re.compile("^\\s*(var|const|for|while|if|elif|else|match|return|pass|break|continue|assert)\\b")
	return re.search(code) != null or scan(code)["assign"]


# 戻り値の無い組み込みメソッド（grab_focus など）を「式」として呼ぶと、呼んだあとに RUNTIME_ERROR になる。
# `相手.メソッド(引数)` の 1 つの呼び出しで、その名前がどこかの組み込みクラスの戻り値なしメソッドなら、
# 実行時の相手を見て、値を受け取らずに呼ぶ形を作る。当てはまらなければ空。
func void_safe_body(code: String) -> String:
	var src := code.strip_edges()
	if src.begins_with("return "):
		src = src.substr(7).strip_edges()
	if src.contains("\n"):
		return ""
	var s := scan(src)
	var dot: int = s["dot"]
	var open: int = s["open"]
	if not s["tail"] or dot < 1 or open <= dot + 1:
		return ""
	var recv := src.substr(0, dot)
	var name := src.substr(dot + 1, open - dot - 1)
	if not name.is_valid_identifier() or not scan(recv + ".x")["chain"] or not any_void_method(name):
		return ""
	var call := "__o.%s" % src.substr(dot + 1)
	# 値を返すほうを 1 行目に置く（固まったときの「exec の N 行目」がずれないように）
	return "var __o = (%s); if not is_void.call(__o, \"%s\"): return %s\n%s\nreturn null" % [recv, name, call, call]


func any_void_method(name: String) -> bool:
	for cls in ClassDB.get_class_list():
		if is_void_in(cls, name):
			return true
	return false


func is_void_in(cls: StringName, name: String) -> bool:
	if not ClassDB.class_has_method(cls, name):
		return false
	for m in ClassDB.class_get_method_list(cls):
		if m["name"] == name:
			var ret: Dictionary = m["return"]
			return ret["type"] == TYPE_NIL and (int(ret["usage"]) & PROPERTY_USAGE_NIL_IS_VARIANT) == 0
	return false


# 実行時の相手が、そのメソッドを戻り値なしで持つか。スクリプトが同じ名前を定義していれば、値がありうるので false
func is_void_call(obj: Variant, name: String) -> bool:
	if not (obj is Object) or not is_void_in(obj.get_class(), name):
		return false
	var script: Script = obj.get_script()
	return script == null or not script.get_script_method_list().any(func(m): return m["name"] == name)


func exec(code: String) -> Dictionary:
	var c := {"ok": false}
	var safe := void_safe_body(code)
	if safe != "":
		c = compile(safe, false)
	if not c["ok"]:
		safe = ""
		var stmt_first := looks_like_statement(code)
		c = compile(code, not stmt_first)
		if not c["ok"]:
			var c2 := compile(code, stmt_first)
			if not c2["ok"]:
				# 文として読んだ側のエラーを見せる（式として読むのは、文でなかったときの保険）
				var stmt_c: Dictionary = c if stmt_first else c2
				var expr_c: Dictionary = c2 if stmt_first else c
				var errs: Array = stmt_c["errors"] if not (stmt_c["errors"] as Array).is_empty() else expr_c["errors"]
				return {"error": {"code": "COMPILE_ERROR", "message": fmt_errors(errs) if not errs.is_empty() else "コンパイルできません"}}
			c = c2
	var obj = c["script"].new()
	obj.tree = b.get_tree()
	obj.root = b.get_tree().root
	if safe != "":
		obj.is_void = is_void_call
	b._cap.begin()
	var value = obj.run()
	var errors: Array = b._cap.end()
	if not errors.is_empty():
		if safe != "":  # 作り替えたコードの行番号は、元の 1 行目に直す
			for e in errors:
				if int(e["line"]) > EXEC_HEADER_LINES:
					e["line"] = EXEC_HEADER_LINES + 1
		return {"error": {"code": "RUNTIME_ERROR", "message": fmt_errors(errors)}}
	return {"value": Serialize.ser(value, 0)}


func make_evaluator(code: String) -> Dictionary:
	var c := compile(code, true)
	if not c["ok"]:
		return {"error": fmt_errors(c["errors"]) if not (c["errors"] as Array).is_empty() else "コンパイルできません"}
	var obj = c["script"].new()
	obj.tree = b.get_tree()
	obj.root = b.get_tree().root
	return {"obj": obj}


func eval(obj) -> Dictionary:
	b._cap.begin()
	var v = obj.run()
	var errors: Array = b._cap.end()
	if not errors.is_empty():
		return {"error": fmt_errors(errors)}
	return {"value": v}

