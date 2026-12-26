class_name SpaceMain
extends Node3D
# godra の 3D 対応のテスト用。視点の操作（FPS と同じ）と、3D の当たり判定で受けたクリックを記録する。

const SENS := 0.1   # 1 ピクセルあたりの度

var looks: Array = []     # [relative.x, relative.y, screen_relative.x, position.x, button_mask]
var picks: Array = []     # クリックされたノードの名前
var follow := false       # true なら、マウスの相対移動で視点を動かす（クリックの前の motion でも動くので、既定は false）


func _ready() -> void:
	for n in [$Target, $Wall, $Hidden, $Trigger, $Ui/Box/Sv/Inner]:
		n.input_event.connect(func(_c, ev, _p, _n, _i):
			if ev is InputEventMouseButton and ev.pressed:
				picks.append(str(n.name)))


func _input(ev: InputEvent) -> void:
	if ev is InputEventMouseMotion:
		looks.append([ev.relative.x, ev.relative.y, ev.screen_relative.x, ev.position.x, ev.button_mask])
		if not follow:
			return
		$Head.rotation_degrees.y -= ev.relative.x * SENS
		$Head/Cam.rotation_degrees.x = clampf($Head/Cam.rotation_degrees.x - ev.relative.y * SENS, -89, 89)
