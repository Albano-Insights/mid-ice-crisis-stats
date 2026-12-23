"""build_playoffs: joining the league's bracket shape to our own table.

The parser is tested separately (test_playoff_tree.py). What is pinned here is the join -- which
blank slots get a projected name and which must stay blank -- because getting that wrong is the
failure that would actually mislead: a name the league never announced, shown as if it had.

Run: python -m pytest tests/test_playoffs_build.py
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import build_site_data as b  # noqa: E402
from lib import playoff_tree as pt  # noqa: E402

FIX = ROOT / "tests" / "fixtures"

FRANCHISES = {"mic": {"name": "Mid Ice Crisis", "league": 4, "aka": ["Globo Gym King Cobras D"],
                      "team_ids": {"754": {"name": "Mid Ice Crisis"}}}}


class FakeSeason:
    """build_playoffs reads only these two things off a season."""

    def __init__(self, season_id: int, directory: Path):
        self.season_id = season_id
        self.dir = directory


def _setup(tmp_path: Path, fixture: str, level_id: int, names: list[str], season_id: int = 19):
    d = tmp_path / str(season_id)
    d.mkdir()
    tree = pt.parse_playoff_tree((FIX / fixture).read_text(encoding="utf-8"))
    (d / f"playoff_level_{level_id}.json").write_text(json.dumps(tree), encoding="utf-8")
    rows = [{"name": n, "level_id": level_id, "gp": 12, "w": 9, "l": 2, "t": 0, "otl": 1,
             "pts": 19, "diff": 10, "is_us": n in ("Mid Ice Crisis", "Globo Gym King Cobras D")}
            for n in names]
    standings = {season_id: {"season_label": "WFall 2026", "level_label": "Adult D1", "rows": rows}}
    return [FakeSeason(season_id, d)], standings


EIGHT = ["Mid Ice Crisis", "Oathe HC D", "Rink Ratz D1", "PB Hooker$ D",
         "Broward Barracudas", "Puckaneers", "Night Raiders", "Fire Truck Club D"]


def test_unseeded_tree_projects_round_one_and_byes(tmp_path):
    seasons, standings = _setup(tmp_path, "playoff_tree_s19_l79.html", 79, EIGHT)
    out = b.build_playoffs(seasons, standings, FRANCHISES)[19]
    assert out["projected_seeding"] and not out["complete"]
    assert out["games_played"] == 0
    g = {x["game_id"]: x for x in out["games"]}

    # Round 1: both slots are the seeds the bracket assigns, filled from the table's order.
    r1 = g[9867]["teams"]
    assert [(t["seed"], t["name"], t["projected"]) for t in r1] == [
        (4, "PB Hooker$ D", True), (5, "Broward Barracudas", True)]

    # Round 2: the bye seed IS known from the table; its opponent is not, and says so rather than
    # being guessed at.
    bye, opp = g[9898]["teams"]
    assert (bye["seed"], bye["name"], bye["is_us"]) == (1, "Mid Ice Crisis", True)
    assert g[9898]["involves_us"]
    assert opp["name"] is None and opp["awaiting"] == "Winner of Adult D1 1"

    # The final depends on two unplayed games, so neither slot is projected at all.
    assert all(t["name"] is None and t["awaiting"] for t in g[9910]["teams"])


def test_played_tree_uses_the_leagues_names_and_names_the_champion(tmp_path):
    seasons, standings = _setup(tmp_path, "playoff_tree_s13_l12.html", 12,
                                ["Fire Truck Club D", "Oathe HC C3", "Florida Freeze",
                                 "Globo Gym King Cobras D", "PB Hooker$ D", "Puckaneers",
                                 "AlliBladers", "Frozen Ratz"], season_id=13)
    out = b.build_playoffs(seasons, standings, FRANCHISES)[13]
    assert out["complete"] and not out["projected_seeding"]
    assert out["champion"] == "Puckaneers" and out["we_won"] is False
    g = {x["game_id"]: x for x in out["games"]}
    # A rename still reads as us: the 2025 roster played as Globo Gym King Cobras D.
    assert g[5294]["involves_us"]
    assert not any(t["projected"] for x in out["games"] for t in x["teams"])


def test_season_without_a_tree_is_absent_not_empty(tmp_path):
    d = tmp_path / "19"
    d.mkdir()
    standings = {19: {"season_label": "WFall 2026", "level_label": "Adult D1",
                      "rows": [{"name": "Mid Ice Crisis", "level_id": 79, "is_us": True}]}}
    assert b.build_playoffs([FakeSeason(19, d)], standings, FRANCHISES) == {}
