extends RefCounted
# godra の拡張「perf」（読み取り専用の観測）: perf / physics / audio / userdir_info / loads。説明は docs/features/perf.md。
# 取れない値は 0 で返さず、null にして unavailable に理由を書く。

const COMMANDS := ["perf", "physics", "audio", "userdir_info", "loads"]

const R_HEADLESS := "headless では描画しないので取れません（godra start --gui で取れます）"
const R_FROZEN := "凍結中（または解凍した直後）は取れません。待機の時間が混ざります。godra thaw の 2 秒後に取ってください"
const R_EARLY := "起動直後で、まだ計測されていません（起動して 2 秒後に取ってください）"
# エンジンの fps / process の値は約 1 秒ごとの更新。解凍や起動の直後は、古い値が残る。
const SETTLE_MS := 2000

# [キー, モニター, 倍率, 区分]  区分: time = 凍結中は取れない / render = headless では取れない
const MONITORS := [
	["fps", Performance.TIME_FPS, 1.0, "time"],
	["process_ms", Performance.TIME_PROCESS, 1000.0, "time"],
	["physics_ms", Performance.TIME_PHYSICS_PROCESS, 1000.0, "time"],
	["draw_calls", Performance.RENDER_TOTAL_DRAW_CALLS_IN_FRAME, 1.0, "render"],
	["objects_drawn", Performance.RENDER_TOTAL_OBJECTS_IN_FRAME, 1.0, "render"],
	["primitives", Performance.RENDER_TOTAL_PRIMITIVES_IN_FRAME, 1.0, "render"],
	["video_mem_bytes", Performance.RENDER_VIDEO_MEM_USED, 1.0, "render"],
	["texture_mem_bytes", Performance.RENDER_TEXTURE_MEM_USED, 1.0, "render"],
	["memory_static_bytes", Performance.MEMORY_STATIC, 1.0, "debug"],
	["memory_static_max_bytes", Performance.MEMORY_STATIC_MAX, 1.0, "debug"],
	["nodes", Performance.OBJECT_NODE_COUNT, 1.0, ""],
	["orphan_nodes", Performance.OBJECT_ORPHAN_NODE_COUNT, 1.0, "debug"],
	["objects", Performance.OBJECT_COUNT, 1.0, ""],
	["resources", Performance.OBJECT_RESOURCE_COUNT, 1.0, ""],
	["physics_2d_active", Performance.PHYSICS_2D_ACTIVE_OBJECTS, 1.0, ""],
	["physics_2d_pairs", Performance.PHYSICS_2D_COLLISION_PAIRS, 1.0, ""],
	["physics_3d_active", Performance.PHYSICS_3D_ACTIVE_OBJECTS, 1.0, ""],
	["physics_3d_pairs", Performance.PHYSICS_3D_COLLISION_PAIRS, 1.0, ""],
]

var _last_usec := 0
var _prev_paused := true
var _frame_ms := -1.0          # 直前のフレーム間隔（実時間）
var _was_frozen := false
var _thawed_at := -SETTLE_MS   # 最後に解凍した時刻（ticks ms）
var _watches: Array = []       # perf --watch の実行中のもの
var _probe: _Probe = null      # loads の記録係
var _loads: Array = []
var _loads_dropped := 0
var _loads_started := {}


# ResourceLoader の先頭に置く記録係。読み込みの直前に呼ばれる _recognize_path で道を書き留め、false を返すので読み込みは変えない。
class _Probe extends ResourceFormatLoader:
	var mutex := Mutex.new()
	var found: Array = []
	func _recognize_path(path: String, type_hint: StringName) -> bool:
		if path.begins_with("res://") and not path.begins_with("res://.godra_bridge/"):
			mutex.lock()
			if found.size() < 10000:
				found.append({"path": path, "type": str(type_hint), "frame": Engine.get_process_frames(), "t_ms": Time.get_ticks_msec(), "thread": OS.get_thread_caller_id() != OS.get_main_thread_id()})
			mutex.unlock()
		return false
	func take() -> Array:
		mutex.lock()
		var out := found
		found = []
		mutex.unlock()
		return out


