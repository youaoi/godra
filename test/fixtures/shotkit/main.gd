extends Control
# shotkit（crop / color / film / matrix / textcheck / demo / store）の確認用

var ticks := 0
var presses := 0

func _ready() -> void:
	for pair in [["ja", "こんにちは"], ["en", "Hello"]]:
		var t := Translation.new()
		t.locale = pair[0]
		t.add_message("GREETING", pair[1])
		TranslationServer.add_translation(t)
	TranslationServer.set_locale("en")
	$Btn.pressed.connect(func(): presses += 1)

func _process(_delta: float) -> void:
	ticks += 1
	$Mover.position.x = 20.0 + ticks * 4.0
