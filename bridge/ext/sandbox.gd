extends RefCounted
# godra の拡張: 許可したものだけを動かす、読み取り用の小さな式の評価器（sandbox_eval）。
# GDScript としてコンパイルしない。字句解析 → 構文木 → 評価を自前で行い、呼べる名前・関数・メソッドは、下の表（許可リスト）だけ。
# 代入・文・new・ラムダ・load は、構文として存在しない。FileAccess / OS / ClassDB などのクラス名は、名前として解決しない。
# できることと、残る穴（プロパティのゲッター、利用者が許したメソッドの中身）は docs/features/mcp-plus.md。

const COMMANDS := ["sandbox_eval"]
const MAX_SOURCE := 4000
const MAX_DEPTH := 48

# クラス（is_class で見る。親クラスの分も使える）→ 呼べるメソッド。どれも、状態を変えない
const METHODS := {
	"Object": ["get_class", "is_class", "has_method", "has_signal", "get_instance_id"],
	"SceneTree": ["get_nodes_in_group", "get_first_node_in_group", "get_node_count", "get_node_count_in_group", "get_frame", "has_group"],
	"Node": ["get_node", "get_node_or_null", "has_node", "get_parent", "get_child", "get_children", "get_child_count", "get_index", "get_path", "get_tree", "get_groups",
		"is_in_group", "is_inside_tree", "find_child", "find_children", "is_ancestor_of", "get_viewport", "get_window", "is_node_ready", "is_processing", "is_physics_processing", "can_process"],
	"CanvasItem": ["is_visible_in_tree", "get_global_mouse_position", "get_local_mouse_position", "get_viewport_rect", "get_global_transform", "get_global_transform_with_canvas"],
	"Node2D": ["to_local", "to_global", "get_angle_to"],
	"Node3D": ["to_local", "to_global", "is_visible_in_tree"],
	"Control": ["get_global_rect", "get_rect", "has_focus", "get_minimum_size", "get_combined_minimum_size"],
	"Viewport": ["get_visible_rect", "gui_get_focus_owner", "gui_get_hovered_control", "get_mouse_position", "get_camera_2d", "get_camera_3d"],
	"Camera3D": ["unproject_position", "is_position_behind"],
	"Timer": ["is_stopped"],
	"AnimationPlayer": ["is_playing", "has_animation", "get_animation_list"],
	"AnimatedSprite2D": ["is_playing"],
	"AudioStreamPlayer": ["get_playback_position"],
	"Area2D": ["get_overlapping_bodies", "get_overlapping_areas", "has_overlapping_bodies", "has_overlapping_areas"],
	"Area3D": ["get_overlapping_bodies", "get_overlapping_areas", "has_overlapping_bodies", "has_overlapping_areas"],
	"CharacterBody2D": ["is_on_floor", "is_on_wall", "is_on_ceiling", "get_slide_collision_count"],
	"CharacterBody3D": ["is_on_floor", "is_on_wall", "is_on_ceiling", "get_slide_collision_count"],
	"RayCast2D": ["is_colliding", "get_collider", "get_collision_point"],
	"RayCast3D": ["is_colliding", "get_collider", "get_collision_point"],
	"TileMapLayer": ["get_cell_source_id", "get_cell_atlas_coords", "local_to_map", "map_to_local", "get_used_cells"],
	"ItemList": ["get_item_text", "is_selected", "get_selected_items"],
	"OptionButton": ["get_item_text", "get_selected_id"],
	"TabBar": ["get_tab_title"],
	"RichTextLabel": ["get_parsed_text"],
	"Engine": ["get_frames_per_second", "get_process_frames", "get_physics_frames", "get_version_info", "is_editor_hint"],
	"Input": ["is_action_pressed", "is_key_pressed", "is_mouse_button_pressed", "get_action_strength", "get_axis", "get_vector"],
	"InputMap": ["has_action", "get_actions"],
	"Time": ["get_ticks_msec", "get_ticks_usec"],
	"ProjectSettings": ["has_setting", "get_setting"],
}

# 組み込み型 → 呼べるメソッド（値を変えるものは入れない）
const TEXT_METHODS := ["length", "begins_with", "ends_with", "contains", "find", "to_lower", "to_upper", "strip_edges", "substr", "split", "is_empty", "to_int", "to_float", "trim_prefix", "trim_suffix", "get_file", "get_slice"]
const ARRAY_METHODS := ["size", "is_empty", "has", "find", "count", "front", "back", "min", "max", "slice"]
const DICT_METHODS := ["size", "is_empty", "has", "keys", "values", "get"]
const VEC_METHODS := ["length", "length_squared", "distance_to", "distance_squared_to", "normalized", "dot", "abs", "sign", "floor", "round", "ceil", "angle", "angle_to"]
const RECT_METHODS := ["has_point", "get_center", "get_area", "intersects", "encloses", "has_area"]
const XF_METHODS := ["get_origin", "get_rotation", "get_scale", "affine_inverse"]

