extends Node

var ticks := 0
var hp := 3

func _ready() -> void:
	add_to_group("godra_watch")

func _process(_delta: float) -> void:
	ticks += 1

func _godra_state() -> Dictionary:
	return {"hp": hp, "ticks_even": ticks % 2 == 0}
