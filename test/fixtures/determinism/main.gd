extends DetBase
# 決定性の検査とセーブステートのための、小さなゲーム
static var spawned := 0
var made_at := Time.get_unix_time_from_system()   # メンバーの初期化でも、偽装した時計が見える
var rng := RandomNumberGenerator.new()
var ticks := 0
var physics := 0
var dsum := 0.0
var jumps := 0
var clicks := 0
var roll := 0
var own_roll := 0
var walk := 0.0
var timer_hits := 0
var awaited := 0
var note := ""            # exec / emit で書き換える
var literal := "Time.get_unix_time_from_system() randomize()"   # 文字列の中は差し替えない: Time.get_unix_time_from_system()
var saves := 0


func _ready() -> void:
	randomize()
	roll = randi()
	rng.randomize()
	own_roll = rng.randi()
	if FileAccess.file_exists("user://save.txt"):
		saves = int(FileAccess.get_file_as_string("user://save.txt"))
	$Btn.pressed.connect(func(): clicks += 1)
	_loop()
	_frames()
	var tw := create_tween().set_loops()
	tw.tween_property($Mover, "position:x", 300.0, 0.5)
	tw.tween_property($Mover, "position:x", 10.0, 0.5)


# create_timer は既定で process_always（凍結中も進む）
func _loop() -> void:
	while true:
		await get_tree().create_timer(0.25).timeout
		timer_hits += 1


func _frames() -> void:
	while true:
		await get_tree().process_frame
		awaited += 1


func _process(d: float) -> void:
	ticks += 1
	dsum += d
	walk += randf() - 0.5


func _physics_process(_d: float) -> void:
	physics += 1


func _input(e: InputEvent) -> void:
	if e is InputEventKey and e.pressed and e.keycode == KEY_SPACE:
		jumps += 1
		spawned += 1
		saves += 1
		var f := FileAccess.open("user://save.txt", FileAccess.WRITE)
		f.store_string(str(saves))
		var n := Node2D.new()
		n.name = "Spawn%d" % spawned
		n.position = Vector2(rng.randf() * 100.0, walk)
		add_child(n)


func later_now() -> float:
	return load("res://later.gd").new().now()


func count() -> int:
	return spawned
