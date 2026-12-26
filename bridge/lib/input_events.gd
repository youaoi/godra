extends RefCounted
# 入力イベントの部品: キー・マウス・タッチ・ドラッグのイベントを組み立てる。状態を持たない（static だけ）。
# 呼び出し: lib/input_stage.gd / lib/input_point.gd と、bridge.gd の _key_event（拡張が使う）。

static func key_event(name: String, pressed: bool) -> InputEventKey:
	var code := OS.find_keycode_from_string(name)
	if code == KEY_NONE:
		return null
	var ev := InputEventKey.new()
	ev.keycode = code & KEY_CODE_MASK
	ev.physical_keycode = code & KEY_CODE_MASK
	ev.ctrl_pressed = (code & KEY_MASK_CTRL) != 0
	ev.shift_pressed = (code & KEY_MASK_SHIFT) != 0
	ev.alt_pressed = (code & KEY_MASK_ALT) != 0
	ev.meta_pressed = (code & KEY_MASK_META) != 0
	ev.pressed = pressed
	return ev


static func num(v: float) -> String:
	return str(int(v)) if v == floorf(v) else String.num(v, 2)


static func is_num(v) -> bool:
	return (typeof(v) == TYPE_FLOAT or typeof(v) == TYPE_INT) and is_finite(float(v))


static func in_err(code: String, msg: String, hint: String = "") -> Dictionary:
	return {"err": [code, msg, hint]}


static func ent(at: int, ev: InputEvent, vp: int = 0) -> Dictionary:
	return {"at": at, "ev": ev, "vp": vp}


static func mb(pos: Vector2, btn: int, pressed: bool, dbl: bool = false, factor: float = 1.0) -> InputEventMouseButton:
	var e := InputEventMouseButton.new()
	e.position = pos
	e.global_position = pos
	e.button_index = btn
	e.pressed = pressed
	e.double_click = dbl
	e.factor = factor
	var is_wheel := btn >= MOUSE_BUTTON_WHEEL_UP and btn <= MOUSE_BUTTON_WHEEL_RIGHT
	e.button_mask = (1 << (btn - 1)) if (pressed and not is_wheel) else 0
	return e


static func mm(pos: Vector2, held_btn: int = 0) -> InputEventMouseMotion:
	var e := InputEventMouseMotion.new()
	e.position = pos
	e.global_position = pos
	e.button_mask = (1 << (held_btn - 1)) if held_btn > 0 else 0
	return e


# 相対移動だけの motion（視点の操作）。位置と、押しているボタンは、送る時点に決める（input_inject.gd の look）
static func look(rel: Vector2) -> InputEventMouseMotion:
	var e := InputEventMouseMotion.new()
	e.relative = rel
	e.screen_relative = rel
	return e


static func touch(pos: Vector2, index: int, pressed: bool) -> InputEventScreenTouch:
	var e := InputEventScreenTouch.new()
	e.position = pos
	e.index = index
	e.pressed = pressed
	return e


static func drag_ev(pos: Vector2, index: int) -> InputEventScreenDrag:
	var e := InputEventScreenDrag.new()
	e.position = pos
	e.index = index
	return e
