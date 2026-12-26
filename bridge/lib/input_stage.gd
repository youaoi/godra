extends RefCounted
# 入力の注入（input コマンド）の組み立て: 1 つの入力（key / click / drag / touch / swipe / pinch / joy …）を、
# 「いつ・どのイベントを」の列（{at, ev, vp}）に直して、ブリッジの待ち行列（b._queue）に積む。状態を持たない（static だけ）。
# 呼び出し: bridge.gd の _queue_input / _stage（拡張の ops・time も使う）。送り出しは lib/input_inject.gd。
# b は、ブリッジのノード。読む: b._clock / b._fps / b._to_frames。書く: b._queue（積む）、応答（b._send / b._err）。

const Ev := preload("input_events.gd")
const Point := preload("input_point.gd")

const POINT_KINDS := ["click", "double_click", "long_press", "mouse_move", "scroll", "drag"]  # 末尾に _node を付けると、ノードのパスで指す
const PLAIN_KINDS := ["key", "action", "text", "touch", "touch_down", "touch_move", "touch_up", "swipe", "pinch", "joy_button", "joy_axis", "look"]
const LONG_PRESS_FRAMES := 30   # long_press の既定の長さ（60fps で 0.5 秒）
# 上限（CLI の src/core/input-kinds.js と同じ値。ブリッジへ直接送られても、固まらず・メモリを使い切らないように）
const MAX_STEPS := 1000          # drag / swipe / pinch / look の steps
const COORD_MAX := Point.COORD_MAX  # look の dx,dy の絶対値（座標 x,y の上限と同じ）
const MAX_TEXT := 10000          # text の文字数
const MAX_STAGED := 50000        # 1 回の要求が積むイベントの数（text の 10,000 文字は 20,000 個になるので、それより大きい）
const MAX_QUEUE := 100000        # 待ち行列（b._queue）に溜めておけるイベントの総数。凍結中に step せず積み続けても、ここで止まる
const WHEEL_BUTTONS := {"up": MOUSE_BUTTON_WHEEL_UP, "down": MOUSE_BUTTON_WHEEL_DOWN, "left": MOUSE_BUTTON_WHEEL_LEFT, "right": MOUSE_BUTTON_WHEEL_RIGHT}


