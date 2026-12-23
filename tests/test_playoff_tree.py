"""The playoff tree parser, pinned against three real brackets with three different shapes.

This page is the only published source for the bracket's structure, and the shapes differ enough
season to season that every bug found so far came from generalising from one of them:

  * s13 -- 8 teams, byes to #1 and #2, the dead-end game sits in round 1
  * s14 -- 7 teams, a bye to #7, and the consolation sits in ROUND 2, fed by a round-1 loser and a
           bye, so it is structurally identical to a semi-final
  * s19 -- 8 teams, booked but not yet seeded: every name blank, every score None

Run: python -m pytest tests/test_playoff_tree.py
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from lib import playoff_tree as pt  # noqa: E402

FIX = ROOT / "tests" / "fixtures"


def tree(name: str) -> dict:
    return pt.parse_playoff_tree((FIX / name).read_text(encoding="utf-8"))


def by_id(t: dict) -> dict:
    return {g["game_id"]: g for g in t["games"]}


def test_s13_eight_team_bracket():
    t = tree("playoff_tree_s13_l12.html")
    # A non-breaking space in the heading used to be deleted outright -> "AdultD Playoffs".
    assert t["title"] == "Adult D Playoffs"
    assert t["rounds"] == ["Round 1", "Round 2", "Championship"]
    # Bracket order, not numeric order -- the column is read top to bottom.
    assert t["seed_order"] == [1, 4, 5, 2, 3, 6, 7, 8]
    assert t["byes"] == [1, 2]
    # Six games, not seven: the 7-vs-8 game feeds nothing, so the field of 8 needs one fewer.
    assert len(t["games"]) == 6
    g = by_id(t)
    assert g[5294]["seeds"] == [4, 5]
    assert g[5294]["advances_to"] == 5295
    # A bye is a bye, never a phantom game -- the site wraps the word in its own one-cell table.
    assert all(x["game_id"] is not None for x in t["games"])
    assert g[5295]["bye_seeds"] == [1] and g[5295]["feeders"] == [5294]
    assert g[5298]["feeders"] == [5295, 5296]
    assert g[5298]["is_final"] and not g[5298]["is_consolation"]
    assert g[5297]["is_consolation"] and not g[5297]["is_final"]


def test_s13_results_and_winners():
    g = by_id(tree("playoff_tree_s13_l12.html"))
    champ = g[5298]
    assert [(t["name"], t["score"], t["winner"]) for t in champ["teams"]] == [
        ("Fire Truck Club D", 0, False), ("Puckaneers", 4, True)]
    assert champ["played"]


def test_s14_consolation_outside_round_one():
    """The rule "the dead end in round 1 is the consolation" is wrong, and this is the season that
    proves it: #7 got the bye, so the consolation is a round-2 game fed by a bye and a loser."""
    t = tree("playoff_tree_s14_l12.html")
    assert t["byes"] == [7]
    g = by_id(t)
    cons, final = g[7411], g[7427]
    assert cons["round"] == final["round"] == "Round 2"
    assert cons["bye_seeds"] == [7] and cons["feeders"] == [7400]
    assert cons["is_consolation"] and not cons["is_final"]
    assert final["is_final"] and not final["is_consolation"]
    assert sum(1 for x in t["games"] if x["is_final"]) == 1


def test_s19_booked_but_not_seeded():
    """The tree is posted as soon as the ice is booked -- real dates, real game ids, no names."""
    t = tree("playoff_tree_s19_l79.html")
    assert t["title"] == "Adult D1 Playoffs"
    assert t["byes"] == [1, 2]
    g = by_id(t)
    assert not any(x["played"] for x in t["games"])
    assert all(team["name"] is None for x in t["games"] for team in x["teams"])
    assert g[9867]["seeds"] == [4, 5]
    assert g[9867]["when"] == "Sun Jan 31st 10:00PM Baptist Health Iceplex Rink 1"
    assert g[9898]["bye_seeds"] == [1]
    assert g[9910]["is_final"] and g[9893]["is_consolation"]


def test_no_tree_returns_none():
    assert pt.parse_playoff_tree("<html><body><p>nothing here</p></body></html>") is None
