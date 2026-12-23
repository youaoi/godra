extends Control
# アソビBOXX で見つかった形の UI: ボタンは文字を持たず、重ねた Label が名前を出す

var viewport_at_ready := Vector2.ZERO
var presses := {}

func _ready() -> void:
	add_to_group("godra_watch")
	viewport_at_ready = get_viewport_rect().size
	set_anchors_preset(Control.PRESET_FULL_RECT)

	_label("Title", "タイトル", Rect2(100, 20, 300, 60))

	# 兄弟の Label が名前を出す
	_button("CardBtn", "", Rect2(100, 100, 300, 100))
	_label("CardLabel", "トランプ", Rect2(150, 130, 200, 40))

	# 子の Label が名前を出す
	var child_btn := _button("ChildBtn", "", Rect2(100, 240, 300, 100))
	var child_label := Label.new()
	child_label.name = "Name"
	child_label.text = "オセロ"
	child_label.position = Vector2(50, 30)
	child_label.size = Vector2(200, 40)
	child_btn.add_child(child_label)

	# tooltip だけのボタン
	_button("GearBtn", "", Rect2(100, 380, 100, 100)).tooltip_text = "せってい"

	# gui_input で受ける Panel（BaseButton ではない）と Label
	var tile := Panel.new()
	tile.name = "Tile"
	tile.position = Vector2(100, 520)
	tile.size = Vector2(300, 100)
	tile.gui_input.connect(func(ev: InputEvent) -> void:
		if ev is InputEventMouseButton and ev.pressed:
			_count("Tile"))
	add_child(tile)
	_label("TileLabel", "どうぶつ", Rect2(150, 550, 200, 40))

	# 文字のあるボタンの上の「NEW」
	_button("Named", "あそぶ", Rect2(100, 660, 300, 100))
	_label("Badge", "NEW", Rect2(320, 660, 80, 40))

	# 右下の端のボタン（画面の大きさの確認用）
	var corner := _button("Corner", "はし", Rect2(1760, 980, 140, 80))
	corner.tooltip_text = "右下"

func _count(n: String) -> void:
	presses[n] = int(presses.get(n, 0)) + 1

func _button(n: String, t: String, r: Rect2) -> Button:
	var b := Button.new()
	b.name = n
	b.text = t
	b.position = r.position
	b.size = r.size
	b.pressed.connect(func() -> void: _count(n))
	add_child(b)
	return b

func _label(n: String, t: String, r: Rect2) -> Label:
	var l := Label.new()
	l.name = n
	l.text = t
	l.position = r.position
	l.size = r.size
	add_child(l)
	return l

func _godra_state() -> Dictionary:
	return {"presses": presses}