func handle(b, id, cmd: String, args: Dictionary) -> void:
	match cmd:
		"perf":
			_perf(b, id, args)
		"physics":
			b._send({"id": id, "ok": true, "result": _physics(b, args)})
		"audio":
			b._send({"id": id, "ok": true, "result": _audio(b, args)})
		"userdir_info":
			b._send({"id": id, "ok": true, "result": {"dir": OS.get_user_data_dir()}})
		"loads":
			_loads_cmd(b, id, args)


func on_frame(b, _completed: bool) -> void:
	var paused: bool = b.get_tree().paused
	var now := Time.get_ticks_usec()
	_frame_ms = (now - _last_usec) / 1000.0 if _last_usec > 0 and not paused and not _prev_paused else -1.0
	_last_usec = now
	_prev_paused = paused
	if _was_frozen and not paused:
		_thawed_at = Time.get_ticks_msec()
	_was_frozen = paused
	if _probe != null:
		_collect_loads()
	if _watches.is_empty():
		return
	var rest: Array = []
	for w in _watches:
		_sample(b, w)
		if Time.get_ticks_msec() >= w["until"]:
			_finish_watch(b, w)
		else:
			rest.append(w)
	_watches = rest


# ---------------------------------------------------------------- perf

func _headless() -> bool:
	return DisplayServer.get_name() == "headless"


# いまの値。取れないものは null にして、理由を why に入れる
func _values(b, why: Dictionary) -> Dictionary:
	var out := {}
	var now := Time.get_ticks_msec()
	var time_reason := ""
	if b.get_tree().paused or now - _thawed_at < SETTLE_MS:
		time_reason = R_FROZEN
	elif now < SETTLE_MS:
		time_reason = R_EARLY
	for m in MONITORS:
		var key: String = m[0]
		var reason := ""
		if m[3] == "time":
			reason = time_reason
		elif m[3] == "render" and _headless():
			reason = R_HEADLESS
		elif m[3] == "debug" and not OS.is_debug_build():
			reason = "リリースビルドの Godot では取れません"
		if reason != "":
			out[key] = null
			why[key] = reason
		else:
			var v: float = Performance.get_monitor(m[1]) * m[2]
			out[key] = snappedf(v, 0.001) if m[2] != 1.0 else int(v)
	if _frame_ms >= 0.0 and time_reason != R_FROZEN:
		out["frame_ms"] = snappedf(_frame_ms, 0.001)
	else:
		out["frame_ms"] = null
		why["frame_ms"] = R_FROZEN
	return out


func _perf(b, id, args: Dictionary) -> void:
	var watch := int(args.get("watchMs", 0))
	if watch > 0:
		_watches.append({"id": id, "start": Time.get_ticks_msec(), "until": Time.get_ticks_msec() + watch, "frames": Engine.get_process_frames(), "stats": {}, "why": {}})
		return
	var why := {}
	var values := _values(b, why)
	b._send({"id": id, "ok": true, "result": _context(b, {"values": values, "unavailable": why})})


func _context(b, r: Dictionary) -> Dictionary:
	r["headless"] = _headless()
	r["frozen"] = b.get_tree().paused
	r["fixed_fps"] = b._fps
	return r


func _sample(b, w: Dictionary) -> void:
	var why := {}
	var values := _values(b, why)
	for key in values:
		if values[key] == null:
			w["why"][key] = why[key]
			continue
		var v: float = values[key]
		var s: Dictionary = w["stats"].get(key, {"min": v, "max": v, "sum": 0.0, "n": 0})
		s["min"] = minf(s["min"], v)
		s["max"] = maxf(s["max"], v)
		s["sum"] += v
		s["n"] += 1
		w["stats"][key] = s


func _finish_watch(b, w: Dictionary) -> void:
	var stats := {}
	var why := {}
	var keys: Array = MONITORS.map(func(m): return m[0])
	keys.append("frame_ms")
	for key in keys:
		var s = w["stats"].get(key)
		if s == null:
			stats[key] = null
			why[key] = w["why"].get(key, R_FROZEN)
		else:
			stats[key] = {"min": snappedf(s["min"], 0.001), "avg": snappedf(s["sum"] / s["n"], 0.001), "max": snappedf(s["max"], 0.001), "samples": s["n"]}
	var ms: int = Time.get_ticks_msec() - w["start"]
	b._send({"id": w["id"], "ok": true, "result": _context(b, {"watchMs": ms, "frames": Engine.get_process_frames() - w["frames"], "stats": stats, "unavailable": why})})


