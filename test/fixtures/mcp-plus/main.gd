extends Node

const SPEED := 2.0
var presses := 0
var player_name := ""

func _ready() -> void:
	# 出力の上限を超えさせるための、たくさんのノード
	for i in 120:
		var n := Node2D.new()
		n.name = "Item%03d" % i
		n.position = Vector2(i, i * 2)
		$Many.add_child(n)
	$Title/Play.pressed.connect(func(): presses += 1; $Title.hide(); $Game.show())
	$Game/Back.pressed.connect(func(): $Game.hide(); $Title.show())
	$Title/Name.text_changed.connect(func(t): player_name = t)

func _process(_delta: float) -> void:
	if $Game.visible:
		$Game/Player.position.x += SPEED

func _input(event: InputEvent) -> void:
	if event.is_action_pressed("ui_cancel"):
		push_error("cancel pressed")
