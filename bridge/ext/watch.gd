extends RefCounted
# godra 拡張「watch」（読み取り専用の観測）: watch / signals / focus / scenes / timers。説明は docs/features/watch.md。
#
# 記録の番号:
#   frame … Engine.get_process_frames()（state の frames と同じ。凍結中も進む）
#   tick  … ゲームが進んだフレームの通し番号（凍結中は進まない。step N で、ちょうど N 増える）。
#           step の k 回目の _process と _physics_process は、同じ tick になる（physics は、直前の process と組にする）
# プロパティは、毎フレームの「ゲームの process の直前」と「physics の直前」の 2 か所で比べる。
# 2 か所で見るので、_process と _physics_process のどちらで変わっても、変わったフレームに付けられる。

const COMMANDS := ["watch", "signals", "focus", "scenes", "timers"]
const MAX_WATCHES := 50
const MAX_HOOKS := 500          # つないだシグナルの数
const MAX_CHANGES := 2000       # プロパティの変化の記録
const MAX_EVENTS := 2000        # シグナルの記録
const MAX_SCENES := 500         # シーンの切り替えの記録
const MAX_ROWS := 500           # timers の 1 種類あたりの行


# 上限つきの記録。あふれたら、古いものから捨てて、捨てた数を数える
class _Log:
	var cap := 0
	var rows: Array = []
	var head := 0
	var seq := 0
	var dropped := 0
	func _init(n: int) -> void:
		cap = n
	func add(row: Dictionary) -> void:
		seq += 1
		row["seq"] = seq
		if rows.size() < cap:
			rows.append(row)
		else:
			rows[head] = row
			head = (head + 1) % cap
			dropped += 1
	func clear() -> void:
		rows = []
		head = 0
		dropped = 0
	# 新しい方から limit 件（0 は全部）を、古い順で返す
	func tail(limit: int) -> Array:
		var all := rows.slice(head) + rows.slice(0, head)
		if limit > 0 and all.size() > limit:
			return all.slice(all.size() - limit)
		return all


# 1 つのシグナルへの接続。引数の数は問わない
class _Hook extends RefCounted:
	var owner: WeakRef
	var node_id := 0
	var path := ""
	var sig := ""
	func on(...args) -> void:
		var o = owner.get_ref()
		if o != null:
			o._record_signal(self, args)


var _b
var _root_vp: Window
var _watches: Array = []        # {key, path, prop, last, present}
var _changes := _Log.new(MAX_CHANGES)
var _hooks: Array = []          # _Hook
var _events := _Log.new(MAX_EVENTS)
var _scenes := _Log.new(MAX_SCENES)
var _scene_id := 0
var _mutex := Mutex.new()       # シグナルは、別のスレッドから発火することがある
var _on_frame_at := -1          # 最後に on_frame を通った process フレーム
var _physics_at := -1           # 最後に physics_frame を通った process フレーム
var _running := false           # この process フレームで、ゲームが進むか


func setup(b) -> void:
	_b = b
	b.get_tree().physics_frame.connect(_on_physics)


func on_frame(b, completed: bool) -> void:
	var now := Engine.get_process_frames()
	# このフレームの physics をもう見ていれば、差分はこのフレームの physics のもの。見ていなければ、前のフレームのもの。
	# どちらも tick は、数え終わったフレーム数（physics は、直前の process と組にする）
	var current := _physics_at == now
	_on_frame_at = now
	_running = not b.get_tree().paused
	_sample(now - 1 if completed and not current else now, b._clock)
	_check_scene(now)


func _on_physics() -> void:
	var now := Engine.get_process_frames()
	var again := _physics_at == now   # 同じフレームの 2 回目以降の physics
	_physics_at = now
	if _watches.is_empty() or _b == null:
		return
	# ここまでの差分は、1 回目の physics なら前のフレーム、2 回目以降ならこのフレームの physics のもの
	_sample(now - 1 if _b._last_ran and not again else now, _physics_tick())


# physics の時点では、bridge の _clock は前のフレームをまだ数えていない
func _physics_tick() -> int:
	return _b._clock + (1 if _b._last_ran else 0)