# ---------------------------------------------------------------- physics

func _physics(b, args: Dictionary) -> Dictionary:
	var max_n := int(args.get("max", 100))
	var bodies: Array = []   # CollisionObject2D / 3D
	_walk(b.get_tree().root, b, func(n): if n is CollisionObject2D or n is CollisionObject3D: bodies.append(n))
	var pairs := {}
	var rigid: Array = []
	var areas: Array = []
	var no_monitor: Array = []
	for co in bodies:
		var path := str(co.get_path())
		if co is Area2D or co is Area3D:
			if not co.monitoring:
				areas.append({"path": path, "monitoring": false, "bodies": null, "areas": null})
				continue
			var ob: Array = co.get_overlapping_bodies().map(func(x): return _name(x))
			var oa: Array = co.get_overlapping_areas().map(func(x): return _name(x))
			areas.append({"path": path, "monitoring": true, "bodies": ob, "areas": oa})
			continue
		if co is RigidBody2D or co is RigidBody3D:
			var e := {"path": path, "linear_velocity": b._ser(co.linear_velocity, 0), "angular_velocity": b._ser(co.angular_velocity, 0),
				"speed": snappedf(co.linear_velocity.length(), 0.001), "sleeping": co.sleeping, "freeze": co.freeze, "contact_monitor": co.contact_monitor}
			rigid.append(e)
			if co.contact_monitor and co.max_contacts_reported > 0:
				for other in co.get_colliding_bodies():
					_pair(pairs, path, _name(other), "contact")
			else:
				no_monitor.append(path)
		elif co is CharacterBody2D or co is CharacterBody3D:
			for i in co.get_slide_collision_count():
				var c = co.get_slide_collision(i)
				if c.get_collider() != null:
					_pair(pairs, path, _name(c.get_collider()), "slide")
		if not (co is StaticBody2D or co is StaticBody3D) or co is AnimatableBody2D or co is AnimatableBody3D:
			for other in _query(co):
				_pair(pairs, path, _name(other), "query")
	var list: Array = pairs.values()
	list.sort_custom(func(x, y): return str(x["a"]) + str(x["b"]) < str(y["a"]) + str(y["b"]))
	var notes: Array = []
	if b.get_tree().paused:
		notes.append("凍結中です。重なりや接触は、直前の物理フレームの値です（godra step 1 で更新できます）")
	if not no_monitor.is_empty():
		notes.append("contact_monitor が無い RigidBody の衝突は、形の重なりの問い合わせ（by: query）で調べています。実際の接触の報告ではありません")
	return {"frozen": b.get_tree().paused, "objects": bodies.size(), "pairs": list.slice(0, max_n), "rigid_bodies": rigid.slice(0, max_n), "areas": areas.slice(0, max_n),
		"totals": {"pairs": list.size(), "rigid_bodies": rigid.size(), "areas": areas.size()}, "notes": notes}


func _walk(n: Node, skip: Node, fn: Callable) -> void:
	if n == skip:
		return
	fn.call(n)
	for c in n.get_children(true):
		_walk(c, skip, fn)


func _name(x) -> String:
	if x is Node and x.is_inside_tree():
		return str(x.get_path())
	return str(x)


func _pair(pairs: Dictionary, a: String, c: String, by: String) -> void:
	var key := a + "\n" + c if a < c else c + "\n" + a
	if not pairs.has(key):
		pairs[key] = {"a": a if a < c else c, "b": c if a < c else a, "by": []}
	if not pairs[key]["by"].has(by):
		pairs[key]["by"].append(by)


# 自分の形に重なっている（ごく近い）相手を、物理サーバに問い合わせる。自分の collision_mask に従う
func _query(co) -> Array:
	var is2d: bool = co is CollisionObject2D
	var world = co.get_world_2d() if is2d else co.get_world_3d()
	if world == null:
		return []
	var space = world.direct_space_state
	var found := {}
	for owner_id in co.get_shape_owners():
		if co.is_shape_owner_disabled(owner_id):
			continue
		for i in co.shape_owner_get_shape_count(owner_id):
			var q = PhysicsShapeQueryParameters2D.new() if is2d else PhysicsShapeQueryParameters3D.new()
			q.shape = co.shape_owner_get_shape(owner_id, i)
			q.transform = co.global_transform * co.shape_owner_get_transform(owner_id)
			q.margin = 0.5 if is2d else 0.01
			q.collision_mask = co.collision_mask
			q.exclude = [co.get_rid()]
			for hit in space.intersect_shape(q, 32):
				if hit["collider"] != null:
					found[hit["collider"]] = true
	return found.keys()


