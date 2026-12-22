extends Node2D

var orphan: Node
var music: AudioStreamPlayer
var late: Resource


func _ready() -> void:
	# 床（StaticBody）の上に置いた RigidBody（contact_monitor あり / なし）
	_box(StaticBody2D.new(), "Floor", Vector2(100, 200), Vector2(400, 20))
	var ball: RigidBody2D = _box(RigidBody2D.new(), "Ball", Vector2(60, 180), Vector2(20, 20))
	ball.contact_monitor = true
	ball.max_contacts_reported = 4
	_box(RigidBody2D.new(), "Quiet", Vector2(140, 180), Vector2(20, 20))
	var flyer: RigidBody2D = _box(RigidBody2D.new(), "Flyer", Vector2(1000, 0), Vector2(10, 10))
	flyer.gravity_scale = 0.0
	flyer.linear_damp_mode = RigidBody2D.DAMP_MODE_REPLACE
	flyer.linear_velocity = Vector2(30, 0)
	_box(Area2D.new(), "Zone", Vector2(60, 180), Vector2(40, 40))
	var idle: Area2D = _box(Area2D.new(), "Off", Vector2(500, 500), Vector2(10, 10))
	idle.monitoring = false

	AudioServer.add_bus()
	AudioServer.set_bus_name(1, "Music")
	AudioServer.set_bus_volume_db(1, -6.0)
	AudioServer.set_bus_mute(1, true)
	var wav := AudioStreamWAV.new()
	wav.format = AudioStreamWAV.FORMAT_16_BITS
	wav.mix_rate = 44100
	var data := PackedByteArray()
	data.resize(44100 * 2 * 60)
	wav.data = data
	music = AudioStreamPlayer.new()
	music.name = "Music"
	music.stream = wav
	music.bus = "Music"
	add_child(music)
	music.play()
	var silent := AudioStreamPlayer2D.new()
	silent.name = "Silent"
	add_child(silent)

	orphan = Node.new()

	_write("user://keep.txt", "keep\n")
	_write("user://save.cfg", "[game]\nscore=1\nname=\"a\"\n")
	_write("user://old.json", "{\"a\":1}")


func _box(body: CollisionObject2D, node_name: String, at: Vector2, size: Vector2) -> Variant:
	body.name = node_name
	body.position = at
	var shape := CollisionShape2D.new()
	var rect := RectangleShape2D.new()
	rect.size = size
	shape.shape = rect
	body.add_child(shape)
	add_child(body)
	return body


func _write(path: String, text: String) -> void:
	var f := FileAccess.open(path, FileAccess.WRITE)
	f.store_string(text)
	f.close()


func save_game() -> void:
	_write("user://save.cfg", "[game]\nscore=2\nname=\"a\"\n")
	_write("user://new/slot.json", "{\"slot\":1,\"gold\":5}") if DirAccess.make_dir_recursive_absolute("user://new") == OK else null
	var bin := FileAccess.open("user://blob.bin", FileAccess.WRITE)
	bin.store_buffer(PackedByteArray([0, 1, 2, 3]))
	bin.close()
	DirAccess.remove_absolute("user://old.json")


func load_late() -> void:
	late = load("res://late.tres")


func free_orphan() -> void:
	orphan.free()


func _exit_tree() -> void:
	if is_instance_valid(orphan):
		orphan.free()