const FUNCS := ["str", "len", "int", "float", "bool", "abs", "sign", "min", "max", "clamp", "round", "floor", "ceil", "sqrt", "pow", "fmod", "posmod", "snapped", "lerp",
	"is_equal_approx", "is_zero_approx", "is_instance_valid", "typeof", "get_tree", "get_node", "Vector2", "Vector2i", "Vector3", "Vector3i", "Rect2", "Color"]
const CONSTS := {"true": true, "false": false, "null": null, "PI": PI, "TAU": TAU, "INF": INF, "NAN": NAN}

# 利用者の許可リストに書いてあっても、呼ばない（許可の確認を迂回できる・何でもできてしまうもの）
const NEVER := ["call", "callv", "call_deferred", "call_thread_safe", "call_group", "call_group_flags", "propagate_call", "set", "set_deferred", "set_indexed", "set_script", "set_meta", "set_thread_safe",
	"rpc", "rpc_id", "free", "queue_free", "emit_signal", "connect", "disconnect", "add_child", "add_sibling", "remove_child", "reparent", "replace_by", "notification", "propagate_notification",
	"quit", "change_scene_to_file", "change_scene_to_packed", "reload_current_scene", "unload_current_scene", "instantiate", "new", "bind", "bindv"]

const TWO_CHAR := ["==", "!=", "<=", ">=", "&&", "||"]
const ONE_CHAR := "+-*/%<>()[]{},.:!"

var _err := {}          # 最初のエラー {code, message, hint}
var _toks: Array = []   # {t: "num"|"str"|"id"|"op"|"end", v}
var _i := 0
var _tree: SceneTree
var _allow: Array = []  # 利用者が足した {cls, method}


func handle(b, id, _cmd: String, args: Dictionary) -> void:
	_err = {}
	_tree = b.get_tree()
	_allow = []
	for a in args.get("allow", []):
		var s := str(a).strip_edges()
		var dot := s.rfind(".")
		if dot > 0:
			_allow.append({"cls": s.substr(0, dot), "method": s.substr(dot + 1)})
	var src := str(args.get("code", ""))
	var ast = _parse(src)
	if _err.is_empty():
		b._cap.begin()
		var v = _ev(ast, 0)
		var errors: Array = b._cap.end()
		if _err.is_empty() and not errors.is_empty():
			_fail("RUNTIME_ERROR", str(errors[0]["message"]))
		if _err.is_empty():
			b._send({"id": id, "ok": true, "result": {"value": b._ser(v, 0), "sandbox": true}})
			return
	b._err(id, str(_err["code"]), str(_err["message"]), str(_err.get("hint", "")))


func _fail(code: String, message: String, hint: String = ""):
	if _err.is_empty():
		_err = {"code": code, "message": message, "hint": hint}
	return null


# ---------------------------------------------------------------- 字句解析

func _is_id(c: int, first: bool) -> bool:
	return c == 95 or (c >= 65 and c <= 90) or (c >= 97 and c <= 122) or c > 127 or (not first and c >= 48 and c <= 57)


