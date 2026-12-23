"""Parsing for TimeToScore's playoff tree page.

  display-playoff?stat_class=1&league=4&season=S&level=L&conf=0

Linked from the standings page as "Playoff Tree". This is the ONLY place the bracket STRUCTURE is
published: a playoff game on the schedule is tagged `game_type: "Playoff"` and nothing more, so the
rounds, the seeds and the byes cannot be reconstructed from the schedule alone. Before this parser
existed the dashboard had no honest way to draw a bracket -- the game counts alone are misleading
(6 games for 8 teams, where a full single-elimination bracket needs 7).

The tree is posted with empty slots as soon as the games are booked, well before seeding is settled.
That is what lets the dashboard show the real shape -- real dates, rinks and game ids -- during the
run-in, and fill the names in as they are decided.

Pure parsing: nothing here touches the network. `ttscore_client.fetch` does that.
"""
from __future__ import annotations

import re

from .ttscore_client import _int_or_none, _soup, _text


def _label(node) -> str:
    """Like ttscore_client._text, but a non-breaking space becomes a space rather than vanishing.

    The shared helper drops \xa0 outright, which is right for team names (they carry a leading
    `&nbsp;` as padding) and wrong for the headings here: "Adult&nbsp;D Playoffs" would come back
    as "AdultD Playoffs", and the game label "Adult&nbsp;D 4" as "AdultD 4".
    """
    if node is None:
        return ""
    import re as _re
    return _re.sub(r"\s+", " ", node.get_text(strip=True).replace("\xa0", " ")).strip()


