extends RefCounted
# ops の emit / call: ノードのシグナルを出す、メソッドを呼ぶ（引数は JSON から Variant に直す。lib/ops/args.gd）。状態を持たない（static だけ）。
# 呼び出し: ext/ops.gd。o は、その ops 拡張（o._b = ブリッジ）。

const Args := preload("args.gd")

# call で直接は呼ばせない（private を呼ぶ制限や、ここの検査を迂回できてしまう）メソッド
const CALL_BLOCKED := ["call", "callv", "call_deferred", "call_thread_safe", "rpc", "rpc_id", "set_script"]


static func signal_argc(node: Node, sig: String) -> int:
	for s in node.get_signal_list():
		if str(s["name"]) == sig:
			return (s["args"] as Array).size()
	return -1


static func emit(o, id, args: Dictionary) -> void:
	var path := str(args.get("path", ""))
	var sig := str(args.get("signal", ""))
	var node: Node = o._node(id, path)
	if node == null:
		return
	if not node.has_signal(sig):
		return o._b._err(id, "SIGNAL_UNKNOWN", "%s にシグナル %s がありません（%s）" % [path, sig, node.get_class()])
	var argv := Args.conv_list(args.get("args", []))
	var want := signal_argc(node, sig)
	if want >= 0 and argv.size() != want:
		return o._b._err(id, "ARGS_MISMATCH", "シグナル %s は引数 %d 個ですが、%d 個渡されました" % [sig, want, argv.size()], "--arg を、シグナルの引数の数だけ付けてください")
	var recv: int = node.get_signal_connection_list(sig).size()
	o._b._cap.begin()
	node.callv("emit_signal", [sig] + argv)
	var errs: Array = o._b._cap.end()
	if not errs.is_empty():
		return o._b._err(id, "RUNTIME_ERROR", "シグナルを受けた側でエラーが出ました: " + o._fmt(errs))
	o._b._send({"id": id, "ok": true, "result": {"emitted": true, "receivers": recv}})


static func method_info(node: Node, m: String) -> Dictionary:
	for info in node.get_method_list():
		if str(info["name"]) == m:
			return info
	return {}


static func call_method(o, id, args: Dictionary) -> void:
	var path := str(args.get("path", ""))
	var m := str(args.get("method", ""))
	var re := RegEx.new()
	re.compile("^[A-Za-z_][A-Za-z0-9_]*$")
	if re.search(m) == null:
		return o._b._err(id, "BAD_METHOD", "メソッド名は識別子だけです（式は書けません）: %s" % m, "式を評価したいときは godra exec を使ってください")
	if m.begins_with("_") and not bool(args.get("allowPrivate", false)):
		return o._b._err(id, "PRIVATE_METHOD", "%s は private（_ で始まる）です" % m, "呼ぶには --allow-private を付けてください")
	if CALL_BLOCKED.has(m):
		return o._b._err(id, "METHOD_BLOCKED", "%s は call では呼べません" % m, "呼びたいメソッドを直接指定してください")
	var node: Node = o._node(id, path)
	if node == null:
		return
	if not node.has_method(m):
		return o._b._err(id, "METHOD_NOT_FOUND", "%s にメソッド %s がありません（%s）" % [path, m, node.get_class()])
	var argv := Args.conv_list(args.get("args", []))
	var info := method_info(node, m)
	if not info.is_empty() and (int(info["flags"]) & METHOD_FLAG_VARARG) == 0:
		var total := (info["args"] as Array).size()
		var least := total - (info["default_args"] as Array).size()
		if argv.size() < least or argv.size() > total:
			return o._b._err(id, "ARGS_MISMATCH", "%s は引数 %s 個ですが、%d 個渡されました" % [m, str(total) if least == total else "%d〜%d" % [least, total], argv.size()], "--arg を引数の数だけ付けてください")
	o._b._cap.begin()
	var v = node.callv(m, argv)
	var errs: Array = o._b._cap.end()
	if not errs.is_empty():
		return o._b._err(id, "RUNTIME_ERROR", o._fmt(errs))
	o._b._send({"id": id, "ok": true, "result": {"value": o._b._ser(v, 0)}})