# いま起きたことに付ける tick
func _tick_now() -> int:
	if _on_frame_at == Engine.get_process_frames():
		return _b._clock + (1 if _running else 0)     # ゲームの process / deferred の中
	if Engine.is_in_physics_frame():
		return _physics_tick()
	# コマンドの処理中など。終了中（tree_exiting など）は、ブリッジがツリーの外に出ているので、メインループから調べる
	var tree := Engine.get_main_loop() as SceneTree
	return _b._clock + (0 if tree == null or tree.paused else 1)


func _stamp(frame: int, tick: int) -> Dictionary:
	return {"frame": frame, "tick": tick, "time": Time.get_ticks_msec() / 1000.0}


func handle(b, id, cmd: String, args: Dictionary) -> void:
	var r: Dictionary
	match cmd:
		"watch":
			r = _watch_cmd(args)
		"signals":
			r = _signals_cmd(args)
		"focus":
			r = _focus()
		"scenes":
			r = _scene_log(args)
		"timers":
			r = _timers(args)
		_:
			r = {"error": {"code": "UNKNOWN_CMD", "message": "未対応のコマンド: %s" % cmd}}
	if r.has("error"):
		var e: Dictionary = r["error"]
		b._err(id, str(e["code"]), str(e["message"]), str(e.get("hint", "")))
	else:
		b._send({"id": id, "ok": true, "result": r})


func _error(code: String, message: String, hint: String = "") -> Dictionary:
	return {"error": {"code": code, "message": message, "hint": hint}}


func _node(path: String) -> Node:
	return _b.get_tree().root.get_node_or_null(path) if path.begins_with("/") else null


func _not_found(path: String) -> Dictionary:
	return _error("NODE_NOT_FOUND", "ノードが見つかりません: %s" % path, "godra find <pattern> で探せます")


# ---------------------------------------------------------------- watch

# "<ノードのパス>.<プロパティ>[.<子>…]" を分ける。ノード名には "." を使えないので、最初の "." が区切り
func _split_target(t: String) -> Dictionary:
	var dot := t.find(".")
	if dot <= 0 or dot >= t.length() - 1 or not t.begins_with("/"):
		return {}
	return {"path": t.substr(0, dot), "prop": t.substr(dot + 1).replace(".", ":")}


func _has_prop(o: Object, name: String) -> bool:
	for p in o.get_property_list():
		if str(p["name"]) == name:
			return true
	return false


# 比較と保持のための値。Object は ID で持つ（解放されても比べられる）。入れ物は複製する
func _keep(v):
	match typeof(v):
		TYPE_OBJECT:
			return {"__object": v.get_instance_id()} if is_instance_valid(v) else null
		TYPE_ARRAY, TYPE_DICTIONARY:
			return v.duplicate(true)
		_:
			return v


func _same(a, b) -> bool:
	if typeof(a) != typeof(b):
		return false
	if typeof(a) == TYPE_FLOAT and is_nan(a) and is_nan(b):
		return true
	return a == b


func _value(w: Dictionary) -> Dictionary:
	var n := _node(w["path"])
	if n == null:
		return {"present": false}
	var v = n.get_indexed(NodePath(str(w["prop"])))
	return {"present": true, "keep": _keep(v), "ser": _b._ser(v, 0)}


func _sample(frame: int, tick: int) -> void:
	for w in _watches:
		var cur := _value(w)
		if cur["present"] == w["present"] and (not cur["present"] or _same(cur["keep"], w["keep"])):
			continue
		var row := _stamp(frame, tick)
		row["target"] = w["key"]
		row["old"] = w["ser"]
		row["new"] = cur["ser"] if cur["present"] else null
		if cur["present"] != w["present"]:
			row["node"] = "found" if cur["present"] else "missing"
		_changes.add(row)
		w["present"] = cur["present"]
		w["keep"] = cur.get("keep")
		w["ser"] = cur.get("ser")


func _watch_rows() -> Array:
	var out: Array = []
	for w in _watches:
		out.append({"target": w["key"], "present": w["present"], "value": w["ser"]})
	return out


