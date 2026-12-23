extends Node2D

signal ping

var ticks := 0
var fail := false
var target: Node
var bag := {"a": [1, 2], "pos": Vector2(1.5, 2)}
var log_: Array = []


func _ready() -> void:
	ping.connect(on_ping)


func _process(_delta: float) -> void:
	ticks += 1
	var next := ticks + 1
	var doubled := twice(next)
	log_.append(doubled)
	if fail:
		boom(7)


func twice(v: int) -> int:
	var r := v * 2
	return r


func boom(code: int) -> void:
	var victim: Node = target
	victim.queue_free()
	log_.append(code)


func on_ping() -> void:
	log_.append("ping")


func loop() -> void:
	while true:
		await get_tree().process_frame


func spin() -> void:
	while true:
		pass


# いろいろな型のローカル変数（デバッガから届く値の読み取りの確認用）
func kinds() -> int:
	var typed: Array[int] = [1, 2]
	var nodes: Array[Node] = [self]
	var dict: Dictionary[String, Vector2i] = {"p": Vector2i(3, 4)}
	var big := 9007199254740993
	var inf := INF
	var path := NodePath("/root/Main:position:x")
	var names := PackedStringArray(["あ", "bcd", ""])
	var vecs := PackedVector2Array([Vector2(1, 2)])
	var xf := Transform2D(0.0, Vector2(5, 6))
	var color := Color(1, 0.5, 0, 1)
	var fn := kinds
	var sig := ping
	var res := RefCounted.new()
	var bytes := PackedByteArray([1, 2, 3])
	var after := "end"
	return 1


var worker: Thread
var worked := 0


func start_worker() -> void:
	worker = Thread.new()
	worker.start(work)


func work() -> void:
	var mine := 11
	worked = mine


func _exit_tree() -> void:
	if worker != null:
		worker.wait_to_finish()
