extends Node

# expect のテスト用。毎フレーム ticks が増える。late は、起動して 20 フレーム後に現れるノード。
var ticks := 0
var hp := 3
var speed := 1.5
var title := "Hello"

func _ready() -> void:
	add_to_group("godra_watch")

func _process(_delta: float) -> void:
	ticks += 1
	if ticks == 20 and get_node_or_null("Late") == null:
		var n := Label.new()
		n.name = "Late"
		n.text = "arrived"
		add_child(n)
