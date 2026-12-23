extends Node2D

var ticks := 0
var typed: Array[int] = []


func _process(_delta: float) -> void:
	ticks += 1
	var got := outer(ticks)
	if got < 0:
		print("unreachable")


func outer(n: int) -> int:
	var a := inner(n)
	return a + 1


func inner(n: int) -> int:
	var total := 0
	for i in 3:
		total += i
	return total + n


func call_slow() -> int:
	var v := slow()
	return v + 1


func slow() -> int:
	var n := 0
	var end := Time.get_ticks_msec() + 3000
	while Time.get_ticks_msec() < end:
		n += 1
	return n


func spin() -> void:
	var started := true
	while started:
		pass
