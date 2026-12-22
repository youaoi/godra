extends Node
# testkit 用のゲーム。キーで、点を増やす（A）・敵を出す（S）・スクリプトエラー（E）・クラッシュ（C）・ハング（H）

var score := 0
var armed := false

func _ready() -> void:
	add_to_group("godra_watch")
	_setup()

func _setup() -> void:
	score = 0

func _input(event: InputEvent) -> void:
	if not (event is InputEventKey and event.pressed):
		return
	match event.keycode:
		KEY_A:
			_gain(1)
		KEY_S:
			_spawn()
		KEY_M:
			armed = true
		KEY_E:
			_break()
		KEY_C:
			if armed:
				OS.crash("testkit crash")
		KEY_H:
			while true:
				pass

func _gain(n: int) -> void:
	score += n
	Store.add(n)

func _spawn() -> void:
	add_child(load("res://enemy.tscn").instantiate())

func _break() -> void:
	var a := [1]
	var i := 5
	a[i] += 1

func never_called() -> void:
	"""
func not_a_function():
"""
	pass

func _godra_state() -> Dictionary:
	return {"score": score, "armed": armed}