func _watch_cmd(args: Dictionary) -> Dictionary:
	var op := str(args.get("op", ""))
	var targets: Array = args.get("targets", [])
	match op:
		"add":
			var add: Array = []
			var keys := {}
			for w in _watches:
				keys[w["key"]] = true
			for t in targets:
				var s := _split_target(str(t))
				if s.is_empty():
					return _error("BAD_ARGS", "監視の指定は <ノードの絶対パス>.<プロパティ> です: %s" % t, "例: /root/Main/Player.hp、/root/Main/Player.position.x")
				var key := "%s.%s" % [s["path"], str(s["prop"]).replace(":", ".")]
				if keys.has(key):
					continue
				var n := _node(s["path"])
				if n == null:
					return _not_found(s["path"])
				var parts: PackedStringArray = str(s["prop"]).split(":")
				var ok := _has_prop(n, parts[0])
				if ok and parts.size() > 1:
					# position.z のような打ち間違いは、黙って null になるので、ここで断る
					var base = n.get(parts[0])
					ok = typeof(base) == TYPE_OBJECT or typeof(base) == TYPE_DICTIONARY or n.get_indexed(NodePath(str(s["prop"]))) != null
				if not ok:
					return _error("PROP_NOT_FOUND", "%s にプロパティ %s がありません（%s）" % [s["path"], str(s["prop"]).replace(":", "."), n.get_class()], "godra state %s で一覧できます" % s["path"])
				var w := {"key": key, "path": s["path"], "prop": s["prop"]}
				var cur := _value(w)
				w["present"] = true
				w["keep"] = cur["keep"]
				w["ser"] = cur["ser"]
				keys[key] = true
				add.append(w)
			if _watches.size() + add.size() > MAX_WATCHES:
				return _error("TOO_MANY_WATCHES", "監視は %d 個までです（いま %d 個）" % [MAX_WATCHES, _watches.size()], "godra watch --stop で減らせます")
			_watches.append_array(add)
			var added: Array = []
			for w in add:
				added.append(w["key"])
			return {"added": added, "watches": _watch_rows()}
		"list":
			return {"watches": _watch_rows()}
		"stop":
			var want := {}
			for t in targets:
				var s := _split_target(str(t))
				want["%s.%s" % [s["path"], str(s["prop"]).replace(":", ".")] if not s.is_empty() else str(t)] = true
			var rest: Array = []
			var stopped: Array = []
			for w in _watches:
				if want.is_empty() or want.has(w["key"]):
					stopped.append(w["key"])
				else:
					rest.append(w)
			if stopped.size() < want.size():
				return _error("NOT_WATCHED", "監視していないものがあります: %s" % ", ".join(PackedStringArray(want.keys())), "godra watch --list")
			_watches = rest
			return {"stopped": stopped, "watches": _watch_rows()}
		"log":
			return {"changes": _changes.tail(int(args.get("limit", 0))), "total": _changes.rows.size(), "dropped": _changes.dropped, "tick": _b._clock}
		"clear":
			_changes.clear()
			return {"cleared": true}
	return _error("BAD_ARGS", "watch の op が不正です: %s" % op)


# ---------------------------------------------------------------- signals

func _record_signal(h: _Hook, args: Array) -> void:
	var row := _stamp(Engine.get_process_frames(), _tick_now())
	row["node"] = h.path
	row["signal"] = h.sig
	var out: Array = []
	for a in args:
		out.append(_b._ser(a, 0))
	row["args"] = out
	_mutex.lock()
	_events.add(row)
	_mutex.unlock()


func _hook_alive(h: _Hook) -> bool:
	return is_instance_id_valid(h.node_id)


func _hook_rows() -> Array:
	var by := {}
	var order: Array = []
	for h in _hooks:
		var k := "%d" % h.node_id
		if not by.has(k):
			by[k] = {"node": h.path, "alive": _hook_alive(h), "signals": []}
			order.append(k)
		by[k]["signals"].append(h.sig)
	var out: Array = []
	for k in order:
		out.append(by[k])
	return out


