extends Node2D
# 実時間に依存する（godra では固定できない）
var t := 0


func _process(_d: float) -> void:
	t = Time.get_ticks_usec()
