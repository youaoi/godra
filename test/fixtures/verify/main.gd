extends Control

var presses := 0

func _ready() -> void:
	$Paint.pressed.connect(_on_paint)

# 押すたびに、画面の見た目（色と文字）を変える
func _on_paint() -> void:
	presses += 1
	$Swatch.color = Color(0.9, 0.3, 0.2)
	$Count.text = "presses: %d" % presses
