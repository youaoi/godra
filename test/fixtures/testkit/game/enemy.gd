extends Node

var hp := 3

func _ready() -> void:
	_think()

func _think() -> void:
	pass

func die() -> void:
	queue_free()