# ---------------------------------------------------------------- audio

func _audio(b, args: Dictionary) -> Dictionary:
	var all := bool(args.get("all", false))
	var buses: Array = []
	for i in AudioServer.bus_count:
		var effects: Array = []
		for j in AudioServer.get_bus_effect_count(i):
			effects.append({"type": AudioServer.get_bus_effect(i, j).get_class(), "enabled": AudioServer.is_bus_effect_enabled(i, j)})
		var send := AudioServer.get_bus_send(i)
		if send == &"":
			send = &"Master"  # 未指定は Master に流れる
		buses.append({"index": i, "name": AudioServer.get_bus_name(i), "volume_db": snappedf(AudioServer.get_bus_volume_db(i), 0.01),
			"mute": AudioServer.is_bus_mute(i), "solo": AudioServer.is_bus_solo(i), "bypass": AudioServer.is_bus_bypassing_effects(i),
			"send": str(send) if i > 0 else null, "effects": effects})
	var players: Array = []
	var total := [0]
	_walk(b.get_tree().root, b, func(n):
		if not (n is AudioStreamPlayer or n is AudioStreamPlayer2D or n is AudioStreamPlayer3D):
			return
		total[0] += 1
		var playing: bool = n.playing
		if not (all or playing or n.stream_paused):
			return
		var st = n.stream
		var length: float = st.get_length() if st != null else 0.0
		players.append({"path": str(n.get_path()), "type": n.get_class(), "playing": playing, "paused": n.stream_paused,
			"stream": null if st == null else (st.resource_path if st.resource_path != "" else "(%s)" % st.get_class()),
			"position": snappedf(n.get_playback_position(), 0.001) if playing else null,
			"length": snappedf(length, 0.001) if length > 0.0 else null,
			"bus": str(n.bus), "volume_db": snappedf(n.volume_db, 0.01), "pitch_scale": snappedf(n.pitch_scale, 0.001), "autoplay": n.autoplay}))
	var driver := AudioServer.get_driver_name()
	var notes: Array = []
	if driver == "Dummy":
		notes.append("音声ドライバは Dummy です（音は出ません）。再生位置は実時間で進み、--fixed-fps のゲームの時間とはずれます")
	return {"driver": driver, "headless": _headless(), "buses": buses, "players": players, "player_nodes": total[0], "notes": notes}


# ---------------------------------------------------------------- loads

const LOADS_MAX := 5000


func _loads_cmd(b, id, args: Dictionary) -> void:
	var action := str(args.get("action", "log"))
	if action == "start":
		if _probe == null:
			_probe = _Probe.new()
			ResourceLoader.add_resource_format_loader(_probe, true)
		_probe.take()
		_loads = []
		_loads_dropped = 0
		_loads_started = {"frame": Engine.get_process_frames(), "t_ms": Time.get_ticks_msec()}
		b._send({"id": id, "ok": true, "result": {"recording": true, "since": _loads_started}})
		return
	if _loads_started.is_empty():
		b._err(id, "NOT_RECORDING", "読み込みの記録が始まっていません", "godra loads --start してから、調べたい操作をしてください")
		return
	if _probe != null:
		_collect_loads()
	if action == "stop" and _probe != null:
		ResourceLoader.remove_resource_format_loader(_probe)
		_probe = null
	b._send({"id": id, "ok": true, "result": {"recording": _probe != null, "since": _loads_started, "loads": _loads, "dropped": _loads_dropped}})


func _collect_loads() -> void:
	# 読み込みが終わったものから、キャッシュに残ったか（cached）を書く
	for e in _loads:
		if e["cached"] == null and Engine.get_process_frames() > e["frame"]:
			if ResourceLoader.load_threaded_get_status(e["path"]) == ResourceLoader.THREAD_LOAD_IN_PROGRESS:
				continue
			e["cached"] = ResourceLoader.has_cached(e["path"])
	for e in _probe.take():
		if _loads.size() >= LOADS_MAX:
			_loads_dropped += 1
			continue
		e["cached"] = null
		_loads.append(e)