func _lex(src: String) -> void:
	_toks = []
	_i = 0
	var i := 0
	var n := src.length()
	while i < n:
		var ch := src[i]
		var c := src.unicode_at(i)
		if ch == " " or ch == "\t" or ch == "\n" or ch == "\r":
			i += 1
		elif c >= 48 and c <= 57:
			var j := i
			while j < n and (src.unicode_at(j) >= 48 and src.unicode_at(j) <= 57):
				j += 1
			var is_f := false
			if j + 1 < n and src[j] == "." and src.unicode_at(j + 1) >= 48 and src.unicode_at(j + 1) <= 57:
				is_f = true
				j += 1
				while j < n and (src.unicode_at(j) >= 48 and src.unicode_at(j) <= 57):
					j += 1
			if j < n and _is_id(src.unicode_at(j), true):
				_fail("SANDBOX_SYNTAX", "数値が読めません: %s" % src.substr(i, j - i + 1))
				return
			var t := src.substr(i, j - i)
			_toks.append({"t": "num", "v": t.to_float() if is_f else t.to_int()})
			i = j
		elif _is_id(c, true):
			var j := i
			while j < n and _is_id(src.unicode_at(j), false):
				j += 1
			_toks.append({"t": "id", "v": src.substr(i, j - i)})
			i = j
		elif ch == "\"" or ch == "'":
			var out := ""
			var j := i + 1
			while j < n and src[j] != ch:
				if src[j] == "\\" and j + 1 < n:
					j += 1
					match src[j]:
						"n": out += "\n"
						"t": out += "\t"
						_: out += src[j]
				else:
					out += src[j]
				j += 1
			if j >= n:
				_fail("SANDBOX_SYNTAX", "文字列が閉じていません")
				return
			_toks.append({"t": "str", "v": out})
			i = j + 1
		elif TWO_CHAR.has(src.substr(i, 2)):
			_toks.append({"t": "op", "v": src.substr(i, 2)})
			i += 2
		elif ONE_CHAR.contains(ch):
			_toks.append({"t": "op", "v": ch})
			i += 1
		else:
			_fail("SANDBOX_SYNTAX", "使えない文字です: %s（%d 文字目）" % [ch, i + 1], "サンドボックスで使えるのは、値を読む式だけです。代入（=）や文は書けません")
			return
	_toks.append({"t": "end", "v": ""})


# ---------------------------------------------------------------- 構文解析（木は [種類, …] の配列）

func _parse(src: String):
	if src.strip_edges() == "":
		return _fail("SANDBOX_SYNTAX", "式がありません")
	if src.length() > MAX_SOURCE:
		return _fail("SANDBOX_SYNTAX", "式が長すぎます（%d 文字まで）" % MAX_SOURCE)
	_lex(src)
	if not _err.is_empty():
		return null
	var e = _p_expr(0)
	if _err.is_empty() and _toks[_i]["t"] != "end":
		return _fail("SANDBOX_SYNTAX", "式の途中に、読めないものがあります: %s" % _toks[_i]["v"], "サンドボックスで使えるのは、値を読む 1 つの式だけです（var / for / return などの文は書けません）")
	return e


func _is_op(v: String) -> bool:
	return _toks[_i]["t"] == "op" and _toks[_i]["v"] == v


func _is_kw(v: String) -> bool:
	return _toks[_i]["t"] == "id" and _toks[_i]["v"] == v


func _want(v: String) -> bool:
	if _is_op(v):
		_i += 1
		return true
	_fail("SANDBOX_SYNTAX", "%s が必要です（いまは %s）" % [v, _toks[_i]["v"] if _toks[_i]["t"] != "end" else "式の終わり"])
	return false


func _p_expr(d: int):
	if d > MAX_DEPTH:
		return _fail("SANDBOX_SYNTAX", "入れ子が深すぎます")
	var a = _p_or(d)
	if _err.is_empty() and _is_kw("if"):
		_i += 1
		var c = _p_or(d)
		if not _is_kw("else"):
			return _fail("SANDBOX_SYNTAX", "else が必要です")
		_i += 1
		return ["if", c, a, _p_expr(d + 1)]
	return a


func _p_or(d: int):
	var a = _p_and(d)
	while _err.is_empty() and (_is_kw("or") or _is_op("||")):
		_i += 1
		a = ["or", a, _p_and(d)]
	return a


func _p_and(d: int):
	var a = _p_not(d)
	while _err.is_empty() and (_is_kw("and") or _is_op("&&")):
		_i += 1
		a = ["and", a, _p_not(d)]
	return a


func _p_not(d: int):
	if d > MAX_DEPTH:
		return _fail("SANDBOX_SYNTAX", "入れ子が深すぎます")
	if _is_kw("not") or _is_op("!"):
		_i += 1
		return ["not", _p_not(d + 1)]
	return _p_cmp(d)


func _p_cmp(d: int):
	var a = _p_add(d)
	while _err.is_empty():
		if _toks[_i]["t"] == "op" and ["==", "!=", "<", ">", "<=", ">="].has(_toks[_i]["v"]):
			var op: String = _toks[_i]["v"]
			_i += 1
			a = ["bin", op, a, _p_add(d)]
		elif _is_kw("in"):
			_i += 1
			a = ["bin", "in", a, _p_add(d)]
		elif _is_kw("not") and _toks[_i + 1]["t"] == "id" and _toks[_i + 1]["v"] == "in":
			_i += 2
			a = ["not", ["bin", "in", a, _p_add(d)]]
		else:
			break
	return a


