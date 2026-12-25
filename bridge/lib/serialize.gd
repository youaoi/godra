extends RefCounted
# 値を、JSON に載せられる形に直す（応答の value・state など）。状態を持たない（static だけ）。
# 呼び出し: bridge.gd の _ser(v, depth) と、そこから呼ぶ lib/query.gd。拡張は b._ser(v, 0) を呼ぶ（bridge.gd の窓口を通る）。

static func ser(v, depth: int):
	match typeof(v):
		TYPE_NIL, TYPE_BOOL, TYPE_INT, TYPE_STRING:
			return v
		TYPE_FLOAT:
			return v if is_finite(v) else str(v)
		TYPE_STRING_NAME, TYPE_NODE_PATH:
			return str(v)
		TYPE_VECTOR2, TYPE_VECTOR2I:
			return [v.x, v.y]
		TYPE_VECTOR3, TYPE_VECTOR3I:
			return [v.x, v.y, v.z]
		TYPE_COLOR:
			return v.to_html()
		TYPE_ARRAY, TYPE_PACKED_STRING_ARRAY, TYPE_PACKED_INT32_ARRAY, TYPE_PACKED_INT64_ARRAY, TYPE_PACKED_FLOAT32_ARRAY, TYPE_PACKED_FLOAT64_ARRAY, TYPE_PACKED_VECTOR2_ARRAY, TYPE_PACKED_VECTOR3_ARRAY:
			if depth >= 3:
				return "[…]"
			var out: Array = []
			for i in mini(v.size(), 50):
				out.append(ser(v[i], depth + 1))
			return out
		TYPE_DICTIONARY:
			if depth >= 3:
				return "{…}"
			var out := {}
			for k in v:
				out[str(k)] = ser(v[k], depth + 1)
			return out
		TYPE_OBJECT:
			if v == null:
				return null
			if v is Node:
				return "%s(%s)" % [v.get_class(), v.get_path() if v.is_inside_tree() else v.name]
			return str(v)
		_:
			return var_to_str(v)
