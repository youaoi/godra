extends RefCounted
# ops の引数（JSON → Variant）。状態を持たない（static だけ）。
# 呼び出し: lib/ops/call.gd（emit / call の引数）

# ---------------------------------------------------------------- 引数（JSON → Variant）

# JSON の数値は、すべて float で届く。整数の値は int に直す（int の引数にも、float の引数にも渡せる）。
# {"$": "Vector2", "v": [x, y]} のように書くと、Vector2 / Vector2i / Vector3 / Color / NodePath に直す。
static func conv(v):
	match typeof(v):
		TYPE_FLOAT:
			if is_finite(v) and v == floorf(v) and absf(v) < 9.0e15:
				return int(v)
			return v
		TYPE_ARRAY:
			var out: Array = []
			for x in v:
				out.append(conv(x))
			return out
		TYPE_DICTIONARY:
			if v.has("$"):
				return typed(v)
			var d := {}
			for k in v:
				d[k] = conv(v[k])
			return d
	return v


static func typed(d: Dictionary):
	var a = d.get("v", [])
	match str(d["$"]):
		"Vector2":
			if a is Array and a.size() == 2:
				return Vector2(float(a[0]), float(a[1]))
		"Vector2i":
			if a is Array and a.size() == 2:
				return Vector2i(int(a[0]), int(a[1]))
		"Vector3":
			if a is Array and a.size() == 3:
				return Vector3(float(a[0]), float(a[1]), float(a[2]))
		"Color":
			if a is String:
				return Color(str(a))
			if a is Array and (a.size() == 3 or a.size() == 4):
				return Color(float(a[0]), float(a[1]), float(a[2]), float(a[3]) if a.size() == 4 else 1.0)
		"NodePath":
			return NodePath(str(a))
	return d


static func conv_list(raw) -> Array:
	var out: Array = []
	if raw is Array:
		for x in raw:
			out.append(conv(x))
	return out
