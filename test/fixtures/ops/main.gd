extends Control
# godra の ops 機能のテスト用。時間で変わるもの（Late が現れる・Spawned が増える・Gone が消える）と、押す・入力する対象を持つ。

var ticks := 0
var a_presses := 0
var b_presses := 0
var dup_presses := 0
var submitted := ""
var changed := 0


func _ready() -> void:
	$BtnA.pressed.connect(func(): a_presses += 1)
	$BtnB.pressed.connect(func(): b_presses += 1)
	$BtnDup1.pressed.connect(func(): dup_presses += 1)
	$BtnDup2.pressed.connect(func(): dup_presses += 10)
	$BtnBoom.pressed.connect(_boom)
	$Name.text_submitted.connect(func(t): submitted = t)
	$Name.text_changed.connect(func(_t): changed += 1)


func _boom() -> void:
	push_error("boom!")


func _process(_delta: float) -> void:
	ticks += 1
	if ticks == 15:
		$Gone.queue_free()
	if ticks == 20:
		$Late.visible = true
	if ticks == 25:
		var n := Node.new()
		n.name = "Spawned"
		add_child(n)