# 1 つの入力（spec）を、staged（{at, ev, vp}）に積む。失敗したら {"err": [code, message, hint]} を返す（成功は {}）
static func stage(b, spec: Dictionary, staged: Array, warnings: Array) -> Dictionary:
	var kind := str(spec.get("kind", ""))
	var is_node := kind.ends_with("_node")
	var bk := kind.trim_suffix("_node") if is_node else kind
	if not ((is_node and POINT_KINDS.has(bk)) or (not is_node and (POINT_KINDS.has(bk) or PLAIN_KINDS.has(bk)))):
		return Ev.in_err("INPUT_UNKNOWN", "不明な入力の種類: %s" % kind, "key | action | text | click | double_click | long_press | mouse_move | drag | scroll（各 *_node あり）| look | touch | swipe | pinch | joy_button | joy_axis | seq")
	var at: int = b._to_frames(spec.get("at"), 0)
	var hold: int = b._to_frames(spec.get("hold"), LONG_PRESS_FRAMES if bk == "long_press" else 1)
	if at < 0 or hold < 0:
		return Ev.in_err("NO_FIXED_FPS", "ms 指定には --fixed-fps が必要です", "--realtime を付けずに start してください")
	var base: int = b._clock + at
	var btn := int(spec.get("button", 1))
	var steps_raw = spec.get("steps", 8 if bk == "pinch" else (1 if bk == "look" else 5))
	if not Ev.is_num(steps_raw):
		return Ev.in_err("BAD_ARGS", "steps は数値で指定してください（指定: %s）" % str(steps_raw), "1〜%d（範囲外は、その範囲に丸めます）" % MAX_STEPS)
	var steps := clampi(int(clampf(float(steps_raw), 1.0, float(MAX_STEPS))), 1, MAX_STEPS)
	if float(steps_raw) > MAX_STEPS:
		warnings.append("steps が %d を超えているので、%d に丸めました" % [MAX_STEPS, MAX_STEPS])
	var index := int(spec.get("index", 0))
	var device := int(spec.get("device", 0))
	var pt := {}
	var pt2 := {}
	if POINT_KINDS.has(bk):
		pt = Point.node_point(b, str(spec.get("path", "")), kind, warnings) if is_node else Point.coord_point(b, spec, "x", "y", kind, warnings)
		if pt.has("err"):
			return pt
		if bk == "drag":
			pt2 = Point.node_point(b, str(spec.get("path2", "")), kind, warnings) if is_node else Point.coord_point(b, spec, "x2", "y2", kind + " の終点", warnings)
			if pt2.has("err"):
				return pt2
			if int(pt2["vp"]) != int(pt["vp"]):
				return Ev.in_err("DIFFERENT_VIEWPORTS", "drag の始点と終点が、別の SubViewport（または、ルートと SubViewport）にあります", "同じ Viewport の中のノード同士を指定してください")
	var vp: int = int(pt.get("vp", 0))
	match bk:
		"key":
			var down := Ev.key_event(str(spec.get("key", "")), true)
			if down == null:
				return Ev.in_err("KEY_UNKNOWN", "不明なキー: %s" % spec.get("key", ""), "例: Space, Enter, A, Ctrl+S, Left")
			staged.append(Ev.ent(base, down))
			staged.append(Ev.ent(base + hold, Ev.key_event(str(spec.get("key", "")), false)))
		"action":
			var name := str(spec.get("action", ""))
			if not InputMap.has_action(name):
				return Ev.in_err("ACTION_UNKNOWN", "不明なアクション: %s" % name, "InputMap にあるアクション名を指定してください")
			var a1 := InputEventAction.new()
			a1.action = name
			a1.pressed = true
			a1.strength = float(spec.get("strength", 1.0))
			var a2 := InputEventAction.new()
			a2.action = name
			a2.pressed = false
			staged.append(Ev.ent(base, a1))
			staged.append(Ev.ent(base + hold, a2))
		"text":
			var s := str(spec.get("text", ""))
			if s.length() > MAX_TEXT:
				return Ev.in_err("BAD_ARGS", "text は %d 文字までです（指定: %d 文字）" % [MAX_TEXT, s.length()])
			for i in s.length():
				var ch := s.substr(i, 1)
				var k := InputEventKey.new()
				k.unicode = ch.unicode_at(0)
				k.keycode = OS.find_keycode_from_string(ch) & KEY_CODE_MASK
				k.pressed = true
				var k2 := InputEventKey.new()
				k2.unicode = ch.unicode_at(0)
				k2.keycode = k.keycode
				k2.pressed = false
				staged.append(Ev.ent(base + i * 2, k))
				staged.append(Ev.ent(base + i * 2 + 1, k2))
		"click", "long_press":
			var p: Vector2 = pt["pos"]
			staged.append(Ev.ent(base, Ev.mm(p), vp))
			staged.append(Ev.ent(base, Ev.mb(p, btn, true), vp))
			staged.append(Ev.ent(base + hold, Ev.mb(p, btn, false), vp))
		"double_click":
			# 1 回目の press、release、（1 フレームあけて）2 回目の press（double_click=true）、release
			var p: Vector2 = pt["pos"]
			var t2: int = base + hold + 1
			staged.append(Ev.ent(base, Ev.mm(p), vp))
			staged.append(Ev.ent(base, Ev.mb(p, btn, true), vp))
			staged.append(Ev.ent(base + hold, Ev.mb(p, btn, false), vp))
			staged.append(Ev.ent(t2, Ev.mb(p, btn, true, true), vp))
			staged.append(Ev.ent(t2 + hold, Ev.mb(p, btn, false), vp))
		"mouse_move":
			staged.append(Ev.ent(base, Ev.mm(pt["pos"]), vp))
		"look":
			if not Ev.is_num(spec.get("dx")) or not Ev.is_num(spec.get("dy")):
				return Ev.in_err("BAD_ARGS", "look には dx,dy の数値が必要です")
			if absf(float(spec["dx"])) > COORD_MAX or absf(float(spec["dy"])) > COORD_MAX:
				return Ev.in_err("BAD_ARGS", "look の dx,dy は絶対値 %d 以下です（指定: %s,%s）" % [int(COORD_MAX), str(spec["dx"]), str(spec["dy"])])
			var rel: Vector2 = Point.xf_vec(b, Vector2(float(spec["dx"]), float(spec["dy"])), str(spec.get("space", "viewport"))) / steps
			for i in steps:
				var le := Ev.ent(base + i, Ev.look(rel))
				le["look"] = true
				staged.append(le)
			if DisplayServer.get_name() == "headless":
				warnings.append("headless では Input.mouse_mode が CAPTURED になりません（Godot の制約）。キャプチャ中だけ視点を動かすゲームでは反応しないので、start --gui を使ってください")
		"scroll":
			var dir := str(spec.get("direction", ""))
			if not WHEEL_BUTTONS.has(dir):
				return Ev.in_err("BAD_ARGS", "scroll の方向は up | down | left | right です（指定: %s）" % dir)
			var amount := float(spec.get("amount", 1.0))
			var p: Vector2 = pt["pos"]
			var wb: int = WHEEL_BUTTONS[dir]
			# 実機のホイールと同じく、press と release を同じフレームで送る。factor が、回した量
			staged.append(Ev.ent(base, Ev.mm(p), vp))
			staged.append(Ev.ent(base, Ev.mb(p, wb, true, false, amount), vp))
			staged.append(Ev.ent(base, Ev.mb(p, wb, false, false, amount), vp))
		"drag":
			var a: Vector2 = pt["pos"]
			var dest: Vector2 = pt2["pos"]
			staged.append(Ev.ent(base, Ev.mm(a), vp))
			staged.append(Ev.ent(base, Ev.mb(a, btn, true), vp))
			for i in range(1, steps + 1):
				staged.append(Ev.ent(base + i, Ev.mm(a.lerp(dest, float(i) / steps), btn), vp))
			staged.append(Ev.ent(base + steps + hold, Ev.mb(dest, btn, false), vp))
		"touch", "touch_down", "touch_move", "touch_up", "swipe":
			var tp := Point.coord_point(b, spec, "x", "y", kind, warnings)
			if tp.has("err"):
				return tp
			var p: Vector2 = tp["pos"]
			match bk:
				"touch":
					staged.append(Ev.ent(base, Ev.touch(p, index, true)))
					staged.append(Ev.ent(base + hold, Ev.touch(p, index, false)))
				"touch_down":
					staged.append(Ev.ent(base, Ev.touch(p, index, true)))
				"touch_move":
					staged.append(Ev.ent(base, Ev.drag_ev(p, index)))
				"touch_up":
					staged.append(Ev.ent(base, Ev.touch(p, index, false)))
				"swipe":
					var tp2 := Point.coord_point(b, spec, "x2", "y2", kind + " の終点", warnings)
					if tp2.has("err"):
						return tp2
					var b2: Vector2 = tp2["pos"]
					staged.append(Ev.ent(base, Ev.touch(p, index, true)))
					for i in range(1, steps + 1):
						staged.append(Ev.ent(base + i, Ev.drag_ev(p.lerp(b2, float(i) / steps), index)))
					staged.append(Ev.ent(base + steps + hold, Ev.touch(b2, index, false)))
		"pinch":
			var pp := Point.coord_point(b, spec, "x", "y", kind, warnings)
			if pp.has("err"):
				return pp
			var c: Vector2 = pp["pos"]
			var space := str(spec.get("space", "viewport"))
			if not Ev.is_num(spec.get("from", 0)) or not Ev.is_num(spec.get("to", 0)) or not Ev.is_num(spec.get("angle", 0)):
				return Ev.in_err("BAD_ARGS", "pinch の from / to / angle は数値で指定してください")
			var d1 := float(spec.get("from", 0))
			var d2 := float(spec.get("to", 0))
			if not (d1 > 0.0 and d2 > 0.0):
				return Ev.in_err("BAD_ARGS", "pinch の --from / --to は 0 より大きい距離（ピクセル）です")
			if d1 > COORD_MAX or d2 > COORD_MAX or absf(float(spec.get("angle", 0))) > COORD_MAX:
				return Ev.in_err("BAD_ARGS", "pinch の from / to / angle は %d 以下です" % int(COORD_MAX))
			var mode := str(spec.get("mode", "both"))
			var ang := deg_to_rad(float(spec.get("angle", 0)))
			var dir2 := Vector2(cos(ang), sin(ang))
			var use_touch := mode != "gesture"
			var use_gesture := mode != "touches"
			if use_touch:
				staged.append(Ev.ent(base, Ev.touch(c - Point.xf_vec(b, dir2 * d1 / 2.0, space), 0, true)))
				staged.append(Ev.ent(base, Ev.touch(c + Point.xf_vec(b, dir2 * d1 / 2.0, space), 1, true)))
			var prev := d1
			for i in range(1, steps + 1):
				var d := lerpf(d1, d2, float(i) / steps)
				if use_touch:
					staged.append(Ev.ent(base + i, Ev.drag_ev(c - Point.xf_vec(b, dir2 * d / 2.0, space), 0)))
					staged.append(Ev.ent(base + i, Ev.drag_ev(c + Point.xf_vec(b, dir2 * d / 2.0, space), 1)))
				if use_gesture:
					var g := InputEventMagnifyGesture.new()
					g.position = c
					g.factor = d / prev
					staged.append(Ev.ent(base + i, g))
				prev = d
			if use_touch:
				staged.append(Ev.ent(base + steps + hold, Ev.touch(c - Point.xf_vec(b, dir2 * d2 / 2.0, space), 0, false)))
				staged.append(Ev.ent(base + steps + hold, Ev.touch(c + Point.xf_vec(b, dir2 * d2 / 2.0, space), 1, false)))
		"joy_button":
			var jb := InputEventJoypadButton.new()
			jb.device = device
			jb.button_index = index
			jb.pressed = true
			jb.pressure = 1.0
			var jb2 := InputEventJoypadButton.new()
			jb2.device = device
			jb2.button_index = index
			jb2.pressed = false
			staged.append(Ev.ent(base, jb))
			staged.append(Ev.ent(base + hold, jb2))
		"joy_axis":
			var v := float(spec.get("value", 0))
			if not (v >= -1.0 and v <= 1.0):
				return Ev.in_err("BAD_ARGS", "joy_axis の値は -1.0〜1.0 です（指定: %s）" % v)
			var jm := InputEventJoypadMotion.new()
			jm.device = device
			jm.axis = int(spec.get("axis", 0)) as JoyAxis
			jm.axis_value = v
			var jm2 := InputEventJoypadMotion.new()
			jm2.device = device
			jm2.axis = jm.axis
			jm2.axis_value = 0.0
			staged.append(Ev.ent(base, jm))
			staged.append(Ev.ent(base + hold, jm2))
	return {}


