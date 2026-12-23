extends Node2D
# SDK（Godra）を使うシーン。SDK は、テストが godra init --sdk で置く

var coins := 0
var frames := 0
var rolled := 0

func _ready() -> void:
	rolled = randi() % 1000000
	Godra.mark("ready", {"version": 1})
	Godra.hook("give_coins", give_coins)

func give_coins(n: int) -> int:
	coins += n
	return coins

func _process(_delta: float) -> void:
	frames += 1
	if frames == 10:
		Godra.mark("checkpoint")
	if frames == 5:
		print("PROBE meta=%s node=%s count=%d" % [Engine.has_meta("godra_sdk"), get_node_or_null("/root/Godra") != null, Godra.count("ready")])

func _unhandled_input(event: InputEvent) -> void:
	if event.is_action_pressed("jump"):
		Godra.mark("jumped")
