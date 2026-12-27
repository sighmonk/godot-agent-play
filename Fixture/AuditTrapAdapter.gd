extends "res://Fixture/FixtureAdapter.gd"

## Deliberately misconfigured fixture adapter used to exercise the determinism audit warnings:
## gameplay runs in PROCESS_MODE_ALWAYS and a child mutates state from _process while the tree is
## paused. Do not copy this into a real adapter; see FixtureAdapter.gd for the deterministic version.

class AlwaysMutator extends Node:
	var adapter = null

	func _process(_delta: float) -> void:
		if adapter != null and adapter.is_run_active():
			adapter._player_x += 0.05

func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	var zeta := Node.new()
	zeta.name = "AlwaysZeta"
	zeta.process_mode = Node.PROCESS_MODE_ALWAYS
	add_child(zeta)
	var alpha := Node.new()
	alpha.name = "AlwaysAlpha"
	alpha.process_mode = Node.PROCESS_MODE_ALWAYS
	add_child(alpha)
	var mutator := AlwaysMutator.new()
	mutator.name = "AlwaysMutator"
	mutator.process_mode = Node.PROCESS_MODE_ALWAYS
	mutator.adapter = self
	add_child(mutator)
