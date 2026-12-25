extends Control
# M43 のフィクスチャ（ブリッジの分割で、挙動が変わっていないことを確かめる）。
# 受け取った入力を、すべて log に文字列で残す。ボタン・入力欄・SubViewport を持つ。

var log: Array = []
var ok_presses := 0
var sub_presses := 0
var submitted := ""
var ticks := 0
signal pinged(n)
var pings := 0


func _ready() -> void:
	add_to_group("godra_watch")
	var ok := Button.new()
	ok.name = "Ok"
	ok.text = "OK"
	ok.position = Vector2(10, 10)
	ok.size = Vector2(80, 30)
	ok.pressed.connect(func() -> void: ok_presses += 1)
	add_child(ok)
	var ok2 := Button.new()
	ok2.name = "Ok2"
	ok2.text = "OK2"
	ok2.position = Vector2(10, 100)
	ok2.size = Vector2(80, 20)
	add_child(ok2)
	var tip := Button.new()
	tip.name = "Tip"
	tip.tooltip_text = "Hint me"
	tip.position = Vector2(100, 10)
	tip.size = Vector2(40, 30)
	add_child(tip)
	var under := Button.new()
	under.name = "Under"
	under.position = Vector2(10, 160)
	under.size = Vector2(80, 30)
	add_child(under)
	var cover := Label.new()
	cover.name = "Cover"
	cover.text = "Cover"
	cover.position = Vector2(10, 160)
	cover.size = Vector2(80, 30)
	add_child(cover)
	var line := LineEdit.new()
	line.name = "Line"
	line.position = Vector2(10, 60)
	line.size = Vector2(120, 30)
	line.text_submitted.connect(func(t: String) -> void: submitted = t)
	add_child(line)
	var cont := SubViewportContainer.new()
	cont.name = "Cont"
	cont.position = Vector2(150, 10)
	cont.size = Vector2(150, 100)
	var sub := SubViewport.new()
	sub.name = "Sub"
	sub.size = Vector2i(150, 100)
	cont.add_child(sub)
	var sb := Button.new()
	sb.name = "SubBtn"
	sb.text = "Sub"
	sb.position = Vector2(10, 10)
	sb.size = Vector2(60, 30)
	sb.pressed.connect(func() -> void: sub_presses += 1)
	sub.add_child(sb)
	add_child(cont)
	pinged.connect(func(n) -> void: pings += int(n))


func _process(_delta: float) -> void:
	ticks += 1


func ping(n: int, m: int = 1) -> int:
	pings += n * m
	return pings


func _p(v: Vector2) -> String:
	return "%.2f,%.2f" % [v.x, v.y]


# Godot のバージョンで変わる str(event) を避け、見たい項目だけを文字にする
func _fmt(e: InputEvent) -> String:
	if e is InputEventKey:
		return "Key kc=%d uni=%d pressed=%s ctrl=%s shift=%s" % [e.keycode, e.unicode, e.pressed, e.ctrl_pressed, e.shift_pressed]
	if e is InputEventMouseButton:
		return "MouseButton pos=%s btn=%d pressed=%s dbl=%s factor=%.2f mask=%d" % [_p(e.position), e.button_index, e.pressed, e.double_click, e.factor, e.button_mask]
	if e is InputEventMouseMotion:
		return "MouseMotion pos=%s rel=%s mask=%d" % [_p(e.position), _p(e.relative), e.button_mask]
	if e is InputEventScreenTouch:
		return "Touch idx=%d pos=%s pressed=%s" % [e.index, _p(e.position), e.pressed]
	if e is InputEventScreenDrag:
		return "Drag idx=%d pos=%s rel=%s" % [e.index, _p(e.position), _p(e.relative)]
	if e is InputEventAction:
		return "Action %s pressed=%s strength=%.2f" % [e.action, e.pressed, e.strength]
	if e is InputEventJoypadButton:
		return "JoyButton dev=%d idx=%d pressed=%s" % [e.device, e.button_index, e.pressed]
	if e is InputEventJoypadMotion:
		return "JoyMotion dev=%d axis=%d value=%.2f" % [e.device, e.axis, e.axis_value]
	if e is InputEventMagnifyGesture:
		return "Magnify pos=%s factor=%.3f" % [_p(e.position), e.factor]
	return ""


func _input(event: InputEvent) -> void:
	var t := _fmt(event)
	if t != "":
		log.append("%d %s" % [ticks, t])


func _godra_state() -> Dictionary:
	return {"ok_presses": ok_presses, "pings": pings}
