extends RefCounted

func test_add() -> String:
	return "" if 1 + 1 == 2 else "1+1"

func test_broken() -> String:
	return "2 * 2 は 5 ではありません <&>"
