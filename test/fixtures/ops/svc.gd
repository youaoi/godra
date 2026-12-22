extends Node
# シグナルとメソッドを持つノード。state（_godra_state）は 30 フレームまで変わり、そのあと静止する。

signal pinged(n)
signal done
signal plain

var level := 0
var last_ping = null
var plain_count := 0
var flag := false


func _ready() -> void:
	add_to_group("godra_watch")
	pinged.connect(func(n): last_ping = n)
	plain.connect(func(): plain_count += 1)


func _process(_delta: float) -> void:
	if level < 30:
		level += 1
		if level == 30:
			done.emit()


func _godra_state() -> Dictionary:
	return {"level": level}


func add(a, b):
	return a + b


func greet(who: String) -> String:
	return "こんにちは、%s" % who


func set_flag(v: bool = true) -> void:
	flag = v


func echo(v):
	return v


func _secret() -> int:
	return 42


func fail() -> void:
	var n = null
	n.nothing()