func _p_add(d: int):
	var a = _p_mul(d)
	while _err.is_empty() and (_is_op("+") or _is_op("-")):
		var op: String = _toks[_i]["v"]
		_i += 1
		a = ["bin", op, a, _p_mul(d)]
	return a


func _p_mul(d: int):
	var a = _p_unary(d)
	while _err.is_empty() and (_is_op("*") or _is_op("/") or _is_op("%")):
		var op: String = _toks[_i]["v"]
		_i += 1
		a = ["bin", op, a, _p_unary(d)]
	return a


func _p_unary(d: int):
	if d > MAX_DEPTH:
		return _fail("SANDBOX_SYNTAX", "入れ子が深すぎます")
	if _is_op("-"):
		_i += 1
		return ["neg", _p_unary(d + 1)]
	return _p_postfix(d)


func _p_args(d: int, close: String) -> Array:
	var out: Array = []
	while _err.is_empty() and not _is_op(close):
		out.append(_p_expr(d + 1))
		if _is_op(","):
			_i += 1
		elif not _is_op(close):
			_want(close)
	if _err.is_empty():
		_i += 1
	return out


func _p_postfix(d: int):
	var a = _p_primary(d)
	while _err.is_empty():
		if _is_op("."):
			_i += 1
			if _toks[_i]["t"] != "id":
				return _fail("SANDBOX_SYNTAX", ". の後ろに名前が必要です")
			var name: String = _toks[_i]["v"]
			_i += 1
			if _is_op("("):
				_i += 1
				a = ["call", a, name, _p_args(d, ")")]
			else:
				a = ["prop", a, name]
		elif _is_op("["):
			_i += 1
			var k = _p_expr(d + 1)
			if not _want("]"):
				return null
			a = ["index", a, k]
		elif _is_op("("):
			return _fail("SANDBOX_DENIED", "値を関数として呼ぶことはできません")
		else:
			break
	return a


func _p_primary(d: int):
	var t: Dictionary = _toks[_i]
	match str(t["t"]):
		"num", "str":
			_i += 1
			return ["lit", t["v"]]
		"id":
			_i += 1
			if ["if", "else", "and", "or", "not", "in", "var", "const", "func", "for", "while", "match", "return", "pass", "class", "await", "as", "is"].has(t["v"]):
				return _fail("SANDBOX_SYNTAX", "ここに %s は書けません" % t["v"], "サンドボックスで使えるのは、値を読む 1 つの式だけです")
			if _is_op("("):
				_i += 1
				return ["fn", t["v"], _p_args(d, ")")]
			return ["name", t["v"]]
		"op":
			if t["v"] == "(":
				_i += 1
				var e = _p_expr(d + 1)
				return e if _want(")") else null
			if t["v"] == "[":
				_i += 1
				return ["array", _p_args(d, "]")]
			if t["v"] == "{":
				_i += 1
				var pairs: Array = []
				while _err.is_empty() and not _is_op("}"):
					var k = _p_expr(d + 1)
					if not _want(":"):
						return null
					pairs.append([k, _p_expr(d + 1)])
					if _is_op(","):
						_i += 1
					elif not _is_op("}"):
						_want("}")
				if _err.is_empty():
					_i += 1
				return ["dict", pairs]
	return _fail("SANDBOX_SYNTAX", "値が必要です（いまは %s）" % (t["v"] if t["t"] != "end" else "式の終わり"))


# ---------------------------------------------------------------- 評価

func _num(v) -> bool:
	return typeof(v) == TYPE_INT or typeof(v) == TYPE_FLOAT