func _signals_cmd(args: Dictionary) -> Dictionary:
	var op := str(args.get("op", ""))
	var path := str(args.get("path", ""))
	match op:
		"on":
			var n := _node(path)
			if n == null:
				return _not_found(path)
			var names: Array = []
			var only: Array = args.get("only", [])
			if only.is_empty():
				for s in n.get_signal_list():
					names.append(str(s["name"]))
			else:
				for s in only:
					if not n.has_signal(str(s)):
						return _error("SIGNAL_UNKNOWN", "%s にシグナル %s がありません（%s）" % [path, s, n.get_class()])
					names.append(str(s))
			# 解放されたノードの接続は、数に入れない
			_hooks = _hooks.filter(_hook_alive)
			var have := {}
			for h in _hooks:
				if h.node_id == n.get_instance_id():
					have[h.sig] = true
			var add: Array = []
			for s in names:
				if not have.has(s):
					have[s] = true
					add.append(s)
			if _hooks.size() + add.size() > MAX_HOOKS:
				return _error("TOO_MANY_SIGNALS", "つなげるシグナルは %d 個までです（いま %d 個）" % [MAX_HOOKS, _hooks.size()], "--only で絞るか、godra signals --stop で減らしてください")
			for s in add:
				var h := _Hook.new()
				h.owner = weakref(self)
				h.node_id = n.get_instance_id()
				h.path = str(n.get_path())
				h.sig = s
				n.connect(s, h.on)
				_hooks.append(h)
			return {"node": str(n.get_path()), "added": add, "hooks": _hook_rows()}
		"list":
			return {"hooks": _hook_rows()}
		"stop":
			var rest: Array = []
			var stopped := 0
			for h in _hooks:
				if path != "" and h.path != path:
					rest.append(h)
					continue
				stopped += 1
				if _hook_alive(h):
					var n = instance_from_id(h.node_id)
					if n.is_connected(h.sig, h.on):
						n.disconnect(h.sig, h.on)
			if path != "" and stopped == 0:
				return _error("NOT_WATCHED", "%s のシグナルは記録していません" % path, "godra signals --list")
			_hooks = rest
			return {"stopped": stopped, "hooks": _hook_rows()}
		"log":
			_mutex.lock()
			var out := {"events": _events.tail(int(args.get("limit", 0))), "total": _events.rows.size(), "dropped": _events.dropped, "tick": _b._clock}
			_mutex.unlock()
			return out
		"clear":
			_mutex.lock()
			_events.clear()
			_mutex.unlock()
			return {"cleared": true}
	return _error("BAD_ARGS", "signals の op が不正です: %s" % op)


# ---------------------------------------------------------------- scenes

func _check_scene(now: int) -> void:
	var s: Node = _b.get_tree().current_scene
	if s == null or s.get_instance_id() == _scene_id:
		return
	_scene_id = s.get_instance_id()
	var row := _stamp(now, _b._clock)
	row["scene"] = s.scene_file_path
	row["node"] = str(s.get_path())
	_scenes.add(row)


func _scene_log(args: Dictionary) -> Dictionary:
	var s: Node = _b.get_tree().current_scene
	return {
		"current": s.scene_file_path if s != null else "",
		"history": _scenes.tail(int(args.get("limit", 0))),
		"total": _scenes.rows.size(), "dropped": _scenes.dropped, "tick": _b._clock,
	}


# ---------------------------------------------------------------- focus

# ブリッジ自身を除いた、ツリー全体（内部の子を含む）
func _all_nodes() -> Array:
	var out: Array = []
	var todo: Array = [_b.get_tree().root]
	while not todo.is_empty():
		var n: Node = todo.pop_back()
		if n == _b:
			continue
		out.append(n)
		var kids := n.get_children(true)
		kids.reverse()
		todo.append_array(kids)
	return out


func _mf_name(c: Control) -> String:
	var m: int = c.get_mouse_filter_with_override() if c.has_method("get_mouse_filter_with_override") else c.mouse_filter
	return ["stop", "pass", "ignore"][m]


func _ctl_info(c: Control) -> Dictionary:
	if c == null:
		return {}
	return {"path": str(c.get_path()), "type": c.get_class(), "mouse_filter": _mf_name(c)}


