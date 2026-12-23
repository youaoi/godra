extends SceneTree
# 本物の GUT の代役（テスト専用）。-gdir のテストを動かして、GUT と同じ形の JUnit XML を書く。
# .gutconfig.json の junit_xml_timestamp が true なら、本物（addons/gut/gut.gd の _export_junit_xml）と同じく、ファイル名に時刻を足す。

func _init() -> void:
	var dir := ""
	var out := ""
	for a in OS.get_cmdline_args():
		if a.begins_with("-gdir="):
			dir = a.trim_prefix("-gdir=")
		elif a.begins_with("-gjunit_xml_file="):
			out = a.trim_prefix("-gjunit_xml_file=")
	var cases := ""
	var failures := 0
	var n := 0
	for f in DirAccess.get_files_at(dir):
		if not (f.begins_with("test_") and f.ends_with(".gd")):
			continue
		var sc = load(dir + "/" + f)
		if sc == null or not sc.can_instantiate():
			continue
		var obj = sc.new()
		for m in obj.get_method_list():
			var name: String = m["name"]
			if not name.begins_with("test_"):
				continue
			n += 1
			var msg: String = obj.call(name)
			var body := ""
			if msg != "":
				failures += 1
				body = "<failure message=\"failed\"><![CDATA[%s]]></failure>" % msg
			cases += "<testcase name=\"%s\" assertions=\"1\" status=\"%s\" classname=\"%s/%s\" time=\"0.01\">%s</testcase>\n" % [name, "pass" if msg == "" else "fail", dir, f, body]
	var conf = JSON.parse_string(FileAccess.get_file_as_string("res://.gutconfig.json"))
	if conf is Dictionary and conf.get("junit_xml_timestamp", false):
		var ext := "." + out.get_extension()
		out = out.replace(ext, str("_", Time.get_unix_time_from_system(), ext))
	var x := FileAccess.open(out, FileAccess.WRITE)
	x.store_string("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<testsuites name=\"GutTests\" failures=\"%d\" tests=\"%d\">\n<testsuite name=\"%s\">\n%s</testsuite>\n</testsuites>\n" % [failures, n, dir, cases])
	x.close()
	quit(1 if failures > 0 else 0)