func _ev(e, d: int):
	if not _err.is_empty() or e == null:
		return null
	if d > MAX_DEPTH * 8:
		return _fail("SANDBOX_SYNTAX", "入れ子が深すぎます")
	match str(e[0]):
		"lit":
			return e[1]
		"name":
			return _name(e[1])
		"if":
			var c = _ev(e[1], d + 1)
			return _ev(e[2] if c else e[3], d + 1) if _err.is_empty() else null
		"or":
			var a = _ev(e[1], d + 1)
			return true if a else bool(_truthy(_ev(e[2], d + 1)))
		"and":
			var a = _ev(e[1], d + 1)
			return bool(_truthy(_ev(e[2], d + 1))) if a else false
		"not":
			return not _truthy(_ev(e[1], d + 1))
		"neg":
			var v = _ev(e[1], d + 1)
			return -v if _err.is_empty() else null
		"array":
			var out: Array = []
			for x in e[1]:
				out.append(_ev(x, d + 1))
			return out
		"dict":
			var dd := {}
			for p in e[1]:
				dd[_ev(p[0], d + 1)] = _ev(p[1], d + 1)
			return dd
		"bin":
			var a = _ev(e[2], d + 1)
			var c = _ev(e[3], d + 1)
			return _bin(e[1], a, c) if _err.is_empty() else null
		"prop":
			var o = _ev(e[1], d + 1)
			return _prop(o, e[2]) if _err.is_empty() else null
		"index":
			var o = _ev(e[1], d + 1)
			var k = _ev(e[2], d + 1)
			if not _err.is_empty():
				return null
			if typeof(o) == TYPE_OBJECT:
				return _prop(o, str(k))
			return o[k]
		"fn":
			var args := _args(e[2], d)
			return _fn(e[1], args) if _err.is_empty() else null
		"call":
			var o = _ev(e[1], d + 1)
			var args := _args(e[3], d)
			return _call(o, e[2], args) if _err.is_empty() else null
	return _fail("SANDBOX_SYNTAX", "読めない式です")


func _truthy(v) -> bool:
	return true if v else false


func _args(list: Array, d: int) -> Array:
	var out: Array = []
	for x in list:
		out.append(_ev(x, d + 1))
	return out


func _bin(op: String, a, c):
	match op:
		"==": return a == c
		"!=": return a != c
		"<": return a < c
		">": return a > c
		"<=": return a <= c
		">=": return a >= c
		"in": return a in c
		"+": return a + c
		"-": return a - c
		"*": return a * c
		"/":
			if typeof(c) == TYPE_INT and c == 0:
				return _fail("RUNTIME_ERROR", "0 で割っています")
			return a / c
		"%":
			# 文字列の書式（"%999999999d" % 1）は、メモリを食い尽くせるので使わせない
			if typeof(a) != TYPE_INT or typeof(c) != TYPE_INT:
				return _fail("SANDBOX_DENIED", "% は整数どうしだけで使えます（文字列の書式には使えません）")
			if c == 0:
				return _fail("RUNTIME_ERROR", "0 で割っています")
			return a % c
	return null


func _name(n: String):
	if CONSTS.has(n):
		return CONSTS[n]
	match n:
		"tree": return _tree
		"root": return _tree.root
		"scene": return _tree.current_scene
		"Engine": return Engine
		"Input": return Input
		"InputMap": return InputMap
		"Time": return Time
		"ProjectSettings": return ProjectSettings
	# autoload は、GDScript と同じく名前で引ける
	if ProjectSettings.has_setting("autoload/" + n):
		var a := _tree.root.get_node_or_null(NodePath(n))
		if a != null:
			return a
	return _fail("SANDBOX_DENIED", "%s は、サンドボックスでは使えない名前です" % n, "使える名前: tree, root, scene, autoload の名前, Engine, Input, InputMap, Time, ProjectSettings")


func _prop(o, name: String):
	if typeof(o) == TYPE_NIL:
		return _fail("RUNTIME_ERROR", "null の %s は読めません" % name)
	if typeof(o) == TYPE_OBJECT:
		if not is_instance_valid(o):
			return _fail("RUNTIME_ERROR", "解放済みのオブジェクトの %s は読めません" % name)
		if not (name in o):
			return _fail("RUNTIME_ERROR", "%s に %s というプロパティはありません" % [o.get_class(), name])
		return o.get(name)
	return o[name]


func _methods_of(o) -> Array:
	match typeof(o):
		TYPE_OBJECT:
			var out: Array = []
			for c in METHODS:
				if o.is_class(c) or (c == "Engine" and o == Engine) or (c == "Input" and o == Input) or (c == "InputMap" and o == InputMap) or (c == "Time" and o == Time) or (c == "ProjectSettings" and o == ProjectSettings):
					out.append_array(METHODS[c])
			return out
		TYPE_STRING, TYPE_STRING_NAME, TYPE_NODE_PATH:
			return TEXT_METHODS
		TYPE_DICTIONARY:
			return DICT_METHODS
		TYPE_VECTOR2, TYPE_VECTOR2I, TYPE_VECTOR3, TYPE_VECTOR3I:
			return VEC_METHODS
		TYPE_RECT2, TYPE_RECT2I:
			return RECT_METHODS
		TYPE_TRANSFORM2D:
			return XF_METHODS
		TYPE_COLOR:
			return ["to_html"]
	return ARRAY_METHODS if typeof(o) >= TYPE_ARRAY else []


