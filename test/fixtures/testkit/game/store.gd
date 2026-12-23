extends Node

var total := 0

func _enter_tree() -> void:
	total = 0

func add(n: int) -> void:
	total += n

func reset() -> void:
	total = 0
