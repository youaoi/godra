extends Node

var leaking := false
var hp := 3
var _held: Array = []

func _ready() -> void:
	print("ready から print")
	push_warning("テストの警告")

func _process(_delta: float) -> void:
	_busy()
	if leaking and Engine.get_process_frames() % 5 == 0:
		_held.append(Node2D.new())          # 孤立ノード（増え続ける）
		add_child(Timer.new())              # ツリーの中で増え続ける

func _physics_process(_delta: float) -> void:
	_tiny()

func _busy() -> void:
	var s := 0
	for i in 3000:
		s += i

func _tiny() -> void:
	pass

func boom() -> void:
	push_error("テストのエラー")

func spin() -> void:
	while true:
		pass