# 待ち行列に積む前の検査: staged が MAX_STAGED を、いまの待ち行列との合計が MAX_QUEUE を超えるなら、{"err": [...]}（積まずに断る）。通れば {}
# 積む経路は、必ず通す（queue_input / determinism の計測 / type_into）。通さないと、上限の外から、メモリを使い切らせられる
static func check_capacity(b, staged: Array) -> Dictionary:
	if staged.size() > MAX_STAGED:
		return Ev.in_err("TOO_MANY_EVENTS", "1 回の input が積むイベントが多すぎます（%d 個を超えました。上限 %d）" % [staged.size(), MAX_STAGED], "steps を減らすか、input を分けて送ってください")
	if b._queue.size() + staged.size() > MAX_QUEUE:
		return Ev.in_err("TOO_MANY_EVENTS", "待ち行列のイベントが多すぎます（いま %d 個。今回の %d 個を足すと上限 %d を超えます）" % [b._queue.size(), staged.size(), MAX_QUEUE], "godra step で進めて、待ち行列を空けてから送ってください")
	return {}


static func queue_input(b, id, args: Dictionary) -> void:
	var staged: Array = []
	var warnings: Array = []
	var events = args.get("events", [])
	if typeof(events) != TYPE_ARRAY:
		return b._err(id, "BAD_ARGS", "events は配列で指定してください")
	for spec in events:
		if typeof(spec) != TYPE_DICTIONARY:
			return b._err(id, "BAD_ARGS", "events の各要素はオブジェクトです")
		var e := stage(b, spec, staged, warnings)
		if e.has("err"):
			return b._err(id, e["err"][0], e["err"][1], e["err"][2])
		var cap := check_capacity(b, staged) # 1 件ごとに数える（steps の大きい要素を何千件も並べられても、巨大な配列を作り切る前に断る）
		if cap.has("err"):
			return b._err(id, cap["err"][0], cap["err"][1], cap["err"][2])
	var last: int = b._clock
	for q in staged:
		last = maxi(last, int(q["at"]))
	b._queue.append_array(staged)
	b._send({"id": id, "ok": true, "result": {"queued": staged.size(), "frozen": b.get_tree().paused, "warnings": warnings, "span": last - b._clock}})
