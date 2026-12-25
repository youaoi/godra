extends Node
# 実機の Egg の EggRunner の代わり（test/m45.test.mjs 用）。call 経路（大きな文字列、50 件を超える配列、失敗の辞書）を確かめるためのもの。
# 同期で、JSON にできる辞書・配列・文字列を返す。

var big := ""

func status() -> Dictionary:
	return {"current": "", "scene": "", "playing": false, "recording": false, "projects": [{"name": "alpha"}, {"name": "beta"}], "scenarios": [], "installing": {"name": "", "state": "", "error": ""}}

func big_string(n: int) -> String:
	return "x".repeat(n)

func many(n: int) -> Array:
	var a := []
	for i in n:
		a.append(i)
	return a

func echo_len(s: String) -> Dictionary:
	return {"len": s.length(), "bytes": s.to_utf8_buffer().size()}

func fail(msg: String) -> Dictionary:
	return {"ok": false, "error": msg}

var store := {}

func scenario_put(name: String, json: String) -> Dictionary:
	store[name] = json
	return {"ok": true, "bytes": json.to_utf8_buffer().size()}

func scenario_get(name: String):
	if not store.has(name):
		return {"ok": false, "error": "シナリオ %s がありません" % name}
	return store[name]
