extends Node

var score := 7
var reads := 0

func get_score() -> int:
	return score

func add_score(n: int) -> int:
	score += n
	return score
