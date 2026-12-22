extends Node

var hp := 3
var tag := "a"
var pressed := {}

func _ready() -> void:
	add_to_group("godra_watch")
	_hook(self)

# すべての BaseButton に、押された回数を数えるものをつなぐ
func _hook(n: Node) -> void:
	if n is BaseButton:
		n.pressed.connect(func(): pressed[str(n.name)] = int(pressed.get(str(n.name), 0)) + 1)
	for c in n.get_children():
		_hook(c)