def parse_playoff_tree(html: str) -> dict | None:
    """The division's playoff bracket: seeds down the left, one column per round.

    Layout, which the parser leans on rather than guessing at:
      * the first body column holds `[<Level> <n>]` seed labels, one per row, in BRACKET order
        (1, 4, 5, 2, 3, 6, 7, 8 for an 8-team tree) rather than numeric order;
      * every other cell is either the literal text `Bye` or an inner table holding one game: two
        team rows (name + right-aligned score, the winner wrapped in `<font color=red>`), a
        date/rink line, and a `<Level> <n>(<game_id>)` label;
      * a cell's `rowspan` covers exactly the seed rows that feed it, which is what makes the
        bracket a graph rather than three unrelated columns.

    So a game's FEEDERS are the previous column's cells whose rows fall inside its own, and a cell
    that no later cell covers feeds nothing. Those dead ends are consolation games, scheduled
    alongside the bracket but never reaching the championship -- see `_mark_finals` for how the
    one real final is told apart from them.

    Returns None when the page carries no tree (playoffs not booked for that division yet).
    """
    soup = _soup(html)
    outer = soup.find("table")
    if outer is None:
        return None
    rows = [r for r in outer.find_all("tr") if r.find_parent("table") is outer]
    if len(rows) < 3:
        return None
    title = _label(rows[0])
    header = [_text(c) for c in rows[1].find_all(["th", "td"])]
    if not header or header[0].lower() != "rank":
        return None
    body = rows[2:]

    # Rowspan-aware grid: (row, column) -> cell. Without this the columns shift under every rowspan
    # and a Round 2 game lands in the Championship column.
    grid: dict[tuple[int, int], object] = {}
    blocked: set[tuple[int, int]] = set()
    for ri, row in enumerate(body):
        ci = 0
        for cell in [x for x in row.find_all(["td", "th"]) if x.find_parent("table") is outer]:
            while (ri, ci) in blocked:
                ci += 1
            grid[(ri, ci)] = cell
            for k in range(1, int(cell.get("rowspan") or 1)):
                blocked.add((ri + k, ci))
            ci += 1

    seed_at_row: dict[int, int] = {}
    for ri in range(len(body)):
        cell = grid.get((ri, 0))
        if cell is None:
            continue
        m = re.search(r"(\d+)\s*\]", _text(cell))
        if m:
            seed_at_row[ri] = int(m.group(1))

    nodes: dict[tuple[int, int], dict] = {}
    for (ri, ci), cell in grid.items():
        if ci == 0:
            continue
        span = list(range(ri, ri + int(cell.get("rowspan") or 1)))
        # A bye is checked BEFORE the inner-table branch: the site wraps the word "Bye" in its own
        # one-cell table exactly like a game, so testing for an inner table first turns every bye
        # into a phantom game with no teams and no id.
        if _text(cell).lower() == "bye":
            nodes[(ri, ci)] = {"kind": "bye", "rows": span, "seed": seed_at_row.get(ri)}
            continue
        inner = cell.find("table")
        if inner is None:
            continue
        teams, meta = [], []
        for tr in inner.find_all("tr"):
            tds = tr.find_all("td")
            if len(tds) == 2 and tds[1].get("align") == "right":
                name, score = _text(tds[0]), _text(tds[1])
                teams.append({"name": name or None, "score": _int_or_none(score),
                              "winner": tds[0].find("font", color="red") is not None})
            elif _label(tr):
                meta.append(_label(tr))
        game_id = label = when = None
        for line in meta:
            m = re.match(r"^(.*?)\((\d+)\)$", line)
            if m:
                label, game_id = m.group(1).strip(), int(m.group(2))
            else:
                when = line
        nodes[(ri, ci)] = {"kind": "game", "rows": span, "game_id": game_id, "label": label,
                           "when": when, "teams": teams}

    game_rounds = [ci for (_, ci), n in nodes.items() if n["kind"] == "game"]
    if not game_rounds:
        return None
    first_round = min(game_rounds)

    games = []
    for (ri, ci), node in sorted(nodes.items()):
        if node["kind"] != "game":
            continue
        own = set(node["rows"])
        prev = [(k, n) for k, n in nodes.items() if k[1] == ci - 1 and set(n["rows"]) <= own]
        advances_to = next((n["game_id"] for k, n in nodes.items()
                            if k[1] == ci + 1 and own <= set(n["rows"]) and n["kind"] == "game"), None)
        games.append({
            "game_id": node["game_id"], "label": node["label"], "when": node["when"],
            "round_index": ci, "round": header[ci] if ci < len(header) else None,
            "teams": node["teams"],
            # Round 1 participants are the two seeds the cell covers. Later rounds are fed by
            # earlier games and byes, so their participants are not knowable from seeds alone.
            "seeds": ([seed_at_row[r] for r in node["rows"] if r in seed_at_row]
                      if ci == first_round else []),
            "feeders": sorted([n["game_id"] for k, n in prev if n["kind"] == "game" and n["game_id"]]),
            "bye_seeds": sorted([n["seed"] for k, n in prev if n["kind"] == "bye" and n.get("seed")]),
            "advances_to": advances_to,
            "played": any(t.get("score") is not None for t in node["teams"]),
        })
    games.sort(key=lambda g: (g["round_index"], g["game_id"] or 0))
    _mark_finals(games)

    return {
        "title": title,
        "rounds": header[1:],
        "seed_order": [seed_at_row[r] for r in sorted(seed_at_row)],
        "byes": sorted(n["seed"] for n in nodes.values() if n["kind"] == "bye" and n.get("seed")),
        "games": games,
    }


def _mark_finals(games: list[dict]) -> None:
    """Sets `is_final` / `is_consolation` on every game.

    Several games can end the bracket: the championship and one or more consolation games all have
    `advances_to is None`. "The dead end in round 1" does not separate them -- season 14's
    consolation sits in round 2, fed by a round-1 loser and a bye, exactly like a semi-final -- and
    neither does the label, since this season's 7-vs-8 game is simply called "Adult D1 3".

    What does separate them is how much of the bracket drains into each: the championship has every
    other line upstream of it, a consolation has at most one. So count each dead end's transitive
    feeders and take the deepest as the final.
    """
    by_id = {g["game_id"]: g for g in games if g["game_id"]}

    def upstream(game: dict, seen: set[int] | None = None) -> set[int]:
        seen = seen or set()
        for fid in game["feeders"]:
            if fid in seen or fid not in by_id:
                continue
            seen.add(fid)
            upstream(by_id[fid], seen)
        return seen

    ends = [g for g in games if g["advances_to"] is None]
    final = max(ends, key=lambda g: (len(upstream(g)), g["round_index"]), default=None)
    for g in games:
        g["is_final"] = g is final
        g["is_consolation"] = g["advances_to"] is None and g is not final
