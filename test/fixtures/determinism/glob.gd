extends Node
# autoload。godra の差し替えより先に生成される（メンバーの初期化は本物の時計）
var rng := RandomNumberGenerator.new()
var at_ready := 0.0
var frames := 0


func _ready() -> void:
	at_ready = Time.get_unix_time_from_system()


func _process(_d: float) -> void:
	frames += 1
