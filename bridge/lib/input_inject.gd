extends RefCounted
# 入力の送り出し: 待ち行列（b._queue）のうち、時刻が来たものを、ゲームへ渡す（Input.parse_input_event / push_input）。
# 持ち主: bridge.gd が 1 つ作る（InputInject.new(self)）。b は、そのブリッジのノード。
#   - この lib が持つ: mouse_last / touch_last（relative の計算に使う、直前の位置）
#   - 読む: b._clock / b._journal（操作の記録）。書く: b._queue（送ったものを除く）
# 拡張は b._dispatch(q) を呼ぶ（bridge.gd の窓口がここへ渡す）。

const Ev := preload("input_events.gd")

var b   # ブリッジのノード（bridge.gd）
var mouse_last: Dictionary = {}   # 送り先（0=ルート、それ以外は SubViewport の instance id）→ 直前のマウス位置（relative の計算用）
var touch_last: Dictionary = {}   # "送り先:index" → 直前のタッチ位置


func _init(owner) -> void:
	b = owner


func inject_due() -> void:
	var rest: Array = []
	for q in b._queue:
		if int(q["at"]) <= b._clock:
			dispatch(q)
		else:
			rest.append(q)
	b._queue = rest


# 1 つのイベントを送る。relative は、直前の位置との差で、送る時点に決める（--at で順序が入れ替わっても、実際に届いた順で正しい）
func dispatch(q: Dictionary) -> void:
	var ev: InputEvent = q["ev"]
	var key := int(q.get("vp", 0))
	if b._journal != null:
		b._journal.on_event(b, q)
	if q.get("look", false) and ev is InputEventMouseMotion:   # look の印があっても、イベントが MouseMotion でなければ（壊れた journal の再生など）普通の送り方に回す
		# 視点の操作: 相対移動はそのまま使い、カーソルは動かさない（mouse_last も変えない）。まだ動かしていなければ、画面の中央
		var lk := ev as InputEventMouseMotion
		lk.position = mouse_last.get(key, Vector2(b.get_tree().root.size) / 2.0)
		lk.global_position = lk.position
		lk.button_mask = Input.get_mouse_button_mask()
	elif ev is InputEventMouseMotion:
		var mm := ev as InputEventMouseMotion
		var last: Vector2 = mouse_last.get(key, mm.position)
		mm.relative = mm.position - last
		mm.screen_relative = mm.relative
		mouse_last[key] = mm.position
	elif ev is InputEventMouseButton:
		mouse_last[key] = (ev as InputEventMouseButton).position
	elif ev is InputEventScreenDrag:
		var sd := ev as InputEventScreenDrag
		var tk := "%d:%d" % [key, sd.index]
		var tl: Vector2 = touch_last.get(tk, sd.position)
		sd.relative = sd.position - tl
		sd.screen_relative = sd.relative
		touch_last[tk] = sd.position
	elif ev is InputEventScreenTouch:
		var st := ev as InputEventScreenTouch
		touch_last["%d:%d" % [key, st.index]] = st.position
	if key == 0 and ev is InputEventGesture:
		# Input.parse_input_event にジェスチャを渡すと、ゲームの _input に 2 回届く（Godot 4.7 で確認）。ルートのビューポートに直接渡すと 1 回で届く
		b.get_tree().root.push_input(ev, false)
	elif key == 0:
		Input.parse_input_event(ev)
	else:
		var vp = instance_from_id(key)
		if vp is Viewport:
			(vp as Viewport).push_input(ev, true)


# まだ離していない入力（押しっぱなし）を、終了時にすべて離す。後始末が無いと、入力状態が残ってしまう。
func release_pending_input() -> void:
	for q in b._queue:
		var ev: InputEvent = q["ev"]
		var release := false
		if ev is InputEventKey or ev is InputEventAction or ev is InputEventMouseButton or ev is InputEventJoypadButton or ev is InputEventScreenTouch:
			release = not ev.pressed
		elif ev is InputEventJoypadMotion:
			release = is_zero_approx((ev as InputEventJoypadMotion).axis_value)
		if release:
			dispatch(q)
	b._queue = []