func _user_allowed(o: Object, method: String) -> bool:
	if NEVER.has(method):
		return false
	for a in _allow:
		if a["method"] != method:
			continue
		if o.is_class(a["cls"]):
			return true
		var sc = o.get_script()
		while sc != null:
			if str(sc.get_global_name()) == a["cls"]:
				return true
			sc = sc.get_base_script()
	return false


func _call(o, method: String, args: Array):
	if typeof(o) == TYPE_NIL:
		return _fail("RUNTIME_ERROR", "null の %s() は呼べません" % method)
	var is_obj := typeof(o) == TYPE_OBJECT
	if is_obj and not is_instance_valid(o):
		return _fail("RUNTIME_ERROR", "解放済みのオブジェクトの %s() は呼べません" % method)
	var ok := _methods_of(o).has(method)
	if not ok and is_obj:
		ok = _user_allowed(o, method)
	if not ok:
		var kind: String = o.get_class() if is_obj else type_string(typeof(o))
		return _fail("SANDBOX_DENIED", "%s.%s() は、サンドボックスで許可されていません" % [kind, method],
			"呼べるもの: %s。ゲームのメソッドを許すには GODRA_MCP_SANDBOX_ALLOW に <クラス>.<メソッド> を足します" % ", ".join(PackedStringArray(_methods_of(o))))
	if is_obj:
		if not o.has_method(method):
			return _fail("RUNTIME_ERROR", "%s に %s() はありません" % [o.get_class(), method])
		return o.callv(method, args)
	var recv = str(o) if typeof(o) == TYPE_STRING_NAME or typeof(o) == TYPE_NODE_PATH else o
	return Callable.create(recv, StringName(method)).callv(args)


func _fn(name: String, a: Array):
	if not FUNCS.has(name):
		return _fail("SANDBOX_DENIED", "%s() は、サンドボックスで許可されていません" % name, "使える関数: %s" % ", ".join(PackedStringArray(FUNCS)))
	var n := a.size()
	if name == "str":
		var s := ""
		for x in a:
			s += str(x)
		return s
	if name == "min" or name == "max":
		if n < 2 or not a.all(_num):
			return _fail("RUNTIME_ERROR", "%s() には、2 つ以上の数値が必要です" % name)
		return a.min() if name == "min" else a.max()
	var want := {"get_tree": [0, 0], "clamp": [3, 3], "lerp": [3, 3], "pow": [2, 2], "fmod": [2, 2], "posmod": [2, 2], "snapped": [2, 2], "is_equal_approx": [2, 2],
		"Vector2": [2, 2], "Vector2i": [2, 2], "Vector3": [3, 3], "Vector3i": [3, 3], "Rect2": [4, 4], "Color": [3, 4]}
	var w: Array = want.get(name, [1, 1])
	if n < w[0] or n > w[1]:
		return _fail("RUNTIME_ERROR", "%s() の引数は %d 個です（いまは %d 個）" % [name, w[0], n])
	match name:
		"get_tree": return _tree
		"get_node": return _tree.root.get_node_or_null(NodePath(str(a[0])))
		"len": return len(a[0])
		"int": return int(a[0])
		"float": return float(a[0])
		"bool": return _truthy(a[0])
		"abs": return abs(a[0])
		"sign": return sign(a[0])
		"clamp": return clamp(a[0], a[1], a[2])
		"round": return round(a[0])
		"floor": return floor(a[0])
		"ceil": return ceil(a[0])
		"sqrt": return sqrt(a[0])
		"pow": return pow(a[0], a[1])
		"fmod": return fmod(a[0], a[1])
		"posmod": return posmod(a[0], a[1]) if a[1] != 0 else _fail("RUNTIME_ERROR", "0 で割っています")
		"snapped": return snapped(a[0], a[1])
		"lerp": return lerp(a[0], a[1], a[2])
		"is_equal_approx": return is_equal_approx(a[0], a[1])
		"is_zero_approx": return is_zero_approx(a[0])
		"is_instance_valid": return is_instance_valid(a[0])
		"typeof": return typeof(a[0])
		"Vector2": return Vector2(a[0], a[1])
		"Vector2i": return Vector2i(a[0], a[1])
		"Vector3": return Vector3(a[0], a[1], a[2])
		"Vector3i": return Vector3i(a[0], a[1], a[2])
		"Rect2": return Rect2(a[0], a[1], a[2], a[3])
		"Color": return Color(a[0], a[1], a[2], a[3] if n == 4 else 1.0)
	return null
