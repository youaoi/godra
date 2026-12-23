extends Node
# autoload の _ready の時点で見える画面の大きさ（headless の画面サイズの確認用）

var viewport_at_ready := Vector2.ZERO

func _ready() -> void:
	viewport_at_ready = get_viewport().get_visible_rect().size
