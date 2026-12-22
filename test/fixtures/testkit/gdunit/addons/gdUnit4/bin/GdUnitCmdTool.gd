extends SceneTree
# 本物の gdUnit4 の代役（テスト専用）。-a のテストを動かして、-rd の下の report_1/results.xml を書く。

func _init() -> void:
	var args := OS.get_cmdline_args()
	var dir: String = args[args.find("-a") + 1]
	var rd: String = args[args.find("-rd") + 1]
	var cases := ""
	var failures := 0
	var n := 0
	for f in DirAccess.get_files_at(dir):
		if not (f.begins_with("test_") and f.ends_with(".gd")):
			continue
		var obj = load(dir + "/" + f).new()
		for m in obj.get_method_list():
			var name: String = m["name"]
			if not name.begins_with("test_"):
				continue
			n += 1
			var msg: String = obj.call(name)
			var body := ""
			if msg != "":
				failures += 1
				body = "<failure message=\"FAILED: %s:1\" type=\"FAILURE\">\n<![CDATA[%s]]>\n</failure>" % [f, msg]
			cases += "<testcase name=\"%s\" classname=\"%s\" time=\"0.002\">%s</testcase>\n" % [name, f.get_basename(), body]
	DirAccess.make_dir_recursive_absolute(rd + "/report_1")
	var x := FileAccess.open(rd + "/report_1/results.xml", FileAccess.WRITE)
	x.store_string("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<testsuites id=\"x\" tests=\"%d\" failures=\"%d\">\n<testsuite id=\"0\" name=\"math\" tests=\"%d\">\n%s</testsuite>\n</testsuites>\n" % [n, failures, n, cases])
	x.close()
	quit(100 if failures > 0 else 0)
