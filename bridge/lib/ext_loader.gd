extends RefCounted
# 拡張（bridge/ext/*.gd）の読み込みと、コマンドの自動登録。状態を持たない（static だけ）。
# 呼び出し: bridge.gd の _enter_tree が、拡張のフォルダ（bridge.gd と同じ場所の ext/）を渡して、1 回だけ呼ぶ。
# 読み込むのは、ブリッジの起動時だけ（注入したファイルは hello のあとに外されるため）。
# b は、ブリッジのノード。書く: b._ext（拡張の配列）、b._ext_cmds（コマンド名 → 拡張）。拡張の setup(b) には、このブリッジを渡す。

# 拡張: bridge/ext/*.gd。各スクリプトは const COMMANDS := ["cmd", …] と func handle(b, id, cmd: String, args: Dictionary) -> void を持つ。
# 任意で func setup(b) -> void（読み込み直後）と func on_frame(b, completed: bool) -> void（毎フレーム、ゲームより先）。
# 読み込みはブリッジの起動時だけ（注入したファイルは hello のあとに外されるため）。b は、このブリッジ（b._send / b._err などが使える）。
static func load_all(b, dir_path: String) -> void:
	var d := DirAccess.open(dir_path)
	if d == null:
		return
	var files := []
	for f in d.get_files():
		var n := str(f)
		# 書き出し後は .gd.remap / .gdc になる
		for suf in [".remap", ".gdc"]:
			if n.ends_with(suf):
				n = n.trim_suffix(suf)
				if suf == ".gdc":
					n += ".gd"
		if n.ends_with(".gd") and not files.has(n):
			files.append(n)
	files.sort()
	for fn in files:
		var sc = load(dir_path + "/" + str(fn))
		if sc == null or not (sc is Script):
			push_error("godra: 拡張を読めません: %s" % fn)
			continue
		var consts: Dictionary = (sc as Script).get_script_constant_map()
		if not consts.has("COMMANDS"):
			continue
		var o = sc.new()
		b._ext.append(o)
		for c in consts["COMMANDS"]:
			b._ext_cmds[str(c)] = o
		if o.has_method("setup"):
			o.setup(b)
