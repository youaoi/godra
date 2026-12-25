extends Node2D
# m56 用: user:// にファイルを書くだけのゲーム


func write_user() -> void:
	var f := FileAccess.open("user://slot.cfg", FileAccess.WRITE)
	f.store_string("score=%d\n" % Time.get_ticks_msec())
	f.close()
