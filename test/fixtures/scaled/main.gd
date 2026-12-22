extends Node

var ticks := 0
var phys := 0
var hp := 3
var jumps := 0
var held := 0
var keys_seen: Array = []
var clicks: Array = []
var presses := 0

func _ready() -> void:
	add_to_group("godra_watch")
	$Btn.pressed.connect(func(): presses += 1)

func _process(_delta: float) -> void:
	ticks += 1
	if Input.is_action_just_pressed("jump"):
		jumps += 1
	if Input.is_action_pressed("jump"):
		held += 1

func _physics_process(_delta: float) -> void:
	phys += 1

func _input(event: InputEvent) -> void:
	if event is InputEventKey and event.pressed:
		keys_seen.append(event.as_text_keycode())
	if event is InputEventMouseButton and event.pressed:
		clicks.append([event.position.x, event.position.y])

func _godra_state() -> Dictionary:
	return {"hp": hp, "jumps": jumps}
