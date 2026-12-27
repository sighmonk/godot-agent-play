extends "res://Fixture/FixtureAdapter.gd"

## Deliberately impure fixture adapter: observe() mutates gameplay state, which the harness audit
## detects with the observe_not_pure heuristic. The reference FixtureAdapter observes state as a
## pure read instead.

func observe(tick: int) -> Dictionary:
	_player_x += 0.05
	return super.observe(tick)