# inspect の ui_list（重なりの判定）を使って、何が何の入力を止めているかをまとめる
func _covering() -> Array:
	var dir := (get_script() as Script).resource_path.get_base_dir()
	var inspect = load(dir + "/inspect.gd").new()
	var list: Dictionary = inspect._ui_list(_b, {"all": true, "max": 2000})
	var by := {}
	var order: Array = []
	for row in list.get("controls", []):
		var p = row.get("blocked_by")
		if p == null or not row.get("visible", false):
			continue
		if not by.has(p):
			var n := _node(str(p))
			var e := {"path": p, "type": n.get_class() if n != null else "", "blocks": [], "count": 0}
			if n is Control:
				e["mouse_filter"] = _mf_name(n)
			by[p] = e
			order.append(p)
		by[p]["count"] += 1
		if by[p]["blocks"].size() < 10:
			by[p]["blocks"].append(row["path"])
	var out: Array = []
	for p in order:
		out.append(by[p])
	return out


func _focus() -> Dictionary:
	var root: Window = _b.get_tree().root
	var focused: Array = []
	var hovered: Array = []
	var popups: Array = []
	for n in _all_nodes():
		if n is Viewport:
			var vp := n as Viewport
			if vp is Window and vp != root and not (vp as Window).visible:
				continue
			var f := vp.gui_get_focus_owner()
			if f != null and f.get_viewport() == vp:
				focused.append(_ctl_info(f))
			var h := vp.gui_get_hovered_control()
			if h != null and h.get_viewport() == vp:
				hovered.append(_ctl_info(h))
		if n is Window and n != root and (n as Window).visible:
			var w := n as Window
			var popup: bool = w is Popup or w.popup_window
			popups.append({
				"path": str(w.get_path()), "type": w.get_class(), "exclusive": w.exclusive, "popup": popup,
				"modal": w.exclusive or popup, "embedded": w.is_embedded(),
				"rect": [w.position.x, w.position.y, w.size.x, w.size.y],
			})
	var mouse := root.get_mouse_position()
	return {
		"focused": focused[0] if not focused.is_empty() else null,
		"focused_all": focused,
		"hovered": hovered[0] if not hovered.is_empty() else null,
		"hovered_all": hovered,
		"mouse": [mouse.x, mouse.y],
		"windows": popups,
		"blocking": _covering(),
	}


# ---------------------------------------------------------------- timers

func _timers(_args: Dictionary) -> Dictionary:
	var timers: Array = []
	var players: Array = []
	var truncated := false
	for n in _all_nodes():
		if n is Timer:
			var t := n as Timer
			if timers.size() >= MAX_ROWS:
				truncated = true
				continue
			timers.append({
				"path": str(t.get_path()), "running": not t.is_stopped() and not t.paused,
				"stopped": t.is_stopped(), "paused": t.paused, "one_shot": t.one_shot,
				"time_left": t.time_left, "wait_time": t.wait_time,
			})
		elif n is AnimationPlayer:
			var a := n as AnimationPlayer
			if players.size() >= MAX_ROWS:
				truncated = true
				continue
			var clip := str(a.assigned_animation)
			var has := clip != "" and a.has_animation(clip)
			players.append({
				"path": str(a.get_path()), "playing": a.is_playing(), "animation": clip,
				"position": a.current_animation_position if has else 0.0,
				"length": a.get_animation(clip).length if has else 0.0,
				"speed_scale": a.speed_scale,
			})
	var tweens: Array = []
	var running := 0
	var all: Array = _b.get_tree().get_processed_tweens()
	for tw in all:
		if tw.is_running():
			running += 1
		if tweens.size() < MAX_ROWS:
			tweens.append({"running": tw.is_running(), "elapsed": tw.get_total_elapsed_time()})
	return {
		"timers": timers, "players": players,
		"tweens": {"count": all.size(), "running": running, "list": tweens},
		"truncated": truncated,
		# running は「止めても pause してもいない」。凍結中（frozen）は、どれも実際には進まない
		"frozen": _b.get_tree().paused,
	}
