extends Control
# godra の watch / signals / focus / scenes / timers のテスト用

signal scored(points, who)

var proc_count := 0
var phys_count := 0
var counting := false
var emitting := false
var steady := 7
var items: Array = []


func _process(_delta: float) -> void:
	if counting:
		proc_count += 1
		if emitting:
			scored.emit(proc_count, "process")


func _physics_process(_delta: float) -> void:
	if counting:
		phys_count += 1
		if emitting:
			scored.emit(phys_count, "physics")


func start_motion() -> void:
	$Wait.start()
	var anim := Animation.new()
	anim.length = 3.0
	var lib := AnimationLibrary.new()
	lib.add_animation("walk", anim)
	var p := AnimationPlayer.new()
	p.name = "Player"
	add_child(p)
	p.add_animation_library("", lib)
	p.play("walk")
	create_tween().tween_property($Box, "position", Vector2(100, 0), 5.0)
