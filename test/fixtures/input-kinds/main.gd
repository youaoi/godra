extends Node
# godra の input の種類のテスト用。ゲーム側が受け取ったイベントを、種類・座標・フレームつきで記録する。

var log: Array = []        # _input で見えたイベント
var unh: Array = []        # _unhandled_input で見えたイベント
var gui: Array = []        # Control の gui_input で見えたイベント（{n: 名前, …}）
var presses := 0
var inner := {"stretch": 0, "plain": 0, "orphan": 0}
var fires := 0
var axis_max := 0.0
var axis_now := 0.0


func _ready() -> void:
	add_to_group("godra_watch")
	if not InputMap.has_action("fire"):
		InputMap.add_action("fire")
		var jb := InputEventJoypadButton.new()
		jb.button_index = 0
		InputMap.action_add_event("fire", jb)
	for a in [["move_left", -1.0], ["move_right", 1.0]]:
		if not InputMap.has_action(a[0]):
			InputMap.add_action(a[0])
			var jm := InputEventJoypadMotion.new()
			jm.axis = JOY_AXIS_LEFT_X
			jm.axis_value = a[1]
			InputMap.action_add_event(a[0], jm)
	$Btn.pressed.connect(func(): presses += 1)
	$Pad.gui_input.connect(_on_gui.bind("Pad"))
	$Btn.gui_input.connect(_on_gui.bind("Btn"))
	$Scroll.gui_input.connect(_on_gui.bind("Scroll"))
	for pair in [["Stretch/Sv/Inner", "stretch"], ["Plain/Sv/Inner", "plain"], ["Orphan/Inner", "orphan"]]:
		var b: Button = get_node(pair[0])
		b.gui_input.connect(_on_gui.bind("inner_" + pair[1]))
		b.pressed.connect(func(): inner[pair[1]] += 1)
	for i in 40:
		var l := Label.new()
		l.text = "row %d" % i
		$Scroll/List.add_child(l)


func _process(_delta: float) -> void:
	if Input.is_action_just_pressed("fire"):
		fires += 1
	axis_now = Input.get_axis("move_left", "move_right")
	axis_max = maxf(axis_max, absf(axis_now))


func _d(ev: InputEvent) -> Dictionary:
	var f := Engine.get_process_frames()
	if ev is InputEventMouseButton:
		return {"k": "mb", "b": ev.button_index, "p": ev.pressed, "dbl": ev.double_click, "x": ev.position.x, "y": ev.position.y, "fac": ev.factor, "mask": ev.button_mask, "f": f}
	if ev is InputEventMouseMotion:
		return {"k": "mm", "x": ev.position.x, "y": ev.position.y, "rx": ev.relative.x, "ry": ev.relative.y, "mask": ev.button_mask, "f": f}
	if ev is InputEventScreenTouch:
		return {"k": "touch", "i": ev.index, "p": ev.pressed, "x": ev.position.x, "y": ev.position.y, "f": f}
	if ev is InputEventScreenDrag:
		return {"k": "sdrag", "i": ev.index, "x": ev.position.x, "y": ev.position.y, "rx": ev.relative.x, "ry": ev.relative.y, "f": f}
	if ev is InputEventMagnifyGesture:
		return {"k": "magnify", "x": ev.position.x, "y": ev.position.y, "fct": ev.factor, "f": f}
	if ev is InputEventJoypadButton:
		return {"k": "jbtn", "d": ev.device, "b": ev.button_index, "p": ev.pressed, "f": f}
	if ev is InputEventJoypadMotion:
		return {"k": "jaxis", "d": ev.device, "a": ev.axis, "v": ev.axis_value, "f": f}
	return {}


func _input(event: InputEvent) -> void:
	var d := _d(event)
	if not d.is_empty():
		log.append(d)


func _unhandled_input(event: InputEvent) -> void:
	var d := _d(event)
	if not d.is_empty():
		unh.append(d)


func _on_gui(event: InputEvent, who: String) -> void:
	var d := _d(event)
	if not d.is_empty():
		d["n"] = who
		gui.append(d)


func reset() -> void:
	log = []
	unh = []
	gui = []
	presses = 0
	inner = {"stretch": 0, "plain": 0, "orphan": 0}
	fires = 0
	axis_max = 0.0
	$Scroll.scroll_vertical = 0
