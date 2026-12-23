"""Builds data/derived/** (everything the dashboard fetches) from data/raw/** + data/corrections/**.

Run after scripts/scrape.py. Safe to re-run any time -- it only reads raw/corrections and rewrites
derived output, never touching raw scraped data.

Usage: python scripts/build_site_data.py
"""
from __future__ import annotations

import json
import math
import re
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import sys
sys.path.insert(0, str(Path(__file__).parent))
from lib import analytics, corrections as corr, lowdown, spotlight as sp

TREND_WINDOW = 10  # trailing games used for sparklines + the half-split momentum score
MIN_GAMES_FOR_TREND = 3
STALE_AFTER_DAYS = 3   # the league normally posts a scoresheet within a day or two of the game

ROOT = Path(__file__).parent.parent
DATA_RAW = ROOT / "data" / "raw"
CORRECTIONS_DIR = ROOT / "data" / "corrections"
DERIVED = ROOT / "data" / "derived"
FRANCHISES_PATH = ROOT / "data" / "franchises.json"
SEASON_LABELS_PATH = ROOT / "data" / "raw" / "season_labels.json"
YOUTUBE_VIDEOS_PATH = ROOT / "data" / "raw" / "youtube_videos.json"
RINK_EVENTS_RAW_PATH = ROOT / "data" / "raw" / "rink_events.json"
PLAYERS_RAW_DIR = ROOT / "data" / "raw" / "players"
POSITIONS_PATH = ROOT / "data" / "positions.json"
IDENTITIES_PATH = ROOT / "data" / "player_identities.json"
ON_ICE_DIR = ROOT / "data" / "on_ice"
LEAGUES_RAW_DIR = ROOT / "data" / "raw" / "leagues"

_DAY_ABBR = {"Mon": "Monday", "Tue": "Tuesday", "Wed": "Wednesday", "Thu": "Thursday",
             "Fri": "Friday", "Sat": "Saturday", "Sun": "Sunday"}


def _load_json(path: Path, default=None):
    if path.exists():
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    return default


def _strip_timestamps(obj):
    """The same structure with every generated_at removed, at any depth."""
    if isinstance(obj, dict):
        return {k: _strip_timestamps(v) for k, v in obj.items() if k != "generated_at"}
    if isinstance(obj, list):
        return [_strip_timestamps(v) for v in obj]
    return obj


def _save_json(path: Path, data, *, always: bool = False) -> None:
    """Writes the file -- unless the only thing that would change is a generated_at timestamp.

    Every build stamps generated_at with the wall clock, so an unconditional write made ~50 derived
    files "change" on every run even when the inputs were identical. Two jobs overlapping then
    conflicted on every one of those files, and that is what kept the refresh workflow's rebase
    failing and losing the run. Skipping the no-op write makes the build deterministic for unchanged
    inputs, so a rebase only ever has real changes to reconcile.

    The retained timestamp is also the more honest one: it says when this content was produced, not
    when the build last ran.

    `always` opts a file out of the skip. meta.json needs it: its whole content is the timestamp,
    so stripped of timestamps it compares equal to itself forever and the skip froze it at the
    first build. That is the one file the site reads for its "Updated ..." stamp, so the page kept
    claiming Oct 5 while the data under it refreshed nightly.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and not always:
        try:
            with open(path, encoding="utf-8") as f:
                old = json.load(f)
            if _strip_timestamps(old) == _strip_timestamps(data):
                return
        except (json.JSONDecodeError, OSError, UnicodeDecodeError):
            pass  # unreadable or half-written -- fall through and rewrite it
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, sort_keys=False)


def load_franchises() -> dict:
    """Only the actual franchise entries -- excludes sibling config keys in the same file, like
    'rink_calendars', that aren't shaped like a franchise."""
    data = _load_json(FRANCHISES_PATH, {})
    return {k: v for k, v in data.items() if k != "rink_calendars"}


def load_game_videos() -> dict[int, dict]:
    """game_id -> {video_id, title, url} for every scraped YouTube video whose description names a
    game_id. Multiple videos could in principle name the same game_id (a re-upload); last one wins,
    which is fine at this scale."""
    videos = _load_json(YOUTUBE_VIDEOS_PATH, [])
    return {v["game_id"]: {"video_id": v["video_id"], "title": v["title"], "url": v["url"]}
            for v in videos if v.get("game_id") is not None}


def season_label(season_id: int) -> str:
    labels = _load_json(SEASON_LABELS_PATH, {})
    return labels.get(str(season_id), f"Season {season_id}")


def discover_seasons() -> list[int]:
    if not (DATA_RAW / "seasons").exists():
        return []
    return sorted(int(p.name) for p in (DATA_RAW / "seasons").iterdir() if p.name.isdigit())


_MONTH_NUM = {"Jan": 1, "Feb": 2, "Mar": 3, "Apr": 4, "May": 5, "Jun": 6,
              "Jul": 7, "Aug": 8, "Sep": 9, "Oct": 10, "Nov": 11, "Dec": 12}


def _season_base_year(season_id: int) -> int:
    """The site's season labels ('WM Fall 2025', 'WSpring 2026', ...) carry a real year -- when a
    season has no label yet (brand new, still just 'Season N'), fall back to the current real year,
    since a season with no label is by definition the one starting now."""
    m = re.search(r"(\d{4})", season_label(season_id))
    return int(m.group(1)) if m else datetime.now().year


def assign_iso_dates(games: list[dict], season_id: int) -> None:
    """Mutates each game dict in place, adding 'iso_date'. Does NOT trust the games to already be in
    chronological order -- game_id on this site is assigned at scheduling time, not game time, so it
    is very much NOT reliably chronological within a season (a game created later can easily have a
    lower id than one created earlier but played first). The site's dates never carry a year either
    ("Thu Sep 17"), so both problems are solved together here from the (month, day) values alone:
      1. Detect whether this season crosses a calendar-year boundary at all (spread between its
         earliest and latest month > 6 -- a real season never spans more than ~7 months, so a spread
         that large only happens when Jan/Feb/etc. dates actually belong to the *following* year).
      2. If it does, shift the "early" months (< July) into a 13-24 range purely for sorting/year-
         assignment purposes, so Sep..Dec sorts before Jan..Jun as it should.
      3. The season's label year is the base; shifted (i.e. actually-next-year) months get base+1.
    """
    if not games:
        return
    parsed = []
    for g in games:
        parts = g["date"].split()
        month, day = _MONTH_NUM[parts[1][:3]], int(parts[2])
        parsed.append((g, month, day))

    months_present = {m for _, m, _ in parsed}
    crosses_new_year = (max(months_present) - min(months_present)) > 6
    base_year = _season_base_year(season_id)

    def sort_key(item):
        _, month, day = item
        adj_month = month if (not crosses_new_year or month >= 7) else month + 12
        return (adj_month, day)

    for g, month, day in sorted(parsed, key=sort_key):
        year = base_year if (not crosses_new_year or month >= 7) else base_year + 1
        g["iso_date"] = f"{year:04d}-{month:02d}-{day:02d}"


_CAREER_NAME_INDEX: dict[str, int] | None = None
_CAREER_NAME_BY_ID: dict[int, str] = {}

_ALIAS_TO_CANONICAL: dict[int, int] | None = None


def alias_to_canonical() -> dict[int, int]:
    """alias player id -> the id it should be counted as, from data/player_identities.json.

    The league site issues a new player id each time someone is added to another team's roster, so
    one person can hold several, each with its own partial career page. Nothing on the site ties
    them together. Left unmerged, the Spotlight grades each slice separately and a skater can show
    fewer overall games than they have played for us alone -- our own roster merges by name, the
    career aggregation cannot. This is the hand-maintained bridge; see the file's _help."""
    global _ALIAS_TO_CANONICAL
    if _ALIAS_TO_CANONICAL is None:
        raw = _load_json(IDENTITIES_PATH, {})
        mapping: dict[int, int] = {}
        for alias, row in raw.items():
            if not alias.isdigit() or not isinstance(row, dict):
                continue
            canonical = row.get("canonical")
            if canonical is None or int(alias) == int(canonical):
                continue
            mapping[int(alias)] = int(canonical)
        # Follow chains (a -> b -> c) so the map is flat, and refuse to loop on a cycle.
        resolved: dict[int, int] = {}
        for alias in mapping:
            seen = {alias}
            target = mapping[alias]
            while target in mapping and target not in seen:
                seen.add(target)
                target = mapping[target]
            resolved[alias] = target
        _ALIAS_TO_CANONICAL = resolved
    return _ALIAS_TO_CANONICAL


def canonical_pid(pid: int | None) -> int | None:
    """The one id a player's games should all be credited to. Identity for anyone unaliased."""
    if pid is None:
        return None
    return alias_to_canonical().get(pid, pid)


_ALIAS_NAMES: dict[str, str] | None = None


def alias_name_to_canonical_name() -> dict[str, str]:
    """Scoresheet spelling -> the spelling to count it under, from data/player_identities.json.

    The id map cannot do this job on its own: our roster is grouped by the name printed on the
    scoresheet, before anything has resolved an id, so "Christopher Rhomberg" and "Chris Rhomberg"
    become two rows no matter how their ids merge."""
    global _ALIAS_NAMES
    if _ALIAS_NAMES is None:
        out: dict[str, str] = {}
        for alias, row in _load_json(IDENTITIES_PATH, {}).items():
            if not alias.isdigit() or not isinstance(row, dict):
                continue
            target = row.get("canonical_name")
            if not target:
                continue
            for spelling in row.get("alias_names") or []:
                if spelling and spelling != target:
                    out[spelling] = target
        _ALIAS_NAMES = out
    return _ALIAS_NAMES


def canonical_name(name: str | None) -> str | None:
    """The spelling a player's rows should be grouped under. Identity for anyone unaliased."""
    if name is None:
        return None
    return alias_name_to_canonical_name().get(name, name)


def canonical_position(positions_raw: dict, pid: int | None, name: str | None) -> str | None:
    """Hand-set position for a player, looked up across every id and spelling they answer to.

    A position keyed against a duplicate id (or an old "name:" key from before the id was pinned
    down) has to survive the merge, or fixing the identity silently blanks the position."""
    keys: list[str] = []
    if pid is not None:
        keys.append(str(pid))
        keys += [str(a) for a, c in alias_to_canonical().items() if c == pid]
    if name:
        keys.append(f"name:{name}")
        keys += [f"name:{a}" for a, c in alias_name_to_canonical_name().items() if c == name]
    for key in keys:
        pos = (positions_raw.get(key) or {}).get("pos")
        if pos:
            return pos
    return None


def career_name_index() -> dict[str, int]:
    """name -> player_id across everyone the league has ever shown us, built once.

    The season's team pages only name players the league rostered on a team that season, which is
    precisely not the sub a scoresheet leaves off. Two wider sources between them can name one:
    the career pages under data/raw/players/ (everyone who has appeared in our division, in every
    season and league they have played), and the league's own division player tables (everyone in
    every division we scrape, including the ones our division never plays -- a sub borrowed from
    a C3 team has no career page here, because nothing ever had a reason to fetch it).

    A name more than one player id answers to is dropped rather than guessed at, which leaves it
    as unresolvable as it already was."""
    global _CAREER_NAME_INDEX
    if _CAREER_NAME_INDEX is None:
        seen: dict[str, set[int]] = defaultdict(set)
        for path in (sorted(PLAYERS_RAW_DIR.glob("*.json")) if PLAYERS_RAW_DIR.exists() else []):
            page = _load_json(path, {})
            raw_pid = page.get("player_id")
            pid = canonical_pid(raw_pid)
            if pid is None:
                continue
            if page.get("name"):
                # The canonical id's own page names the player; an alias's page only fills a gap,
                # so a merged player is never displayed under the duplicate's spelling.
                if raw_pid == pid:
                    _CAREER_NAME_BY_ID[pid] = page["name"]
                else:
                    _CAREER_NAME_BY_ID.setdefault(pid, page["name"])
            # Both spellings: the career page's own, and the one the team page rostered them
            # under, which is what a scoresheet (and so an added entry) tends to match.
            for key in (page.get("name"), page.get("roster_name")):
                if key:
                    seen[key].add(pid)
        for path in (sorted(LEAGUES_RAW_DIR.glob("*/*/level_*_players.json")) if LEAGUES_RAW_DIR.exists() else []):
            for row in _load_json(path, []):
                pid, name = canonical_pid(row.get("player_id")), row.get("name")
                if pid is not None and name:
                    seen[name].add(pid)
                    _CAREER_NAME_BY_ID.setdefault(pid, name)
        _CAREER_NAME_INDEX = {n: next(iter(ids)) for n, ids in seen.items() if len(ids) == 1}
    return _CAREER_NAME_INDEX


def career_name(pid: int) -> str | None:
    """Display name for a player id from their career page -- the one source that has it for a sub,
    who by definition isn't on the team page the leaderboard takes its names from."""
    career_name_index()
    return _CAREER_NAME_BY_ID.get(pid)


class SeasonData:
    """Everything scraped for one season: every division team's schedule/stats + standings.

    `division_team_pages` covers every team in our division that season (the scraper pulls all of
    them, not just ours) -- `our_team_pages` is just the subset that belongs to one of our own
    franchises, kept around because several views (team summary, head-to-head, schedule heatmap) are
    intentionally scoped to "us", not the whole division.
    """

    def __init__(self, season_id: int, franchises: dict):
        self.season_id = season_id
        self.dir = DATA_RAW / "seasons" / str(season_id)
        self.standings = _load_json(self.dir / "standings.json", [])
        self.team_name_by_id: dict[int, str] = {r["team_id"]: r["name"] for r in self.standings}

        our_ids = {int(tid) for f in franchises.values() for tid in f["team_ids"]}

        self.division_team_pages: dict[int, dict] = {}
        self.name_to_player_id: dict[int, dict[str, int]] = {}
        self.pid_to_name: dict[int, dict[int, str]] = {}
        for row in self.standings:
            team_id = row["team_id"]
            page = _load_json(self.dir / f"schedule_{team_id}.json")
            if page is None:
                continue
            assign_iso_dates(page["games"], season_id)
            self.division_team_pages[team_id] = page
            name_map = {}
            for prow in page["player_stats"] + page["goalie_stats"]:
                if prow.get("player_id") is not None:
                    name_map[prow["name"]] = canonical_pid(prow["player_id"])
            self.name_to_player_id[team_id] = name_map
            self.pid_to_name[team_id] = {pid: name for name, pid in name_map.items()}

        self.our_team_pages = {tid: p for tid, p in self.division_team_pages.items() if tid in our_ids}
        self.our_team_name = {tid: self.team_name_by_id.get(tid) for tid in self.our_team_pages}

        self.league_name_to_player_id = career_name_index()

    def resolve_name(self, name: str | None, name_map: dict[str, int]) -> int | None:
        """Roster name -> player id: the team's own page first, then every career page we hold.

        The fallback is what makes an added skater (`kind: roster_add`) count for anything. A sub
        is borrowed from another team, so they are on nobody's team page but ours -- without it
        they sit on the roster resolving to no player id, and the game, the goal and the +/- all
        land nowhere, which looks exactly like the tag never happened. `name_map` stays narrow on
        purpose: it doubles as the 'which bench is this team' test in `_team_side`, which a
        league-wide map would match on both sides at once."""
        if not name:
            return None
        pid = name_map.get(name)
        return canonical_pid(pid if pid is not None else self.league_name_to_player_id.get(name))

    def load_corrected_boxscore(self, game_id: int) -> dict | None:
        box = _load_json(self.dir / f"boxscore_{game_id}.json")
        if box is None:
            return None
        return corr.apply_corrections(box, corr.load_corrections(CORRECTIONS_DIR, game_id))


def _team_side(box: dict, team_name: str, name_map: dict[str, int]) -> str:
    if box["home_name"] == team_name:
        return "home"
    if box["away_name"] == team_name:
        return "away"
    # fall back to whichever side's roster contains this team's known player names
    home_roster_names = {p["name"] for p in box["rosters"].get(box["home_name"], [])}
    return "home" if set(name_map) & home_roster_names else "away"


def _bump(per_player: dict, pid: int | None, field: str, amt: int = 1) -> None:
    if pid is None:
        return
    per_player.setdefault(pid, {"goals": 0, "primary_assists": 0, "secondary_assists": 0, "pims": 0})
    per_player[pid][field] += amt


def roster_index(roster: list[dict]) -> tuple[dict[int, str], dict[int, list[str]]]:
    """(number -> name for numbers that identify one player, number -> names for numbers two or
    more players share). A scoresheet only says "#47 scored"; if the roster lists two #47s nobody
    can be credited from the number alone, so shared numbers are kept out of the lookup and
    reported separately so the site can show the ambiguity instead of guessing. The one share
    that isn't ambiguous is a skater and the goalie slot (usually "ALT Goalie") both wearing #1:
    a goal, assist or penalty on that number is the skater's.

    Entries with no number at all (often a backup goalie, sometimes just a data-entry gap) are
    excluded from the lookup on purpose: goals with no scorer / no secondary assist are ALSO
    encoded as None in the source data, and dict.get(None) would otherwise silently match that
    same None key and credit a phantom goal/assist to whichever player is missing a number."""
    by_number: dict[int, list[dict]] = defaultdict(list)
    for p in roster:
        if p["number"] is not None:
            by_number[p["number"]].append(p)
    unique: dict[int, str] = {}
    shared: dict[int, list[str]] = {}
    for n, ps in by_number.items():
        skaters = [p for p in ps if p.get("position") != "G"]
        if len(ps) == 1:
            unique[n] = ps[0]["name"]
        elif len(skaters) == 1:
            unique[n] = skaters[0]["name"]
        else:
            shared[n] = [p["name"] for p in ps]
    return unique, shared


def credited_name(value, roster_by_number: dict[int, str]) -> str | None:
    """The roster name a goal's scorer/assist field points at.

    The field is the jersey number the scorekeeper wrote, which is the join key back to the
    roster -- except when a correction had to name the player outright, because two of them wore
    that number and the number alone can't say which. Same convention as an on-ice tag token:
    an int is a number, a str is already the name."""
    if isinstance(value, str):
        return value
    return roster_by_number.get(value) if value is not None else None


def resolve_on_ice(season: "SeasonData", token, roster: list[dict], name_map: dict[str, int]) -> int | None:
    """An on-ice tag names a skater by jersey number (int) or, when the sheet gave them no number
    or two of them share one, by roster name (str). Returns the player id or None."""
    if isinstance(token, str):
        return season.resolve_name(token, name_map)
    unique, _ = roster_index(roster)
    return season.resolve_name(unique.get(token), name_map)


def build_team_game_log(season: SeasonData, team_id: int) -> tuple[dict[int, list[dict]], list[dict]]:
    """Returns (player_id -> chronological per-game stat dicts, team-level chronological results)
    for one team's games in one season, corrections already applied. Every player on a game's roster
    gets an entry for that game (zeros if they didn't record anything), so a trend series doesn't
    silently skip a quiet night."""
    page = season.division_team_pages.get(team_id)
    if page is None:
        return {}, []
    _season_tag = season_label(season.season_id)  # resolved once, not per player-game
    name_map = season.name_to_player_id.get(team_id, {})
    team_name = season.team_name_by_id.get(team_id)

    player_logs: dict[int, list[dict]] = defaultdict(list)
    team_log: list[dict] = []
    cume_diff = 0
    cume_wl = 0

    final_games = sorted([g for g in page["games"] if g["is_final"]], key=lambda g: (g["iso_date"], g["game_id"]))
    for game in final_games:
        is_home = game["home_name"] == team_name
        gf, ga = (game["home_goals"], game["away_goals"]) if is_home else (game["away_goals"], game["home_goals"])
        result = "W" if gf > ga else ("L" if gf < ga else "T")
        cume_diff += gf - ga
        cume_wl += 1 if result == "W" else (-1 if result == "L" else 0)
        team_log.append({
            "game_id": game["game_id"], "date": game["date"], "iso_date": game["iso_date"],
            "gf": gf, "ga": ga, "result": result, "cume_diff": cume_diff, "cume_wl": cume_wl,
        })

        if not game["has_boxscore"]:
            continue
        box = season.load_corrected_boxscore(game["game_id"])
        if box is None:
            continue
        side = _team_side(box, team_name, name_map)
        side_name = box["home_name"] if side == "home" else box["away_name"]
        roster = box["rosters"].get(side_name, [])
        roster_by_number, _ = roster_index(roster)

        # Everyone listed on the sheet dressed, whether or not their number is usable for
        # crediting goals -- a blank or shared number must not cost a player the game.
        per_player: dict[int, dict] = {}
        for p in roster:
            pid = season.resolve_name(p["name"], name_map)
            if pid is not None:
                per_player.setdefault(pid, {"goals": 0, "primary_assists": 0, "secondary_assists": 0, "pims": 0})

        for goal in box["goals"]:
            if goal["team"] != side:
                continue
            if goal["scorer_number"] is not None:
                _bump(per_player, season.resolve_name(credited_name(goal["scorer_number"], roster_by_number), name_map), "goals")
            if goal["assist1_number"] is not None:
                _bump(per_player, season.resolve_name(credited_name(goal["assist1_number"], roster_by_number), name_map), "primary_assists")
            if goal["assist2_number"] is not None:
                _bump(per_player, season.resolve_name(credited_name(goal["assist2_number"], roster_by_number), name_map), "secondary_assists")

        for pen in box["penalties"].get(side, []):
            if pen.get("minutes") and pen.get("number") is not None:
                _bump(per_player, season.resolve_name(roster_by_number.get(pen["number"]), name_map), "pims", pen["minutes"])

        for pid, stats in per_player.items():
            points = stats["goals"] + stats["primary_assists"] + stats["secondary_assists"]
            player_logs[pid].append({
                "game_id": game["game_id"], "date": game["date"], "iso_date": game["iso_date"],
                # Carried so a trend window can refuse to span a season break. Our own leaderboard
                # has a CAREER section built from these same rows across every season, so without
                # this the clamp in trend_from_log silently does nothing there and the "last 10
                # games" quietly becomes "the last 10 games of two different seasons".
                "season_label": _season_tag,
                # Which bench this entry was earned on. A player can appear for two teams in one
                # division in one season, so "whose leaderboard does this game belong on" cannot be
                # answered from the player id alone -- see build_leaderboards.
                "team": team_name,
                "goals": stats["goals"], "primary_assists": stats["primary_assists"],
                "secondary_assists": stats["secondary_assists"], "points": points, "pims": stats["pims"],
            })

    return dict(player_logs), team_log


def trend_block(values: list[float], secondary: list[float] | None = None,
                baseline_rate: float | None = None) -> dict:
    """Builds the {sparkline, spark_svg, momentum} block used everywhere in the dashboard, from a
    chronological numeric series (design template section 4: half-split trend + momentum score +
    Python-rendered sparkline, all precomputed here so the client does zero aggregation).
    `secondary` (e.g. goals, when `values` is points) feeds the momentum score's lower-weight term;
    defaults to `values` itself when not given.

    This is the bare-series form, kept for team series (goal differential, points pace) which have
    no per-entity scoring rate to judge against. Player trends go through trend_from_log, which
    knows the dates and so can bound the window properly.
    """
    window = values[-TREND_WINDOW:]
    if len(window) < 2 * analytics.MIN_HALF_GAMES:
        momentum = {"direction": "steady", "value": 0.0,
                    "label": f"needs {2 * analytics.MIN_HALF_GAMES} games in the window"}
    else:
        secondary_window = (secondary or values)[-TREND_WINDOW:]
        score = analytics.momentum_score(window, secondary_window)
        momentum = analytics.trend_label(score, analytics.momentum_threshold(baseline_rate))
    return {"sparkline": window, "spark_svg": analytics.line_spark_svg(window), "momentum": momentum}


def _season_of(g: dict) -> str | None:
    return g.get("season_label")


def trend_from_log(games: list[dict], key: str = "points", secondary_key: str | None = "goals",
                   window: int = TREND_WINDOW, as_of: str | None = None,
                   date_key: str = "iso_date") -> dict:
    """Momentum over a bounded window of a player's game log.

    Three things the old bare-series version could not do, because it was handed a list of numbers
    with the dates already thrown away:

    * **The window stops at the season boundary.** "The last 10 rows of the log" is not a window.
      On the Dec 2026 player profiles it crossed a season for 61% of players and mixed two tiers
      for 44%, averaging C3 and C2 games into one "trend" -- and the profile log spans every league
      the player has ever appeared in, so a summer break just closed over silently.
    * **Both halves need real evidence** (analytics.MIN_HALF_GAMES), instead of calling game 1 vs
      games 2-3 a trend.
    * **A window that stopped is reported as inactive**, not frozen hot. Staleness is measured
      against `as_of` -- the most recent game in the dataset, not today -- so rebuilding old data
      gives the same answer every time.

    The hot/cold cutoff is the player's own (analytics.momentum_threshold), computed from their rate
    across the clamped season rather than from a flat league-wide number.
    """
    games = [g for g in games if g.get(key) is not None]
    if not games:
        return {"sparkline": [], "spark_svg": "", "momentum":
                {"direction": "steady", "value": 0.0, "label": "no games"}}

    # Clamp to the most recent season present: a window may not span a break or a tier change.
    latest_season = _season_of(games[-1])
    season_games = [g for g in games if _season_of(g) == latest_season] if latest_season else games

    values = [g[key] for g in season_games]
    secondary = [g[secondary_key] or 0 for g in season_games] if secondary_key else None
    win = values[-window:]
    spark = {"sparkline": win, "spark_svg": analytics.line_spark_svg(win)}

    def steady(why):
        return {**spark, "momentum": {"direction": "steady", "value": 0.0, "label": why,
                                      "window_games": len(win), "season": latest_season}}

    if len(win) < 2 * analytics.MIN_HALF_GAMES:
        return steady(f"needs {2 * analytics.MIN_HALF_GAMES} games this season")

    # Has this window actually stopped? Measured against the dataset's latest game.
    last_played = (season_games[-1].get(date_key) or season_games[-1].get("date"))
    if as_of and last_played:
        try:
            gap = (datetime.strptime(as_of, "%Y-%m-%d") - datetime.strptime(last_played, "%Y-%m-%d")).days
        except ValueError:
            gap = 0
        if gap > analytics.STALE_DAYS:
            return {**spark, "momentum": {
                "direction": "inactive", "value": 0.0, "label": f"no games in {gap} days",
                "window_games": len(win), "season": latest_season, "days_since": gap}}

    # Baseline = this player's own rate across the clamped season, which is what the window is
    # judged against. Using the season rather than the window itself means a player who has been
    # hot all season does not keep re-clearing their own bar.
    baseline = sum(values) / len(values) if values else 0.0
    score = analytics.momentum_score(win, (secondary or values)[-window:])
    momentum = analytics.trend_label(score, analytics.momentum_threshold(baseline))
    momentum.update({"window_games": len(win), "season": latest_season,
                     "baseline_rate": round(baseline, 2)})
    return {**spark, "momentum": momentum}


def collect_division_logs(season: SeasonData) -> dict:
    """One season's per-player game logs across every division team (not just ours), plus each
    team's own chronological results. Shared by our-team leaderboards, division-wide leaderboards,
    league outliers, and insights, so the (cheap, disk-only) box-score walk only happens once."""
    player_logs: dict[int, list[dict]] = defaultdict(list)
    names: dict[int, str] = {}
    # Games per team, not the last team seen: a sub appears on two teams' sheets in one season, and
    # whoever the walk happened to reach last shouldn't become the team they're listed under.
    games_by_pid_team: dict[int, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    team_logs: dict[int, list[dict]] = {}
    reported_extra: dict[int, dict] = {}  # player_id -> {shots, plus_minus} as last reported by the site

    for team_id, page in season.division_team_pages.items():
        player_log, team_log = build_team_game_log(season, team_id)
        pid_to_name = season.pid_to_name.get(team_id, {})
        team_name = season.team_name_by_id.get(team_id)
        team_logs[team_id] = team_log
        for pid, entries in player_log.items():
            player_logs[pid].extend(entries)
            # A sub is on no team page, so only their career page can name them.
            names[pid] = pid_to_name.get(pid) or names.get(pid) or career_name(pid)
            games_by_pid_team[pid][team_name] += len(entries)
        for row in page["player_stats"]:
            if row.get("player_id") is not None:
                reported_extra[canonical_pid(row["player_id"])] = {"shots": row.get("shots"),
                                                                   "plus_minus": row.get("plus_minus")}

    # Ties go to the team they played more for; a true 50/50 split picks the first by name so the
    # answer doesn't change between builds.
    teams_by_pid = {pid: max(sorted(counts), key=lambda t: counts[t]) for pid, counts in games_by_pid_team.items()}

    return {
        "player_logs": dict(player_logs), "names": names, "teams_by_pid": teams_by_pid,
        "team_logs": team_logs, "reported_extra": reported_extra,
    }


def _finalize_leaderboard(logs: dict[int, list[dict]], names: dict[int, str],
                           reported_extra: dict[int, dict], plus_minus: dict[int, dict] | None = None) -> list[dict]:
    # "Has this player stopped playing?" is only answerable against the division's own clock, not
    # the wall clock: the most recent game ANYONE in this division played. A player whose last game
    # was in October is stale in a division still playing in December, and not stale at all in one
    # that finished in October.
    as_of = max((e["iso_date"] for entries in logs.values() for e in entries if e.get("iso_date")),
                default=None)
    out = []
    for pid, entries in logs.items():
        entries = sorted(entries, key=lambda e: (e["iso_date"], e["game_id"]))
        games = len(entries)
        goals = sum(e["goals"] for e in entries)
        pa = sum(e["primary_assists"] for e in entries)
        sa = sum(e["secondary_assists"] for e in entries)
        pims = sum(e["pims"] for e in entries)
        hat_tricks = sum(1 for e in entries if e["goals"] >= 3)
        points = goals + pa + sa
        extra = reported_extra.get(pid, {})
        out.append({
            "player_id": pid, "name": names.get(pid), "games_played": games,
            "goals": goals, "primary_assists": pa, "secondary_assists": sa,
            "assists": pa + sa, "points": points,
            "points_per_game": round(points / games, 2) if games else 0,
            "pims": pims, "hat_tricks": hat_tricks,
            "shots_as_reported": extra.get("shots"), "plus_minus_as_reported": extra.get("plus_minus"),
            "plus_minus_tagged": (plus_minus or {}).get(pid),
            **trend_from_log(entries, "points", "goals", as_of=as_of),
        })
    # Momentum (not raw points) is the default sort everywhere, per the design template -- it surfaces
    # "who's heating up that you weren't watching" instead of just restating the standings.
    out.sort(key=lambda r: r["momentum"]["value"], reverse=True)
    return out


def stamp_leaderboard_positions(our_leaderboards: dict, division_leaderboards: dict) -> None:
    """Copy the hand-keyed position onto every leaderboard row, in place.

    The leaderboard is assembled from game logs, which carry no position, while the Players grid
    reads it off the spotlight index. The two are built from the same positions.json but at
    different points in the run, so the position is stamped here rather than threaded through
    _finalize_leaderboard: one source, applied once, and the two views cannot drift apart.

    Name keys are applied only to our own leaderboards. A "name:<Full Name>" entry exists because
    that player could not be pinned to a single league id, and our roster is the only population
    where the name is known to be unambiguous -- across the whole division it is not.
    """
    raw = _load_json(POSITIONS_PATH, {})
    by_id: dict[int, str | None] = {}
    for k, v in raw.items():
        if not k.isdigit():
            continue
        # Through the identity map, same as the spotlight's copy -- see build_player_spotlights.
        cid, pos = canonical_pid(int(k)), (v.get("pos") or None)
        if pos is not None or cid not in by_id:
            by_id[cid] = pos if pos is not None else by_id.get(cid)
    by_name = {k[5:]: (v.get("pos") or None) for k, v in raw.items() if k.startswith("name:")}

    def apply(rows: list[dict], allow_name: bool) -> None:
        for row in rows:
            row["position"] = by_id.get(row.get("player_id")) or (
                by_name.get(row.get("name")) if allow_name else None)

    apply(our_leaderboards.get("career") or [], True)
    for rows in (our_leaderboards.get("by_season") or {}).values():
        apply(rows, True)
    for rows in (division_leaderboards or {}).values():
        apply(rows, False)


def build_leaderboards(seasons: list[SeasonData], division_logs: dict[int, dict]) -> tuple[dict, dict]:
    """Returns (our_team_leaderboards, division_wide_leaderboards_by_season)."""
    our_career_logs: dict[int, list[dict]] = defaultdict(list)
    our_career_names: dict[int, str] = {}
    our_career_extra: dict[int, dict] = {}
    our_by_season: dict[int, list[dict]] = {}
    division_by_season: dict[int, list[dict]] = {}
    pm_all = build_plus_minus(seasons)
    pm, pm_by_season = pm_all["players"], pm_all["by_season"]

    for season in seasons:
        dl = division_logs[season.season_id]
        our_team_names = {season.team_name_by_id.get(tid) for tid in season.our_team_pages}
        our_pids = {pid for pid, team in dl["teams_by_pid"].items() if team in our_team_names}

        # Only the games actually played on our bench. `teams_by_pid` assigns each player to the
        # one team they played most for, so taking their whole log credited every game to that
        # team -- a player who split a season between us and a division opponent had the
        # opponent's games counted on our leaderboard too. That stayed invisible while each stint
        # sat under its own league player id; merging a split identity is what surfaced it
        # (Christopher Mayor's 3 games for Motorboatin' Joes, WSummer 2026).
        def ours_only(pid: int) -> list[dict]:
            return [e for e in dl["player_logs"][pid] if e.get("team") in our_team_names]

        our_logs_this_season = {pid: logs for pid in our_pids if (logs := ours_only(pid))}
        our_by_season[season.season_id] = _finalize_leaderboard(our_logs_this_season, dl["names"], dl["reported_extra"], pm_by_season.get(season.season_id, {}))

        for pid in our_pids:
            our_career_logs[pid].extend(ours_only(pid))
            our_career_names[pid] = dl["names"][pid]
        our_career_extra.update(dl["reported_extra"])

        division_rows = _finalize_leaderboard(dl["player_logs"], dl["names"], dl["reported_extra"], pm_by_season.get(season.season_id, {}))
        for row in division_rows:
            row["team"] = dl["teams_by_pid"].get(row["player_id"])
        division_by_season[season.season_id] = division_rows

    our_leaderboards = {
        "career": _finalize_leaderboard(our_career_logs, our_career_names, our_career_extra, pm),
        "by_season": our_by_season,
    }
    return our_leaderboards, division_by_season


def build_team_pace(seasons: list[SeasonData], division_logs: dict[int, dict]) -> dict:
    """Per season, every division team's chronological cumulative goal-diff / win-loss pace --
    powers an 'our pace vs. the division' comparison chart."""
    out = {}
    for season in seasons:
        dl = division_logs[season.season_id]
        teams = []
        for team_id, team_log in dl["team_logs"].items():
            teams.append({
                "team_id": team_id, "name": season.team_name_by_id.get(team_id),
                "is_us": team_id in season.our_team_pages, "games": team_log,
            })
        out[season.season_id] = teams
    return out


def build_standings(seasons: list[SeasonData], team_pace: dict, ctx: "LeagueContext", franchises: dict) -> dict:
    """Our division's table for every season we played, straight from the league's standings
    (the official ledger), plus each team's last five results from the box-score walk. The
    players scrape keeps a fuller copy of the standings under data/raw/leagues/<league>/<season>/
    than the team-page scrape does (which can be a pre-season stub), so prefer that one."""
    our_league = next((int(f["league"]) for f in franchises.values() if f.get("league")), 4)
    out = {}
    for season in seasons:
        our_ids = set(season.our_team_pages)
        rows = ctx.standings.get((our_league, season.season_id)) or season.standings
        our_row = next((r for r in rows if r["team_id"] in our_ids), None)
        if not our_row or our_row.get("level_id") is None:
            continue
        pace = {t["name"]: t["games"] for t in team_pace.get(season.season_id, [])}
        table = []
        for r in rows:
            if r["level_id"] != our_row["level_id"]:
                continue
            last5 = [g["result"] for g in (pace.get(r["name"]) or [])[-5:]]
            table.append({**r, "is_us": r["team_id"] in our_ids, "last5": last5,
                          "diff": (r["gf"] or 0) - (r["ga"] or 0) if r.get("gf") is not None else None})
        # Points, then wins, then goal diff. Shared with the Lowdown's week-start replay (see
        # lib/lowdown.rank_key) so the movers strip can never contradict this table.
        table.sort(key=lowdown.rank_key)
        out[season.season_id] = {"season_label": season_label(season.season_id),
                                 "level_label": our_row["level_label"], "rows": table}
    return out


# Standings outlook: every division team's schedule, strength of schedule, and a projected finish.
OUTLOOK_PRIOR_GAMES = 6       # a team's rating leans on its prior this many games' worth
OUTLOOK_GD_WEIGHT = 0.04      # rating bump per goal of per-game differential (clamped +-3)
OUTLOOK_SLOPE = 6.0           # logistic slope on rating difference -> win probability


def _team_rating(pts: int, gp: int, gd_per_game: float, prior: float) -> float:
    """Points percentage shrunk toward a prior (last season's pts%, else .500), nudged by goal
    differential so a team winning 6-1 rates above one winning 2-1 in shootouts."""
    base = (pts + 2 * OUTLOOK_PRIOR_GAMES * prior) / (2 * (gp + OUTLOOK_PRIOR_GAMES))
    trust = gp / (gp + OUTLOOK_PRIOR_GAMES)  # the goal-diff nudge earns its weight with games played
    return max(0.05, min(0.95, base + max(-3.0, min(3.0, gd_per_game)) * OUTLOOK_GD_WEIGHT * trust))


def _win_prob(ra: float, rb: float) -> float:
    return 1 / (1 + math.exp(-OUTLOOK_SLOPE * (ra - rb)))


def _prior_rating(name: str, previous: list[dict], aliases: dict[str, set[str]]) -> float | None:
    names = aliases.get(name, {name})
    row = next((r for r in previous if r["name"] in names and r.get("gp")), None)
    return (row["pts"] / (2 * row["gp"])) if row else None


def build_outlook(seasons: list[SeasonData], ctx: "LeagueContext", franchises: dict) -> dict:
    our_league = next((int(f["league"]) for f in franchises.values() if f.get("league")), 4)
    # A renamed franchise (us: Globo Gym -> Mid Ice Crisis) keeps its prior.
    aliases: dict[str, set[str]] = {}
    for f in franchises.values():
        group = {f["name"], *f.get("aka", []), *(t["name"] for t in f.get("team_ids", {}).values())}
        for n in group:
            aliases[n] = group
    out = {}
    by_id = {s.season_id: s for s in seasons}
    for season in seasons:
        our_ids = set(season.our_team_pages)
        rows = ctx.standings.get((our_league, season.season_id)) or season.standings
        our_row = next((r for r in rows if r["team_id"] in our_ids), None)
        if not our_row or our_row.get("level_id") is None:
            continue
        division = [r for r in rows if r["level_id"] == our_row["level_id"]]
        names = {r["name"] for r in division}
        # Prior: last season's points% for the same team name (division-wide, any level).
        prev_ids = sorted((sid for sid in by_id if sid < season.season_id), reverse=True)
        previous = (ctx.standings.get((our_league, prev_ids[0])) or by_id[prev_ids[0]].standings) if prev_ids else []
        league_avg_prior = 0.5

        teams = {}
        for r in division:
            page = season.division_team_pages.get(r["team_id"])
            games = []
            for g in (page["games"] if page else []):
                home = g["home_name"] == r["name"]
                opp = g["away_name"] if home else g["home_name"]
                gf, ga = (g["home_goals"], g["away_goals"]) if home else (g["away_goals"], g["home_goals"])
                final = g["is_final"] and gf is not None
                # `time` rides along for the Overview's division upcoming strip -- puck drop matters
                # when a beer-league game can be 10:45 PM.
                games.append({"game_id": g["game_id"], "date": g["date"], "time": g.get("time"), "iso_date": g.get("iso_date"), "opponent": opp, "rink": g.get("rink"),
                              "home": home, "in_division": opp in names, "final": final,
                              "regular": (g.get("game_type") or "").startswith("Regular"), "game_type": g.get("game_type"),
                              "gf": gf if final else None, "ga": ga if final else None,
                              "result": ("W" if gf > ga else "L" if gf < ga else "T") if final else None,
                              "decided_in": g.get("decided_in")})
            played = [g for g in games if g["final"] and g["regular"]]  # the table counts regular season only
            gp = len(played)
            pts = sum(2 if g["result"] == "W" else 1 if (g["result"] == "T" or (g["result"] == "L" and g["decided_in"])) else 0 for g in played)
            gd = sum(g["gf"] - g["ga"] for g in played)
            prior = _prior_rating(r["name"], previous, aliases)
            teams[r["name"]] = {"team_id": r["team_id"], "name": r["name"], "is_us": r["team_id"] in our_ids,
                                "gp": gp, "pts": pts, "gd": gd, "games": games,
                                "prior": prior if prior is not None else league_avg_prior, "prior_source": "last season" if prior is not None else "league average",
                                "rating": _team_rating(pts, gp, (gd / gp) if gp else 0.0, prior if prior is not None else league_avg_prior)}

        # Strength of schedule = average opponent rating, played and remaining, division games only.
        for t in teams.values():
            played_opp = [teams[g["opponent"]]["rating"] for g in t["games"] if g["final"] and g["in_division"] and g["regular"]]
            remaining = [g for g in t["games"] if not g["final"] and g["in_division"] and g["regular"]]
            t["sos_played"] = round(sum(played_opp) / len(played_opp), 3) if played_opp else None
            t["sos_remaining"] = round(sum(teams[g["opponent"]]["rating"] for g in remaining) / len(remaining), 3) if remaining else None
            t["remaining"] = len(remaining)
            exp = 0.0
            for g in remaining:
                p_win = _win_prob(t["rating"], teams[g["opponent"]]["rating"])
                g["win_prob"] = round(p_win, 2)
                exp += 2 * p_win
            t["projected_pts"] = round(t["pts"] + exp, 1)
            t["rating"] = round(t["rating"], 3)
        ranked = sorted(teams.values(), key=lambda t: (-t["projected_pts"], -t["pts"], -t["gd"], t["name"]))
        for i, t in enumerate(ranked):
            t["projected_rank"] = i + 1
        current = sorted(teams.values(), key=lambda t: (-t["pts"], -(t["gd"]), t["name"]))
        for i, t in enumerate(current):
            t["current_rank"] = i + 1
        out[season.season_id] = {"season_label": season_label(season.season_id), "level_label": our_row["level_label"],
                                 "teams": ranked,
                                 "method": ("Rating = points% shrunk toward last season's points% (or .500) over "
                                            f"{OUTLOOK_PRIOR_GAMES} games' worth, plus a goal-differential nudge. Each remaining "
                                            "game is a win probability from the two ratings; projected points add 2 x that. "
                                            "Division games only; OT losses count as a point.")}
    return out


def _franchise_alias_groups(franchises: dict) -> dict[str, set[str]]:
    """Team name -> every name that franchise has gone by, so a rename still reads as "us"."""
    aliases: dict[str, set[str]] = {}
    for f in franchises.values():
        group = {f["name"], *f.get("aka", []), *(t["name"] for t in f.get("team_ids", {}).values())}
        for n in group:
            aliases[n] = group
    return aliases


def build_playoffs(seasons: list[SeasonData], standings: dict, franchises: dict) -> dict:
    """The division's playoff bracket for every season, ours seeded from the live table.

    Two things are joined here. The league publishes the bracket's SHAPE on its own page (see
    lib/playoff_tree) -- rounds, byes, which game feeds which, real dates and game ids -- and posts
    it as soon as the ice is booked, weeks before seeding is settled, with every team name blank.
    The standings say who those blanks will be. So each round-1 slot gets a `projected` name from
    the table's current order, which the league's own names overwrite the moment they appear. That
    is what makes the panel honest during the run-in instead of either empty or invented: the dates
    and the structure are the league's, only the names are ours, and they are labelled as such.

    Seeds come from the standings table, which is already sorted by the league's tiebreak
    (lib/lowdown.rank_key), rather than from the outlook's projected finish -- the user asked for
    the bracket "for the current standings", and a projection that reshuffles the bracket every
    night would read as noise.
    """
    our_names = _franchise_alias_groups(franchises)
    out = {}
    for season in seasons:
        block = standings.get(season.season_id)
        if not block or not block["rows"]:
            continue
        level_id = next((r.get("level_id") for r in block["rows"] if r.get("level_id") is not None), None)
        if level_id is None:
            continue
        tree = _load_json(season.dir / f"playoff_level_{level_id}.json")
        if not tree or not tree.get("games"):
            continue

        us = next((set(our_names.get(r["name"], {r["name"]})) for r in block["rows"] if r.get("is_us")), set())

        def is_us(name):
            return bool(name) and name in us

        seeds = []
        for i, r in enumerate(block["rows"], start=1):
            seeds.append({"seed": i, "name": r["name"], "is_us": bool(r.get("is_us")),
                          "gp": r.get("gp"), "pts": r.get("pts"), "diff": r.get("diff"),
                          "record": "-".join(str(r.get(k) or 0) for k in ("w", "l", "t")),
                          "otl": r.get("otl") or 0})
        seed_name = {sd["seed"]: sd["name"] for sd in seeds}

        label_of = {g["game_id"]: g["label"] for g in tree["games"]}
        games = []
        for g in tree["games"]:
            # What fills this cell's blank slots, in the order the site lists them. Round 1 is its
            # two seeds. A later round is its bye seeds -- already known from the table, and the
            # whole point of the panel for a top seed -- and then the winners of the games that
            # feed it, which nobody can name yet and which say so.
            if g["seeds"]:
                fillers = [{"name": seed_name.get(sd), "seed": sd} for sd in g["seeds"]]
            else:
                fillers = [{"name": seed_name.get(sd), "seed": sd} for sd in g["bye_seeds"]]
                fillers += [{"awaiting": f"Winner of {label_of.get(fid, fid)}"} for fid in g["feeders"]]
            teams = []
            for idx, t in enumerate(g["teams"]):
                fill = fillers[idx] if idx < len(fillers) else {}
                name, projected, seed, awaiting = t["name"], False, None, None
                if name:
                    seed = next((sd["seed"] for sd in seeds if sd["name"] == name), None)
                else:
                    name = fill.get("name")
                    seed = fill.get("seed")
                    projected = name is not None
                    awaiting = None if name else fill.get("awaiting")
                teams.append({**t, "name": name, "seed": seed, "projected": projected,
                              "awaiting": awaiting, "is_us": is_us(name)})
            games.append({**g, "teams": teams,
                          "involves_us": any(t["is_us"] for t in teams)})

        played = [g for g in games if g["played"]]
        final = next((g for g in games if g.get("is_final")), None)
        champion = next((t["name"] for t in final["teams"] if t.get("winner")), None) if final and final["played"] else None
        out[season.season_id] = {
            "season_label": season_label(season.season_id),
            "level_label": block["level_label"],
            "title": tree["title"],
            "rounds": tree["rounds"],
            "seed_order": tree["seed_order"],
            "byes": tree["byes"],
            "seeds": seeds,
            "games": games,
            "games_total": len(games),
            "games_played": len(played),
            "complete": len(played) == len(games),
            "champion": champion,
            "we_won": bool(champion) and is_us(champion),
            "projected_seeding": any(t["projected"] for g in games for t in g["teams"]),
        }
    return out


def build_team_summary(seasons: list[SeasonData], franchises: dict) -> dict:
    by_season = {}
    all_games_chrono = []

    for season in seasons:
        for team_id, page in season.our_team_pages.items():
            standing = next((r for r in season.standings if r["team_id"] == team_id), None)
            by_season[season.season_id] = {
                "team_id": team_id,
                "name": season.our_team_name.get(team_id),
                "season_label": season_label(season.season_id),
                "level_label": standing["level_label"] if standing else None,
                "gp": standing["gp"] if standing else None,
                "w": standing["w"] if standing else None,
                "l": standing["l"] if standing else None,
                "t": standing["t"] if standing else None,
                "otw": standing["otw"] if standing else None,
                "otl": standing["otl"] if standing else None,
                "gf": standing["gf"] if standing else None,
                "ga": standing["ga"] if standing else None,
                "pts": standing["pts"] if standing else None,
                "pims": standing["pims"] if standing else None,
            }
            for g in page["games"]:
                if g["is_final"]:
                    all_games_chrono.append({**g, "season_id": season.season_id, "our_team_id": team_id})

    all_games_chrono.sort(key=lambda g: (g["iso_date"], g["game_id"]))

    season_by_id = {s.season_id: s for s in seasons}
    results = []
    diff_series = []
    form_series = []  # 2/1/0 per game (win/tie/loss), for a simple "points pace" trend
    for g in all_games_chrono:
        season = season_by_id[g["season_id"]]
        our_name = season.our_team_name.get(g["our_team_id"])
        if g["home_name"] == our_name:
            us, them = g["home_goals"], g["away_goals"]
        else:
            us, them = g["away_goals"], g["home_goals"]
        if us > them:
            results.append("W")
            form_series.append(2)
        elif us < them:
            results.append("L")
            form_series.append(0)
        else:
            results.append("T")
            form_series.append(1)
        diff_series.append(us - them)

    current_streak = {"result": None, "length": 0}
    if results:
        last = results[-1]
        n = 0
        for r in reversed(results):
            if r != last:
                break
            n += 1
        current_streak = {"result": last, "length": n}

    recent_form = {"goal_diff": trend_block(diff_series), "points_pace": trend_block(form_series)}

    overall = {
        "gp": sum(v["gp"] or 0 for v in by_season.values()),
        "w": sum(v["w"] or 0 for v in by_season.values()),
        "l": sum(v["l"] or 0 for v in by_season.values()),
        "t": sum(v["t"] or 0 for v in by_season.values()),
        "otw": sum(v["otw"] or 0 for v in by_season.values()),
        "otl": sum(v["otl"] or 0 for v in by_season.values()),
        "gf": sum(v["gf"] or 0 for v in by_season.values()),
        "ga": sum(v["ga"] or 0 for v in by_season.values()),
        "pts": sum(v["pts"] or 0 for v in by_season.values()),
        "pims": sum(v["pims"] or 0 for v in by_season.values()),
    }

    return {"overall": overall, "current_streak": current_streak, "recent_form": recent_form, "by_season": by_season}


def build_head_to_head(seasons: list[SeasonData]) -> dict:
    opponents = defaultdict(lambda: {"w": 0, "l": 0, "t": 0, "gf": 0, "ga": 0, "meetings": []})

    for season in seasons:
        for team_id, page in season.our_team_pages.items():
            our_name = season.our_team_name.get(team_id)
            for g in page["games"]:
                if not g["is_final"]:
                    continue
                is_home = g["home_name"] == our_name
                opp_name = g["away_name"] if is_home else g["home_name"]
                us, them = (g["home_goals"], g["away_goals"]) if is_home else (g["away_goals"], g["home_goals"])
                row = opponents[opp_name]
                if us > them:
                    row["w"] += 1
                elif us < them:
                    row["l"] += 1
                else:
                    row["t"] += 1
                row["gf"] += us
                row["ga"] += them
                row["meetings"].append({
                    "game_id": g["game_id"], "season_id": season.season_id,
                    "season_label": season_label(season.season_id), "date": g["date"], "iso_date": g["iso_date"],
                    "us": us, "them": them, "game_type": g["game_type"],
                })

    for row in opponents.values():
        row["meetings"].sort(key=lambda m: (m["iso_date"], m["game_id"]))

    return dict(opponents)


def build_schedule_heatmap(seasons: list[SeasonData]) -> dict:
    by_day = defaultdict(int)
    by_hour = defaultdict(int)
    by_rink = defaultdict(int)

    for season in seasons:
        for team_id, page in season.our_team_pages.items():
            for g in page["games"]:
                day_abbr = g["date"].split(" ")[0] if g["date"] else None
                by_day[_DAY_ABBR.get(day_abbr, day_abbr)] += 1
                time = g["time"]
                if time:
                    hour_str, meridiem = time.split(" ")[0], time.split(" ")[-1]
                    hour = int(hour_str.split(":")[0]) % 12
                    if meridiem == "PM":
                        hour += 12
                    by_hour[f"{hour:02d}:00"] += 1
                by_rink[g["rink"]] += 1

    return {"by_day_of_week": dict(by_day), "by_hour": dict(sorted(by_hour.items())), "by_rink": dict(by_rink)}


def build_league_outliers(seasons: list[SeasonData], division_leaderboards: dict) -> dict:
    """Division-wide leader boards, built from the same corrected, trend-aware rows as everything
    else (richer than the site's own coarse `display-league-stats` table, which we still scrape as a
    raw cross-check but no longer use directly here)."""
    out = {}
    for season in seasons:
        rows = division_leaderboards.get(season.season_id, [])
        if not rows:
            continue
        our_ids = set(season.our_team_pages)
        our_row = next((r for r in season.standings if r["team_id"] in our_ids), None)

        def top(key, n=5):
            return sorted([r for r in rows if r.get(key) is not None], key=lambda r: r[key], reverse=True)[:n]

        out[season.season_id] = {
            "level_id": our_row["level_id"] if our_row else None,
            "level_label": our_row["level_label"] if our_row else None,
            "season_label": season_label(season.season_id),
            "leaders": {
                "goals": top("goals"),
                "assists": top("assists"),
                "points": top("points"),
                "pims": top("pims"),
            },
        }
    return out


_MIN_GAMES_FOR_INSIGHT = 5


def build_league_insights(seasons: list[SeasonData], division_logs: dict[int, dict],
                           division_leaderboards: dict, team_pace: dict) -> dict:
    """Generated 'quick insight' callouts per season: hottest/coldest player, scoring-leader margin,
    best goal differential, longest active win streak, and PIM leader across the whole division."""
    out = {}
    for season in seasons:
        rows = division_leaderboards.get(season.season_id, [])
        teams = team_pace.get(season.season_id, [])
        insights = []
        eligible = [r for r in rows if r["games_played"] >= _MIN_GAMES_FOR_INSIGHT]

        hot = [r for r in eligible if r["momentum"]["direction"] == "hot"]
        if hot:
            top_hot = max(hot, key=lambda r: r["momentum"]["value"])
            insights.append({
                "kind": "hot_streak",
                "headline": f"{top_hot['name']} ({top_hot['team']}) is heating up",
                "detail": f"Momentum {top_hot['momentum']['label']} over their last "
                          f"{len(top_hot['sparkline'])} games.",
            })

        cold = [r for r in eligible if r["momentum"]["direction"] == "cold" and r["points"] > 0]
        if cold:
            top_cold = min(cold, key=lambda r: r["momentum"]["value"])
            insights.append({
                "kind": "cold_streak",
                "headline": f"{top_cold['name']} ({top_cold['team']}) has cooled off",
                "detail": f"Momentum {top_cold['momentum']['label']} over their last "
                          f"{len(top_cold['sparkline'])} games.",
            })

        by_points = sorted(rows, key=lambda r: r["points"], reverse=True)
        if len(by_points) >= 2:
            lead, second = by_points[0], by_points[1]
            insights.append({
                "kind": "scoring_leader",
                "headline": f"{lead['name']} ({lead['team']}) leads the division in scoring",
                "detail": f"{lead['points']} points, {lead['points'] - second['points']} ahead of "
                          f"{second['name']} ({second['team']}).",
            })

        if teams:
            best_diff = max(teams, key=lambda t: t["games"][-1]["cume_diff"] if t["games"] else -999)
            if best_diff["games"]:
                insights.append({
                    "kind": "goal_diff",
                    "headline": f"{best_diff['name']} has the division's best goal differential",
                    "detail": f"{best_diff['games'][-1]['cume_diff']:+d} across "
                              f"{len(best_diff['games'])} games this season.",
                })

            def active_streak(games: list[dict]) -> tuple[str, int]:
                if not games:
                    return None, 0
                last = games[-1]["result"]
                n = 0
                for g in reversed(games):
                    if g["result"] != last:
                        break
                    n += 1
                return last, n

            streak_teams = [(t, *active_streak(t["games"])) for t in teams if t["games"]]
            win_streaks = [(t, n) for t, result, n in streak_teams if result == "W" and n >= 2]
            if win_streaks:
                team, n = max(win_streaks, key=lambda pair: pair[1])
                insights.append({
                    "kind": "win_streak",
                    "headline": f"{team['name']} is on a {n}-game win streak",
                    "detail": "Longest active winning streak in the division right now.",
                })

        pim_leaders = sorted([r for r in rows if r["pims"] > 0], key=lambda r: r["pims"], reverse=True)
        if pim_leaders:
            top_pim = pim_leaders[0]
            insights.append({
                "kind": "pim_leader",
                "headline": f"{top_pim['name']} ({top_pim['team']}) leads the division in PIM",
                "detail": f"{top_pim['pims']} penalty minutes so far -- frequent flyer of the box.",
            })

        our_names = {season.team_name_by_id.get(tid) for tid in season.our_team_pages}
        our_rows = [r for r in by_points if r["team"] in our_names]
        if our_rows:
            our_top = our_rows[0]
            rank = by_points.index(our_top) + 1
            if rank > 1:
                insights.append({
                    "kind": "our_rank",
                    "headline": f"Our leading scorer ranks #{rank} in the division",
                    "detail": f"{our_top['name']} has {our_top['points']} points "
                              f"({by_points[0]['points'] - our_top['points']} behind the division lead).",
                })

        out[season.season_id] = {"season_label": season_label(season.season_id), "insights": insights}
    return out


# ---------------------------------------------------------------------------
# League Lowdown: the Overview's two reading cards -- the week just played in our division, and
# where the rest of the BH Adult ladder stands. Template sentences, like the game recaps: the words
# are regenerated from the scoresheets on every run, so they can never drift from the numbers.
# ---------------------------------------------------------------------------

LEAGUE_SNAPSHOTS_DIR = ROOT / "data" / "league_snapshots"
SNAPSHOT_PLAYER_CAP = 25      # top scorers kept per division; the whole top-100 would be ~15 MB/season
SNAPSHOT_MIN_AGE_DAYS = 5     # a comparison snapshot nearer than this isn't "last week"
SNAPSHOT_MAX_AGE_DAYS = 10    # ...and further than this isn't either, so the card says nothing
LOWDOWN_MIN_GP = 3            # games a player/team needs before appearing in a league-wide note


def _lowdown_snapshot(ctx: "LeagueContext", league_id: int, season_id: int, today: str) -> dict:
    """Tonight's counters for every division in one league, as a file to diff against next week.

    The league site publishes season totals with no game dates, so a change over the last week is
    only knowable by having written down what the totals were a week ago. Ids and counters only --
    names and teams are resolved from the live table at render time, so a player changing team
    doesn't strand a stale name in history.
    """
    teams = {}
    for row in ctx.standings.get((league_id, season_id), []):
        if row.get("level_id") is None:
            continue
        teams[str(row["team_id"])] = {
            "lvl": row["level_id"], "gp": row.get("gp") or 0, "pts": row.get("pts") or 0,
            "gf": row.get("gf") or 0, "ga": row.get("ga") or 0,
        }
    players = {}
    for (lid, sid, level_id), rows in ctx.populations.items():
        if (lid, sid) != (league_id, season_id):
            continue
        # The cap has to fall on a points value, not on a row count, and the sort has to be total.
        # Sorting by points alone is a stable sort over scrape row order, and 13 players tie on 2
        # points right at the 25th place in Adult C3 Lower -- so which of them landed inside the
        # cap flipped between two scrapes of the same day. Next week that reads as the player
        # having been absent, which silently suppresses a legitimate "gained the most" note. Break
        # ties on goals then player id for a total order, then keep everyone level with the last
        # player kept, so the boundary excludes nobody arbitrarily.
        ranked = sorted(rows, key=lambda p: (-(p.get("pts") or 0), -(p.get("goals") or 0),
                                             p.get("player_id") or 0))
        if len(ranked) > SNAPSHOT_PLAYER_CAP:
            cutoff = ranked[SNAPSHOT_PLAYER_CAP - 1].get("pts") or 0
            ranked = [p for p in ranked if (p.get("pts") or 0) >= cutoff]
        for p in ranked:
            if p.get("player_id") is None:
                continue
            players[str(p["player_id"])] = {
                "lvl": level_id, "gp": p.get("gp") or 0, "g": p.get("goals") or 0,
                "a": p.get("assists") or 0, "p": p.get("pts") or 0, "hat": p.get("hat") or 0,
            }
    return {"date": today, "league_id": league_id, "season_id": season_id,
            "player_cap": SNAPSHOT_PLAYER_CAP, "teams": teams, "players": players}


def _prior_snapshot(directory: Path, today: str) -> dict | None:
    """The stored snapshot closest to a week old, or None on the first week this ever runs.

    Deliberately a window rather than "the newest older one": comparing against yesterday would
    call a quiet week empty, and comparing against the start of the season would call it a blowout.
    """
    if not directory.exists():
        return None
    best = None
    for path in directory.glob("*.json"):
        try:
            age = (date.fromisoformat(today) - date.fromisoformat(path.stem)).days
        except ValueError:
            continue
        if SNAPSHOT_MIN_AGE_DAYS <= age <= SNAPSHOT_MAX_AGE_DAYS and (best is None or path.stem > best.stem):
            best = path
    return _load_json(best, None) if best else None


def _pretty_date(iso: str | None) -> str | None:
    """'2026-10-21' -> 'Oct 21'. Built by hand rather than with strftime's %-d, which is not
    portable (this builds on Windows locally and Linux in Actions)."""
    if not iso:
        return None
    try:
        d = date.fromisoformat(iso)
    except (TypeError, ValueError):
        return iso
    return f"{d.strftime('%b')} {d.day}"


def _lowdown_week(season: SeasonData, logs: dict, outlook_block: dict, standings_block: dict,
                  recaps: dict, today: str) -> dict | None:
    """One season's week card: the games in the window, who moved in the table, who scored, and the
    notes. Returns None for a season with nothing played."""
    teams = outlook_block.get("teams") or []
    our_names = {season.team_name_by_id.get(tid) for tid in season.our_team_pages}

    # One entry per completed division game, deduped: outlook lists every game on both teams'
    # schedules, the same shape divisionUpcoming has to dedupe on the client.
    played: dict[int, dict] = {}
    for team in teams:
        for g in team.get("games", []):
            if g.get("final") and g.get("regular") and g.get("in_division") and g.get("iso_date"):
                played.setdefault(g["game_id"], {"iso_date": g["iso_date"],
                                                 "decided_in": g.get("decided_in")})
    if not played:
        return None
    win = lowdown.window([g["iso_date"] for g in played.values()], today)
    if not win:
        return None

    games = []
    for game_id, meta in sorted(played.items(), key=lambda kv: (kv[1]["iso_date"], kv[0])):
        if not (win["from"] <= meta["iso_date"] <= win["to"]):
            continue
        recap = recaps.get(str(game_id)) or {}
        if not recap:
            continue  # no box score posted yet; data_health already flags it
        games.append({
            "game_id": game_id, "iso_date": meta["iso_date"], "date": recap.get("date"),
            "decided_in": meta["decided_in"], "headline": recap.get("headline"),
            "home": recap.get("home"), "away": recap.get("away"),
            "hf": recap.get("hf"), "af": recap.get("af"), "video": recap.get("video"),
            "is_ours": recap.get("home") in our_names or recap.get("away") in our_names,
        })

    # Movers: the official order now against the replay at the window's start. Both orders come
    # from lowdown.rank_key, so a climb here is a climb in the table on the same page.
    before = {r["name"]: r for r in lowdown.table_as_of(teams, win["from"])}
    now_rows = [r for r in (standings_block.get("rows") or [])]
    movers = []
    for i, row in enumerate(now_rows, 1):
        was = before.get(row["name"])
        if not was or not row.get("gp"):
            continue
        gained = (row.get("pts") or 0) - was["pts"]
        if not gained and was["rank"] == i:
            continue
        movers.append({"name": row["name"], "is_us": bool(row.get("is_us")),
                       "from_rank": was["rank"], "to_rank": i, "pts_gained": gained,
                       "played": (row.get("gp") or 0) - was["gp"]})
    movers.sort(key=lambda m: (m["from_rank"] - m["to_rank"], m["pts_gained"]), reverse=True)

    # Week scoring, from the division-wide per-game logs.
    week_lines: dict[int, dict] = {}
    hats = []
    for pid, entries in logs["player_logs"].items():
        in_week = [e for e in entries if win["from"] <= e["iso_date"] <= win["to"]]
        if not in_week:
            continue
        goals = sum(e["goals"] for e in in_week)
        assists = sum(e["primary_assists"] + e["secondary_assists"] for e in in_week)
        week_lines[pid] = {
            "player_id": pid, "name": logs["names"].get(pid), "team": logs["teams_by_pid"].get(pid),
            "gp": len(in_week), "g": goals, "a": assists, "p": goals + assists,
            "is_us": logs["teams_by_pid"].get(pid) in our_names,
        }
        for e in in_week:
            if e["goals"] >= 3:
                hats.append({"name": logs["names"].get(pid), "team": logs["teams_by_pid"].get(pid),
                             "goals": e["goals"], "game_id": e["game_id"]})
    leaders = sorted(week_lines.values(), key=lambda r: (-r["p"], -r["g"], r["name"] or ""))[:5]

    notes = []
    ours = [g for g in games if g["is_ours"]]
    if ours:
        # W-L-OTL, not W-L: a shootout loss is a point in this league and the standings table says
        # so, so the week card must not quietly file it as a plain loss.
        won = sum(1 for g in ours if _lowdown_our_margin(g, our_names) > 0)
        otl = sum(1 for g in ours if _lowdown_our_margin(g, our_names) < 0
                  and g.get("decided_in") in ("OT", "SO"))
        lost = len(ours) - won - otl
        scored = sum(_lowdown_our_goals(g, our_names)[0] for g in ours)
        against = sum(_lowdown_our_goals(g, our_names)[1] for g in ours)
        notes.append({
            "kind": "our_week",
            "headline": f"We went {won}-{lost}-{otl} over "
                        f"{'the final week' if win['is_final_week'] else 'this week'}",
            "detail": f"{scored} for, {against} against across {len(ours)} "
                      f"{'game' if len(ours) == 1 else 'games'}.",
        })
    if games:
        widest = max(games, key=lambda g: abs((g["hf"] or 0) - (g["af"] or 0)))
        if abs((widest["hf"] or 0) - (widest["af"] or 0)) >= 3:
            notes.append({"kind": "biggest_win", "headline": widest["headline"],
                          "detail": f"The week's widest margin, {widest['date']}."})
        loudest = max(games, key=lambda g: (g["hf"] or 0) + (g["af"] or 0))
        total = (loudest["hf"] or 0) + (loudest["af"] or 0)
        if loudest["game_id"] != widest["game_id"] and total >= 10:
            notes.append({"kind": "high_scoring",
                          "headline": f"{total} goals in one game",
                          "detail": f"{loudest['headline']} ({loudest['date']})."})
        for g in games:
            if (g["hf"] == 0 or g["af"] == 0) and (g["hf"] or 0) + (g["af"] or 0) > 0:
                notes.append({"kind": "shutout", "headline": g["headline"],
                              "detail": f"A shutout on {g['date']}."})
    for hat in hats:
        notes.append({"kind": "hat_trick", "headline": f"{hat['name']} scored {hat['goals']}",
                      "detail": f"A hat trick for {hat['team']} this week."})
    if leaders and leaders[0]["p"] > 1:
        top = leaders[0]
        notes.append({"kind": "week_leader",
                      "headline": f"{top['name']} led the week with {top['p']} points",
                      "detail": f"{top['g']}G {top['a']}A in {top['gp']} "
                                f"{'game' if top['gp'] == 1 else 'games'} for {top['team']}.",
                      "player_id": top["player_id"]})
    climbers = [m for m in movers if m["to_rank"] < m["from_rank"]]
    if climbers:
        m = climbers[0]
        notes.append({"kind": "mover",
                      "headline": f"{m['name']} climbed to {sp.ordinal(m['to_rank'])}",
                      "detail": f"Up from {sp.ordinal(m['from_rank'])} on {m['pts_gained']} "
                                f"{'point' if m['pts_gained'] == 1 else 'points'} this week."})
    fallers = [m for m in movers if m["to_rank"] > m["from_rank"]]
    if fallers:
        m = fallers[-1]
        # A team can drop without playing -- someone below them just banked points. Saying "after 0
        # games" reads like a bug, so that case gets its own sentence.
        detail = (f"Down from {sp.ordinal(m['from_rank'])} after {m['played']} "
                  f"{'game' if m['played'] == 1 else 'games'}." if m["played"]
                  else f"Down from {sp.ordinal(m['from_rank'])} without playing, passed from below.")
        notes.append({"kind": "faller",
                      "headline": f"{m['name']} slipped to {sp.ordinal(m['to_rank'])}",
                      "detail": detail})

    return {
        "season_label": season_label(season.season_id),
        "level_label": standings_block.get("level_label"),
        "from": win["from"], "to": win["to"],
        "label": (f"{_pretty_date(win['from'])} – {_pretty_date(win['to'])}"),
        "is_final_week": win["is_final_week"], "widened": win["widened"],
        "games": games, "movers": movers[:6], "leaders": leaders, "notes": notes,
    }


def _lowdown_our_goals(game: dict, our_names: set) -> tuple[int, int]:
    if game.get("home") in our_names:
        return game.get("hf") or 0, game.get("af") or 0
    return game.get("af") or 0, game.get("hf") or 0


def _lowdown_our_margin(game: dict, our_names: set) -> int:
    us, them = _lowdown_our_goals(game, our_names)
    return us - them


def _lowdown_league(ctx: "LeagueContext", league_id: int, season_id: int, our_level_id: int | None,
                    league_label: str, snapshot: dict, prior: dict | None, today: str) -> dict:
    """The rest of the ladder: one row per division in our own league, plus notes.

    Season-to-date by necessity (the site gives no game dates outside our own division), with
    week-over-week added on once a snapshot a week old exists to diff against.
    """
    rows = ctx.standings.get((league_id, season_id), [])
    by_level: dict[int, list[dict]] = defaultdict(list)
    labels: dict[int, str] = {}
    for r in rows:
        if r.get("level_id") is None:
            continue
        by_level[r["level_id"]].append(r)
        labels[r["level_id"]] = r.get("level_label") or f"Level {r['level_id']}"

    divisions = []
    for level_id, teams in by_level.items():
        stats = lowdown.tightness(teams)
        leader = sorted(teams, key=lambda t: lowdown.rank_key(
            {**t, "diff": (t.get("gf") or 0) - (t.get("ga") or 0)}))[0] if teams else None
        divisions.append({
            "level_id": level_id, "level_label": labels[level_id], "is_ours": level_id == our_level_id,
            "team_count": len(teams), "ranked": stats,
            "leader": {"name": leader["name"], "pts": leader.get("pts") or 0,
                       "gp": leader.get("gp") or 0,
                       "diff": (leader.get("gf") or 0) - (leader.get("ga") or 0)} if leader else None,
        })
    # Tightest race first among the divisions we can rank; the unrankable ones trail, by tier.
    rankable = sorted([d for d in divisions if d["ranked"]],
                      key=lambda d: d["ranked"]["ppg_spread"])
    for i, d in enumerate(rankable, 1):
        d["tightness_rank"] = i
    divisions.sort(key=lambda d: (d["ranked"] is None, sp.tier_sort_key(d["level_label"])))

    # Two lists on purpose. `players` is who may be crowned a leader, so it carries a games floor
    # that stops a one-night fill-in topping the league on 4 points. `all_players` is for counting,
    # where a floor would understate the census -- it reported 76 of the league's 94 hat tricks.
    all_players = []
    for (lid, sid, level_id), pop in ctx.populations.items():
        if (lid, sid) != (league_id, season_id):
            continue
        for p in pop:
            all_players.append({**p, "level_id": level_id, "level_label": labels.get(level_id)})
    players = [p for p in all_players if (p.get("gp") or 0) >= LOWDOWN_MIN_GP]

    notes = []
    if players:
        top = max(players, key=lambda p: (p.get("pts") or 0, p.get("goals") or 0))
        notes.append({
            "kind": "scoring_leader",
            "headline": f"{top['name']} leads all of {league_label} with {top['pts']} points",
            "detail": f"{top['goals']}G {top['assists']}A in {top['gp']} games for {top['team']} "
                      f"({top['level_label']}).",
            "player_id": top.get("player_id"),
        })
        hat_leaders = sorted([p for p in players if (p.get("hat") or 0) > 0],
                            key=lambda p: (-(p.get("hat") or 0), -(p.get("goals") or 0)))
        if hat_leaders:
            h = hat_leaders[0]
            notes.append({
                "kind": "hat_leader",
                "headline": f"{h['name']} has {h['hat']} hat tricks, the most in the league",
                "detail": f"{h['goals']} goals in {h['gp']} games for {h['team']} ({h['level_label']}).",
                "player_id": h.get("player_id"),
            })
        total_hats = sum(p.get("hat") or 0 for p in all_players)
        ours_hats = sum(p.get("hat") or 0 for p in all_players if p["level_id"] == our_level_id)
        if total_hats:
            our_label = labels.get(our_level_id, "our division")
            notes.append({
                "kind": "hat_rarity",
                "headline": f"{total_hats} hat tricks league-wide, {ours_hats} of them in {our_label}",
                "detail": "Goals are harder to come by in bunches down here than anywhere above us."
                          if ours_hats * 5 < total_hats else "Roughly in line with the rest of the ladder.",
            })
    if len(rankable) >= 2:
        tight, loose = rankable[0], rankable[-1]
        notes.append({
            "kind": "tightest",
            "headline": f"{tight['level_label']} is the tightest race in the league",
            "detail": f"{tight['ranked']['ppg_spread']} points-per-game spread across "
                      f"{tight['ranked']['teams']} teams. {loose['level_label']} is the most "
                      f"lopsided at {loose['ranked']['ppg_spread']}.",
        })
        by_goals = sorted(rankable, key=lambda d: -d["ranked"]["goals_per_game"])
        notes.append({
            "kind": "goals_per_game",
            "headline": f"{by_goals[0]['level_label']} is the highest-scoring division",
            "detail": f"{by_goals[0]['ranked']['goals_per_game']} goals per team per game, against "
                      f"{by_goals[-1]['ranked']['goals_per_game']} in {by_goals[-1]['level_label']}.",
        })
        ours = next((d for d in rankable if d["is_ours"]), None)
        if ours:
            notes.append({
                "kind": "our_rank",
                "headline": f"{ours['level_label']} is the "
                            f"{sp.ordinal(ours['tightness_rank'])} tightest of {len(rankable)} ranked divisions",
                "detail": f"{ours['ranked']['ppg_spread']} points-per-game spread, "
                          f"{ours['ranked']['goals_per_game']} goals per team per game, average "
                          f"margin {ours['ranked']['mean_abs_diff']} a game.",
            })
    best = [t for t in rows if (t.get("gp") or 0) >= LOWDOWN_MIN_GP]
    if best:
        b = max(best, key=lambda t: ((t.get("pts") or 0) / t["gp"],
                                     (t.get("gf") or 0) - (t.get("ga") or 0)))
        notes.append({
            "kind": "best_record",
            "headline": f"{b['name']} has the league's best points rate",
            "detail": f"{b['pts']} points in {b['gp']} games ({labels.get(b.get('level_id'), '')}), "
                      f"goal differential {(b.get('gf') or 0) - (b.get('ga') or 0):+d}.",
        })

    # Week over week, only where the comparison is exact -- see lowdown.diff_snapshot on why a
    # player absent from last week's file cannot be credited with the difference.
    deltas = lowdown.diff_snapshot(snapshot, prior)
    if deltas["players"]:
        names = {str(p.get("player_id")): p for p in players}
        gained = sorted(
            ((pid, d) for pid, d in deltas["players"].items()
             if not d["was_absent"] and d.get("p", 0) > 0 and pid in names),
            key=lambda kv: -kv[1]["p"])
        if gained:
            pid, d = gained[0]
            p = names[pid]
            notes.append({
                "kind": "week_gainer",
                "headline": f"{p['name']} gained {d['p']} points since {_pretty_date(deltas['from'])}",
                "detail": f"{d.get('g', 0)}G {d.get('a', 0)}A in {d.get('gp', 0)} games for "
                          f"{p['team']} ({p['level_label']}).",
                "player_id": p.get("player_id"),
            })
    if deltas["teams"]:
        team_names = {str(t["team_id"]): t for t in rows}
        climbed = sorted(((tid, d) for tid, d in deltas["teams"].items()
                          if not d["was_absent"] and d.get("pts", 0) > 0 and tid in team_names),
                         key=lambda kv: -kv[1]["pts"])
        if climbed:
            tid, d = climbed[0]
            t = team_names[tid]
            notes.append({
                "kind": "week_climber",
                "headline": f"{t['name']} took {d['pts']} points out of the week",
                "detail": f"{d.get('gp', 0)} games since {_pretty_date(deltas['from'])} "
                          f"({labels.get(t.get('level_id'), '')}).",
            })

    return {
        "league_label": league_label, "season_label": season_label(season_id),
        "as_of": today, "compared_to": deltas["from"],
        "our_level_id": our_level_id, "divisions": divisions, "notes": notes,
    }


def build_league_lowdown(seasons: list[SeasonData], division_logs: dict, outlook: dict,
                          standings: dict, division_recaps: dict, ctx: "LeagueContext",
                          franchises: dict, today: str) -> tuple[dict, dict | None]:
    """Returns (the payload the Overview fetches, tonight's snapshot to store).

    The week block is keyed by season so the Overview's season picker can drive it; the league
    block is always the current season, because snapshots only ever run forward.
    """
    our_league = next((int(f["league"]) for f in franchises.values() if f.get("league")), 4)
    week = {}
    for season in seasons:
        block = _lowdown_week(season, division_logs[season.season_id],
                              outlook.get(season.season_id) or {},
                              standings.get(season.season_id) or {},
                              division_recaps.get(season.season_id) or {}, today)
        if block:
            week[season.season_id] = block

    current = max((s for s in seasons), key=lambda s: s.season_id, default=None)
    league = None
    snapshot = None
    if current is not None:
        our_ids = set(current.our_team_pages)
        our_row = next((r for r in ctx.standings.get((our_league, current.season_id), [])
                        if r["team_id"] in our_ids), None)
        snapshot = _lowdown_snapshot(ctx, our_league, current.season_id, today)
        label = ctx.league_labels.get(our_league, f"League {our_league}")
        prior = _prior_snapshot(LEAGUE_SNAPSHOTS_DIR / str(our_league) / str(current.season_id), today)
        league = _lowdown_league(ctx, our_league, current.season_id,
                                 our_row["level_id"] if our_row else None, label, snapshot, prior, today)

    return ({"generated_at": datetime.now(timezone.utc).isoformat(timespec="minutes"),
             "week": week, "league": league}, snapshot)


def build_scouting_report(seasons: list[SeasonData], division_leaderboards: dict,
                           team_pace: dict, head_to_head: dict) -> dict:
    """Opponent scouting report for our next unplayed game, generated entirely from already-scraped
    data with plain Python string templating -- no LLM call, so this costs nothing extra to refresh
    on every GitHub Actions run.
    """
    game_videos = load_game_videos()

    # Restrict to the latest season only, and require has_boxscore == False. A handful of already-played
    # games are missing a final score on the league site itself (a scoresheet exists, is_final is just
    # False/unset) -- has_boxscore reliably distinguishes those stray past games from real future ones,
    # which never have a scoresheet link yet.
    latest_season = max(seasons, key=lambda s: s.season_id)
    upcoming = []
    for team_id, page in latest_season.our_team_pages.items():
        our_name = latest_season.our_team_name.get(team_id)
        for g in page["games"]:
            if not g["is_final"] and not g["has_boxscore"]:
                upcoming.append({**g, "season": latest_season, "our_name": our_name})
    if not upcoming:
        return {"has_upcoming_game": False}

    game = min(upcoming, key=lambda g: (g["iso_date"], g["game_id"]))
    season = game["season"]
    is_home = game["home_name"] == game["our_name"]
    opp_name = game["away_name"] if is_home else game["home_name"]

    # Early in a new season there's often no current-season data for the opponent yet (or for us).
    # Fall back to the most recent earlier season where they have division-wide stats, so a week-1
    # scouting report isn't just a page of nulls -- and say which season it's actually reflecting.
    stats_season, opp_roster = None, []
    for candidate in sorted(seasons, key=lambda s: s.season_id, reverse=True):
        if candidate.season_id > season.season_id:
            continue
        rows = [r for r in division_leaderboards.get(candidate.season_id, []) if r["team"] == opp_name]
        if rows:
            stats_season, opp_roster = candidate, rows
            break

    opp_row = next((r for r in (stats_season.standings if stats_season else []) if r["name"] == opp_name), None)
    opp_team_id = opp_row["team_id"] if opp_row else None

    top_threats = sorted(opp_roster, key=lambda r: r["points"], reverse=True)[:5]
    pim_sorted = sorted([r for r in opp_roster if r["pims"] > 0], key=lambda r: r["pims"], reverse=True)
    pim_leader = pim_sorted[0] if pim_sorted else None

    opp_team_log = []
    if stats_season:
        opp_team_log = next((t["games"] for t in team_pace.get(stats_season.season_id, []) if t["name"] == opp_name), [])
    recent_form = [g["result"] for g in opp_team_log[-5:]]

    opp_goalies = []
    opp_page = stats_season.division_team_pages.get(opp_team_id) if stats_season and opp_team_id else None
    if opp_page:
        opp_goalies = [
            {"name": g["name"], "gp": g["gp"], "gaa": g.get("gaa"), "save_pct": g.get("save_pct"),
             "w": g.get("w"), "l": g.get("l")}
            for g in opp_page["goalie_stats"] if g.get("gp")
        ]
        opp_goalies.sort(key=lambda g: g["gp"] or 0, reverse=True)

    h2h = head_to_head.get(opp_name)
    past_films = []
    if h2h:
        for m in h2h["meetings"]:
            video = game_videos.get(m["game_id"])
            if video:
                past_films.append({**video, "date": m["date"], "season_label": m["season_label"],
                                    "us": m["us"], "them": m["them"]})

    stats_note = None
    if stats_season and stats_season.season_id != season.season_id:
        stats_note = f"No games played yet this season -- stats below are from {season_label(stats_season.season_id)}."

    keys_to_game = []
    if h2h:
        record = f"{h2h['w']}-{h2h['l']}" + (f"-{h2h['t']}" if h2h["t"] else "")
        keys_to_game.append(f"All-time we're {record} against {opp_name} "
                             f"({h2h['gf']}-{h2h['ga']} goals).")
    if len(recent_form) >= 2 and recent_form[-1] == recent_form[-2] and recent_form[-1] in ("W", "L"):
        streak_len = 0
        for r in reversed(recent_form):
            if r != recent_form[-1]:
                break
            streak_len += 1
        word = "won" if recent_form[-1] == "W" else "lost"
        keys_to_game.append(f"{opp_name} have {word} their last {streak_len} straight.")
    if top_threats and top_threats[0]["momentum"]["direction"] == "hot":
        t = top_threats[0]
        keys_to_game.append(f"Watch {t['name']} -- momentum {t['momentum']['label']}, "
                             f"their most dangerous player right now.")
    if pim_leader and pim_leader["pims"] >= 20:
        keys_to_game.append(f"{pim_leader['name']} leads them with {pim_leader['pims']} PIM -- "
                             f"expect some physical play.")
    if opp_goalies and opp_goalies[0].get("save_pct"):
        try:
            sv = float(opp_goalies[0]["save_pct"])
            if sv >= 0.910:
                keys_to_game.append(f"Their goalie {opp_goalies[0]['name']} is stopping "
                                     f"{sv*100:.1f}% of shots -- traffic and second chances matter more than usual.")
        except (TypeError, ValueError):
            pass
    if not keys_to_game:
        keys_to_game.append("Not enough recent data on this opponent yet -- check back closer to game day.")

    return {
        "has_upcoming_game": True,
        "generated_for_season": season.season_id,
        "season_label": season_label(season.season_id),
        "game": {
            "game_id": game["game_id"], "date": game["date"], "time": game["time"],
            "rink": game["rink"], "game_type": game["game_type"], "is_home": is_home,
        },
        "opponent": {"name": opp_name, "team_id": opp_team_id, "level_label": opp_row["level_label"] if opp_row else None},
        "stats_note": stats_note,
        "opponent_record": opp_row,
        "recent_form": recent_form,
        "head_to_head": h2h,
        "top_threats": top_threats,
        "pim_leader": pim_leader,
        "goalies": opp_goalies,
        "keys_to_game": keys_to_game,
        "past_films": past_films,
    }


# ---------------------------------------------------------------------------
# Player Spotlight (cross-league career + caliber grade) -- see lib/spotlight.py for the method
# ---------------------------------------------------------------------------

class LeagueContext:
    """Every configured lookup league's standings + division player tables, as scraped, indexed for
    the two questions the spotlight asks: 'what division was this team in that season?' and 'how did
    this P/GP rank among everyone in that division?'"""

    def __init__(self, franchises: dict):
        self.league_labels: dict[int, str] = {}
        for f in franchises.values():
            for lid, label in f.get("player_lookup_leagues", {}).items():
                self.league_labels[int(lid)] = label
        self.label_to_season = {label: int(sid) for sid, label in _load_json(SEASON_LABELS_PATH, {}).items()}
        # (league, season) -> [standings rows]; (league, season, level) -> [player rows]
        self.standings: dict[tuple[int, int], list[dict]] = {}
        self.populations: dict[tuple[int, int, int], list[dict]] = {}
        if not LEAGUES_RAW_DIR.exists():
            return
        for league_dir in LEAGUES_RAW_DIR.iterdir():
            if not league_dir.name.isdigit():
                continue
            league_id = int(league_dir.name)
            for season_dir in league_dir.iterdir():
                if not season_dir.name.isdigit():
                    continue
                season_id = int(season_dir.name)
                st = _load_json(season_dir / "standings.json", {})
                self.standings[(league_id, season_id)] = st.get("rows", [])
                self.league_labels.setdefault(league_id, st.get("league_label") or f"League {league_id}")
                for lp in season_dir.glob("level_*_players.json"):
                    level_id = int(lp.stem.split("_")[1])
                    self.populations[(league_id, season_id, level_id)] = _load_json(lp, [])

    def locate(self, team: str, season_label: str, opponents: set[str]) -> dict | None:
        """Pin a (team, season label) stint to {league_id, league_label, season_id, level_id,
        level_label}. When the same team name exists in more than one league that season, the one
        whose division actually contains the stint's opponents wins."""
        season_id = self.label_to_season.get(season_label)
        if season_id is None:
            return None
        candidates = []
        for (league_id, sid), rows in self.standings.items():
            if sid != season_id:
                continue
            for r in rows:
                if r["name"] == team and r["level_id"] is not None:
                    peers = {x["name"] for x in rows if x["level_id"] == r["level_id"]}
                    candidates.append((len(opponents & peers), league_id, r))
        if not candidates:
            return None
        _, league_id, row = max(candidates, key=lambda c: c[0])
        return {"league_id": league_id, "league_label": self.league_labels.get(league_id),
                "season_id": season_id, "level_id": row["level_id"], "level_label": row["level_label"]}

    def population(self, loc: dict) -> list[dict]:
        return self.populations.get((loc["league_id"], loc["season_id"], loc["level_id"]), [])


def build_plus_minus(seasons: list[SeasonData]) -> dict:
    """True +/- from hand-tagged on-ice lists (data/on_ice/<game_id>.json), NHL rules: even-strength
    and shorthanded goals count, power-play goals count for nobody. Returns
    {"players": {pid: {plus, minus, plus_minus, goals_tagged}},          # all seasons pooled
     "by_season": {season_id: {pid: {...}}},                              # one season at a time
     "games": {game_id: {tagged, total}}}
    -- coverage matters as much as the number, so both are reported."""
    players: dict[int, dict] = {}
    by_season: dict[int, dict[int, dict]] = defaultdict(dict)
    games: dict[str, dict] = {}
    if not ON_ICE_DIR.exists():
        return {"players": players, "by_season": by_season, "games": games}
    for path in ON_ICE_DIR.glob("*.json"):
        game_id = int(path.stem)
        tags = _load_json(path, {}).get("goals", [])
        season = next((s for s in seasons if any(g["game_id"] == game_id for p in s.division_team_pages.values() for g in p["games"])), None)
        if season is None:
            continue
        box = season.load_corrected_boxscore(game_id)
        if box is None:
            continue
        names = {"home": box["home_name"], "away": box["away_name"]}
        side_ctx = {}
        for side, name in names.items():
            tid = next((t for t, n in season.team_name_by_id.items() if n == name), None)
            name_map = season.name_to_player_id.get(tid, {}) if tid else {}
            side_ctx[side] = (box["rosters"].get(name, []), name_map)
        by_key = {(t["team"], t["period"], t["time"]): t for t in tags}
        tagged = 0
        for goal in box["goals"]:
            tag = by_key.get((goal["team"], goal["period"], goal["time"]))
            if not tag:
                continue
            tagged += 1
            if "PP" in (goal.get("situation") or "").upper():
                continue  # power-play goals don't move +/-
            for side, tokens in tag.get("on_ice", {}).items():
                sign = 1 if side == goal["team"] else -1
                roster, name_map = side_ctx.get(side, ([], {}))
                for token in tokens:
                    pid = resolve_on_ice(season, token, roster, name_map)
                    if pid is None:
                        continue
                    for r in (players.setdefault(pid, {"plus": 0, "minus": 0, "plus_minus": 0, "goals_tagged": 0}),
                              by_season[season.season_id].setdefault(pid, {"plus": 0, "minus": 0, "plus_minus": 0, "goals_tagged": 0})):
                        r["plus" if sign > 0 else "minus"] += 1
                        r["plus_minus"] += sign
                        r["goals_tagged"] += 1
        games[str(game_id)] = {"tagged": tagged, "total": len(box["goals"])}
    return {"players": players, "by_season": dict(by_season), "games": games}


def build_wowy(seasons: list[SeasonData], division_logs: dict[int, dict]) -> dict[int, dict]:
    """player_id -> {with_diff, without_diff, with_gp, without_gp, swing} across every division
    season we have: the team's goal differential per game in games the player dressed vs. games the
    same team played without them. Game-grain only (no shift data), pooled across seasons so a
    regular gets a real 'without' sample eventually."""
    acc: dict[int, dict] = defaultdict(lambda: {"with": [], "without": []})
    for season in seasons:
        dl = division_logs[season.season_id]
        team_by_pid = dl["teams_by_pid"]
        team_id_by_name = {v: k for k, v in season.team_name_by_id.items()}
        dressed: dict[int, set[int]] = {pid: {e["game_id"] for e in entries} for pid, entries in dl["player_logs"].items()}
        for pid, games in dressed.items():
            team_id = team_id_by_name.get(team_by_pid.get(pid))
            team_log = dl["team_logs"].get(team_id, [])
            for g in team_log:
                (acc[pid]["with"] if g["game_id"] in games else acc[pid]["without"]).append(g["gf"] - g["ga"])
    out = {}
    for pid, a in acc.items():
        w, wo = a["with"], a["without"]
        with_diff = round(sum(w) / len(w), 2) if len(w) >= sp.WOWY_MIN_GAMES else None
        without_diff = round(sum(wo) / len(wo), 2) if len(wo) >= sp.WOWY_MIN_GAMES else None
        out[pid] = {"with_diff": with_diff, "without_diff": without_diff, "with_gp": len(w), "without_gp": len(wo),
                    "swing": round(with_diff - without_diff, 2) if with_diff is not None and without_diff is not None else None}
    return out


def build_vs_us(seasons: list[SeasonData], division_logs: dict[int, dict]) -> dict[int, dict]:
    """player_id -> how an OPPONENT has done against us specifically: their G/A/PTS/PIM in games
    vs. our team, and our record in those games. Ours are skipped (that'd be 'vs themselves')."""
    out: dict[int, dict] = {}
    for season in seasons:
        dl = division_logs[season.season_id]
        our_names = {season.team_name_by_id.get(tid) for tid in season.our_team_pages}
        our_results: dict[int, str] = {}
        for tid in season.our_team_pages:
            for g in dl["team_logs"].get(tid, []):
                our_results[g["game_id"]] = g["result"]
        for pid, entries in dl["player_logs"].items():
            if dl["teams_by_pid"].get(pid) in our_names:
                continue
            for e in entries:
                if e["game_id"] not in our_results:
                    continue
                r = out.setdefault(pid, {"gp": 0, "goals": 0, "assists": 0, "points": 0, "pims": 0,
                                         "our_w": 0, "our_l": 0, "our_t": 0, "last_date": None, "games": []})
                r["gp"] += 1
                r["goals"] += e["goals"]; r["assists"] += e["primary_assists"] + e["secondary_assists"]
                r["points"] += e["points"]; r["pims"] += e["pims"]
                res = our_results[e["game_id"]]
                r["our_w" if res == "W" else "our_l" if res == "L" else "our_t"] += 1
                r["games"].append({"game_id": e["game_id"], "date": e["iso_date"], "season_label": season_label(season.season_id),
                                   "goals": e["goals"], "assists": e["primary_assists"] + e["secondary_assists"],
                                   "points": e["points"], "our_result": res})
    for r in out.values():
        r["games"].sort(key=lambda g: (g["date"], g["game_id"]))
        r["last_date"] = r["games"][-1]["date"] if r["games"] else None
        r["points_per_game"] = round(r["points"] / r["gp"], 2) if r["gp"] else 0.0
    return out


_PERIOD_KEYS = ("1", "2", "3", "OT")


def _period_key(raw: str) -> str:
    raw = (raw or "").strip().upper()
    return raw if raw in ("1", "2", "3") else "OT"


def _clock_seconds(t: str) -> int | None:
    """'4:32' -> 272. The site's clock counts DOWN within a period."""
    try:
        m, s_ = t.strip().split(":")
        return int(m) * 60 + int(s_)
    except (ValueError, AttributeError):
        return None


def build_situational(seasons: list[SeasonData]) -> dict:
    """WHEN goals happen, for every division team and every skater, from the goal-by-goal box
    scores: GF/GA by period, PP/SH share, and 'late & close' -- third-period (or OT) goals while the
    game was within one. Returns {"teams": {season_id: {team: {...}}}, "players": {pid: {...}}}."""
    teams_out: dict[int, dict[str, dict]] = defaultdict(dict)
    players: dict[int, dict] = {}

    def team_bucket(sid: int, name: str) -> dict:
        return teams_out[sid].setdefault(name, {
            "games": 0, "gf_by_period": {k: 0 for k in _PERIOD_KEYS}, "ga_by_period": {k: 0 for k in _PERIOD_KEYS},
            "pp_gf": 0, "sh_gf": 0, "pp_ga": 0, "sh_ga": 0, "en_gf": 0,
            "late_close_gf": 0, "late_close_ga": 0, "late_close_games": 0, "late_close_w": 0, "late_close_l": 0,
            "first_goal_games": 0, "first_goal_w": 0,
        })

    def player_bucket(pid: int) -> dict:
        return players.setdefault(pid, {"points_by_period": {k: 0 for k in _PERIOD_KEYS}, "late_close_points": 0,
                                        "pp_points": 0, "game_winners": 0})

    for season in seasons:
        seen: set[int] = set()
        for team_id, page in season.division_team_pages.items():
            for g in page["games"]:
                if not (g["is_final"] and g["has_boxscore"]) or g["game_id"] in seen:
                    continue
                box = season.load_corrected_boxscore(g["game_id"])
                if box is None:
                    continue
                seen.add(g["game_id"])
                names = {"home": box["home_name"], "away": box["away_name"]}
                for side, name in names.items():
                    team_bucket(season.season_id, name)["games"] += 1
                # Roster lookups: number -> pid per side
                pid_by_side: dict[str, dict[int, int]] = {}
                for side, name in names.items():
                    tid = next((t for t, n in season.team_name_by_id.items() if n == name), None)
                    name_map = season.name_to_player_id.get(tid, {}) if tid else {}
                    roster = box["rosters"].get(name, [])
                    unique, _ = roster_index(roster)
                    # Keyed by number AND by name: a goal corrected onto a shared number names the
                    # player instead of numbering them (see credited_name).
                    pid_by_side[side] = {n: season.resolve_name(pname, name_map) for n, pname in unique.items()}
                    pid_by_side[side].update({p["name"]: season.resolve_name(p["name"], name_map) for p in roster})

                # Walk goals in order to know the score state at each one.
                goals = sorted(box["goals"], key=lambda x: (["1", "2", "3"].index(x["period"]) if x["period"] in ("1", "2", "3") else 3,
                                                            -(_clock_seconds(x["time"]) or 0)))
                score = {"home": 0, "away": 0}
                late_close_touched: set[str] = set()
                first_scorer = None
                for goal in goals:
                    side = goal["team"]
                    other = "away" if side == "home" else "home"
                    per = _period_key(goal["period"])
                    sit = (goal.get("situation") or "").upper()
                    close = abs(score[side] - score[other]) <= 1
                    late = per in ("3", "OT")
                    tf, ta = team_bucket(season.season_id, names[side]), team_bucket(season.season_id, names[other])
                    tf["gf_by_period"][per] += 1
                    ta["ga_by_period"][per] += 1
                    if "PP" in sit:
                        tf["pp_gf"] += 1; ta["pp_ga"] += 1
                    if "SH" in sit:
                        tf["sh_gf"] += 1; ta["sh_ga"] += 1
                    if "EN" in sit:
                        tf["en_gf"] += 1
                    if late and close:
                        tf["late_close_gf"] += 1; ta["late_close_ga"] += 1
                        late_close_touched.update([side, other])
                    if first_scorer is None:
                        first_scorer = side
                    score[side] += 1
                    for key, field in (("scorer_number", None), ("assist1_number", None), ("assist2_number", None)):
                        num = goal.get(key)
                        pid = pid_by_side[side].get(num) if num is not None else None
                        if pid is None:
                            continue
                        pb = player_bucket(pid)
                        pb["points_by_period"][per] += 1
                        if late and close:
                            pb["late_close_points"] += 1
                        if "PP" in sit:
                            pb["pp_points"] += 1

                # Game-winner: the goal that put the winner ahead for good.
                hf, af = box.get("home_final"), box.get("away_final")
                if hf is not None and af is not None and hf != af:
                    winner = "home" if hf > af else "away"
                    loser_final = min(hf, af)
                    running = {"home": 0, "away": 0}
                    for goal in goals:
                        running[goal["team"]] += 1
                        if goal["team"] == winner and running[winner] == loser_final + 1:
                            num = goal.get("scorer_number")
                            pid = pid_by_side[winner].get(num) if num is not None else None
                            if pid is not None:
                                player_bucket(pid)["game_winners"] += 1
                            break
                    for side in late_close_touched:
                        tb = team_bucket(season.season_id, names[side])
                        tb["late_close_games"] += 1
                        tb["late_close_w" if side == winner else "late_close_l"] += 1
                    if first_scorer:
                        fb = team_bucket(season.season_id, names[first_scorer])
                        fb["first_goal_games"] += 1
                        if first_scorer == winner:
                            fb["first_goal_w"] += 1
                elif first_scorer:
                    team_bucket(season.season_id, names[first_scorer])["first_goal_games"] += 1

    return {"teams": {sid: teams for sid, teams in teams_out.items()}, "players": players}


def _is_placeholder_player(raw: dict) -> bool:
    """A shared roster slot like 'ALT Goalie' shows up on dozens of teams in one season. Nothing
    about it is one person's career, so it gets no spotlight."""
    per_season = defaultdict(set)
    for row in raw.get("summary", []):
        per_season[row["season_label"]].add(row["team"])
    return any(len(teams) > 8 for teams in per_season.values())


def build_player_spotlight(raw: dict, ctx: LeagueContext, our_team_names: set[str], is_ours: bool,
                           position: str | None = None, positions: dict[int, str] | None = None,
                           wowy: dict | None = None, as_of: str | None = None) -> dict | None:
    """One skater's cross-league profile: every stint placed in its division and percentile-ranked,
    a caliber grade rolled up from those, trailing-window KPIs over the merged game log, and
    per-level / per-season aggregates for the charts."""
    if _is_placeholder_player(raw):
        return None
    name = raw.get("name") or raw.get("roster_name")
    games_by_stint: dict[tuple[str, str], list[dict]] = defaultdict(list)
    for g in raw.get("games", []):
        games_by_stint[(g["team"], g["season_label"])].append(g)

    stints = []
    for row in raw.get("summary", []):
        key = (row["team"], row["season_label"])
        stint_games = games_by_stint.get(key, [])
        opponents = {g["opponent"] for g in stint_games}
        loc = ctx.locate(row["team"], row["season_label"], opponents)
        tier = sp.parse_tier(loc["level_label"]) if loc else None
        gp = row.get("gp") or 0
        ppg = round((row.get("pts") or 0) / gp, 2) if gp else 0.0
        rank = None
        if loc and tier and gp >= sp.MIN_STINT_GP:
            rank = sp.percentile_in_division(ppg, ctx.population(loc), position, positions)
        first_date = min((g["date"] for g in stint_games), default=None)
        last_date = max((g["date"] for g in stint_games), default=None)
        stints.append({
            "team": row["team"], "season_label": row["season_label"], "season_id": loc["season_id"] if loc else None,
            "league_label": loc["league_label"] if loc else None,
            "level_label": loc["level_label"] if loc else None,
            "tier": tier, "is_us": row["team"] in our_team_names,
            "gp": gp, "goals": row.get("goals") or 0, "assists": row.get("assists") or 0,
            "points": row.get("pts") or 0, "pims": row.get("pims") or 0, "points_per_game": ppg,
            "rank": rank, "first_date": first_date, "last_date": last_date,
            "graded": bool(rank and tier and gp >= sp.MIN_STINT_GP),
        })
    stints.sort(key=lambda s: (s["first_date"] or "0000-00-00"), reverse=True)

    # Caliber: GP x recency weighted mean of each graded stint's rung, then the two adjustments a
    # points-only read can't see (roster persistence at the top tier, with-vs-without-you).
    graded = [s for s in stints if s["graded"]]
    graded_gp = sum(s["gp"] for s in graded)
    latest_game = max((s["last_date"] for s in stints if s["last_date"]), default=None)
    caliber = None
    if graded_gp:
        def age_days(st):
            if not (latest_game and st["last_date"]):
                return None
            return (datetime.strptime(latest_game, "%Y-%m-%d") - datetime.strptime(st["last_date"], "%Y-%m-%d")).days
        for st in graded:
            st["rung"] = round(sp.stint_rung(st["tier"]["rung"], st["rank"]["pct"]), 2)
            st["weight"] = round(st["gp"] * sp.recency_weight(age_days(st)), 2)
        wsum = sum(st["weight"] for st in graded)
        base = sum(st["rung"] * st["weight"] for st in graded) / wsum
        top_tier = max(st["tier"]["rung"] for st in graded)
        seasons_at_top = len({st["season_label"] for st in graded if st["tier"]["rung"] == top_tier})
        persistence = sp.persistence_bonus(seasons_at_top)
        w = wowy.get(raw["player_id"]) if wowy else None
        wowy_adj = sp.wowy_adjustment(w["with_diff"], w["without_diff"]) if w else None
        score = base + persistence + (wowy_adj or 0.0)
        label = sp.caliber_label(score)
        # Trajectory: same math over recent stints vs. everything before them.
        recent = [st for st in graded if (age_days(st) or 10**6) <= sp.TRAJECTORY_WINDOW_DAYS]
        earlier = [st for st in graded if st not in recent]
        def mean_rung(sts):
            tot = sum(st["gp"] for st in sts)
            return sum(st["rung"] * st["gp"] for st in sts) / tot if tot else None
        traj = sp.trajectory(mean_rung(recent), mean_rung(earlier))
        caliber = {"score": round(score, 2), **label, "graded_gp": graded_gp,
                   "graded_stints": len(graded), "confidence": sp.confidence_for(graded_gp),
                   "base_score": round(base, 2), "persistence_bonus": round(persistence, 2),
                   "seasons_at_top_tier": seasons_at_top, "wowy_adjustment": wowy_adj, "wowy": w,
                   "trajectory": traj}

    # Current division(s): whatever they're rostered on in the most recent season they appear in.
    latest_label = None
    latest_sid = -1
    for s in stints:
        if s["season_id"] is not None and s["season_id"] > latest_sid:
            latest_sid, latest_label = s["season_id"], s["season_label"]
    current = [s for s in stints if s["season_label"] == latest_label] if latest_label else []
    current_teams = [{"team": s["team"], "level_label": s["level_label"], "league_label": s["league_label"],
                      "tier": s["tier"], "is_us": s["is_us"]} for s in current]
    # Teams from earlier seasons, newest first and one chip per team at the highest level they
    # played it. The header used to show `current_teams` alone, so a player who went up a division
    # in a past season looked like he had only ever played one place -- the levels table below
    # counted those games the whole time, which made the header read as missing data.
    past_teams: dict[str, dict] = {}
    for s in sorted(stints, key=lambda s: -(s["season_id"] or 0)):
        if s["season_label"] == latest_label:
            continue
        rung = s["tier"]["rung"] if s["tier"] else -1
        prev = past_teams.get(s["team"])
        if prev is None or rung > (prev["tier"]["rung"] if prev["tier"] else -1):
            past_teams[s["team"]] = {"team": s["team"], "level_label": s["level_label"],
                                     "league_label": s["league_label"], "tier": s["tier"],
                                     "is_us": s["is_us"], "season_label": s["season_label"]}
    past_teams_list = [t for t in past_teams.values() if t["team"] not in {c["team"] for c in current_teams}]
    current_rungs = [s["tier"]["rung"] for s in current if s["tier"]]
    fit = sp.fit_vs_current(caliber["score"], max(current_rungs)) if (caliber and current_rungs) else None

    # Merged chronological game log across every team/league, with the stint's division attached.
    loc_by_stint = {(s["team"], s["season_label"]): s for s in stints}
    log = []
    for g in raw.get("games", []):
        st = loc_by_stint.get((g["team"], g["season_label"]), {})
        log.append({
            "date": g["date"], "game_id": g["game_id"], "team": g["team"], "opponent": g["opponent"],
            "season_label": g["season_label"], "level_label": st.get("level_label"),
            "tier": st.get("tier", {}).get("name") if st.get("tier") else None,
            "league_label": st.get("league_label"), "is_us": st.get("is_us", False),
            "goals": g.get("goals") or 0, "assists": g.get("assists") or 0,
            "pts": g.get("pts") or 0, "pims": g.get("pims") or 0,
        })
    log.sort(key=lambda g: (g["date"], g["game_id"] or 0))

    windows = {f"L{n}": sp.window_stats(log, n) for n in sp.TREND_WINDOWS}
    windows["All"] = sp.window_stats(log, None)
    # The profile log spans every league and season this player has ever appeared in, so it is the
    # one series that MUST be clamped before it is trended -- see trend_from_log. Trending it whole
    # averaged C3 and C2 games together for 44% of players and let a stint from a year ago keep
    # someone flagged as heating up.
    trend = trend_from_log(log, "pts", "goals", as_of=as_of, date_key="date")

    # Per-level rollup (the "production by level" chart): the player's P/GP vs the GP-weighted
    # average of the divisions they did it in.
    by_level: dict[str, dict] = {}
    for s in stints:
        if not s["tier"]:
            continue
        b = by_level.setdefault(s["tier"]["name"], {"tier": s["tier"]["name"], "gp": 0, "points": 0,
                                                    "goals": 0, "assists": 0, "_avg_w": 0.0, "_pct_w": 0.0, "_w": 0})
        b["gp"] += s["gp"]; b["points"] += s["points"]; b["goals"] += s["goals"]; b["assists"] += s["assists"]
        if s["rank"]:
            b["_avg_w"] += s["rank"]["division_avg_ppg"] * s["gp"]
            b["_pct_w"] += s["rank"]["pct"] * s["gp"]
            b["_w"] += s["gp"]
    levels = []
    for b in sorted(by_level.values(), key=lambda b: sp.tier_sort_key(b["tier"])):
        levels.append({
            "tier": b["tier"], "gp": b["gp"], "goals": b["goals"], "assists": b["assists"], "points": b["points"],
            "points_per_game": round(b["points"] / b["gp"], 2) if b["gp"] else 0.0,
            "division_avg_ppg": round(b["_avg_w"] / b["_w"], 2) if b["_w"] else None,
            "pct": round(b["_pct_w"] / b["_w"], 1) if b["_w"] else None,
        })

    # Per-season rollup across all teams that season, in chronological order.
    by_season: dict[str, dict] = {}
    for s in stints:
        b = by_season.setdefault(s["season_label"], {"season_label": s["season_label"], "first_date": s["first_date"],
                                                     "gp": 0, "points": 0, "goals": 0, "assists": 0, "teams": []})
        b["gp"] += s["gp"]; b["points"] += s["points"]; b["goals"] += s["goals"]; b["assists"] += s["assists"]
        b["teams"].append(f"{s['team']} ({s['level_label'] or s['season_label']})")
        if s["first_date"] and (b["first_date"] is None or s["first_date"] < b["first_date"]):
            b["first_date"] = s["first_date"]
    seasons_out = []
    for b in sorted(by_season.values(), key=lambda b: b["first_date"] or "0000"):
        seasons_out.append({**b, "points_per_game": round(b["points"] / b["gp"], 2) if b["gp"] else 0.0})

    # The scoring arc, in points: this season against everything before it. This is the signal the
    # player cards show. It replaced a caliber-rung "rising/fading" badge that sat beside a points
    # sparkline and was read -- reasonably -- as a statement about scoring, which it never was.
    points_trend = None
    if len(seasons_out) >= 2:
        cur, prior = seasons_out[-1], seasons_out[:-1]
        pgp = sum(b["gp"] for b in prior)
        ppts = sum(b["points"] for b in prior)
        points_trend = sp.points_trajectory(cur["points_per_game"], (ppts / pgp) if pgp else None,
                                            cur["gp"], pgp)
        if points_trend:
            points_trend["season"] = cur["season_label"]

    verdict = _caliber_verdict(name, caliber, levels, fit)

    return {
        "player_id": raw["player_id"], "name": name, "is_ours": is_ours,
        # Duplicate league ids folded in here, so a merged career is auditable from the output.
        "merged_from": raw.get("merged_from") or [],
        "caliber": caliber, "fit": fit, "verdict": verdict,
        "current_teams": current_teams, "past_teams": past_teams_list,
        "latest_season_label": latest_label,
        "on_our_roster_now": any(s["is_us"] for s in current),
        "windows": windows, "trend": trend, "points_trend": points_trend,
        "levels": levels, "seasons": seasons_out, "stints": stints, "log": log,
    }


def _tenure(log: list[dict], stints: list[dict]) -> dict | None:
    """Time in the league site's system: first and latest game anywhere, and how many distinct
    seasons (any league) they've been rostered in."""
    dates = [g["date"] for g in log if g.get("date")]
    if not dates:
        return None
    first, last = min(dates), max(dates)
    d0, d1 = datetime.strptime(first, "%Y-%m-%d"), datetime.strptime(last, "%Y-%m-%d")
    return {"first_date": first, "last_date": last, "days": (d1 - d0).days,
            "seasons": len({st["season_label"] for st in stints if st["gp"]})}


def _league_mix(log: list[dict], our_league_labels: set[str]) -> dict:
    """Where their games have been played: share in our league, share in D specifically, and the
    full split by league -- 'how much of this player's hockey is actually our league?'"""
    n = len(log)
    by_league: dict[str, int] = defaultdict(int)
    for g in log:
        by_league[g.get("league_label") or "Other / tournaments"] += 1
    ours = sum(1 for g in log if g.get("league_label") in our_league_labels)
    in_d = sum(1 for g in log if g.get("tier") == "D")
    return {"games": n, "our_league_pct": round(100 * ours / n) if n else 0,
            "d_pct": round(100 * in_d / n) if n else 0,
            "by_league": dict(sorted(by_league.items(), key=lambda kv: -kv[1]))}


def _caliber_verdict(name: str, caliber: dict | None, levels: list[dict], fit: dict | None) -> str:
    if not caliber:
        return (f"Not enough graded games to place {name} on the ladder yet -- a stint needs "
                f"{sp.MIN_STINT_GP}+ games in a division we can rank.")
    parts = []
    for lv in sorted(levels, key=lambda l: -sp.tier_sort_key(l["tier"])):
        if lv["pct"] is None:
            continue
        parts.append(f"{lv['points_per_game']:.2f} P/GP in {lv['tier']} ({sp.ordinal(lv['pct'])} pct over {lv['gp']} GP)")
    detail = "; ".join(parts) if parts else "no ranked stints"
    sentence = f"{caliber['label']} ({caliber['confidence']} confidence): {detail}."
    extras = []
    if caliber.get("persistence_bonus"):
        extras.append(f"+{caliber['persistence_bonus']:.2f} for {caliber['seasons_at_top_tier']} seasons kept at their top level")
    if caliber.get("wowy_adjustment") is not None:
        w = caliber["wowy"]
        extras.append(f"{caliber['wowy_adjustment']:+.2f} with-vs-without ({w['with_diff']:+.2f} goal diff/game dressed vs {w['without_diff']:+.2f} without)")
    if extras:
        sentence += " Adjustments: " + "; ".join(extras) + "."
    tr = caliber.get("trajectory")
    if tr and tr["direction"] != "flat":
        # Says "level", not "rising/fading": this compares divisions played in, not scoring.
        moved = "up" if tr["direction"] == "up a level" else "down"
        sentence += (f" Lately playing {moved} a level from where they used to "
                     f"({tr['earlier']:.2f} → {tr['recent']:.2f} on the division scale).")
    if fit:
        sentence += " " + fit["text"]
    return sentence


def _merged_career_pages() -> list[dict]:
    """Every scraped career page, with the pages of aliased ids folded into their canonical one.

    One person holding several league ids holds several career pages, each covering only the teams
    that id was rostered on. Graded apart, each is a fragment: a 52-game career shows up as a
    9-game one and a 22-game one, both ranked on too little, and the Spotlight can report fewer
    overall games than the player has played for us alone. Merging here -- before any stint is
    located or percentile-ranked -- means every downstream number (caliber, windows, levels,
    seasons, log) is computed once over the whole career.

    Stints are keyed (team, season_label), which is exactly how the site splits them, so two ids
    never describe the same stint twice; a date appearing on two ids is a doubleheader on two
    teams, not a duplicate. Games are deduped on (game_id, team) anyway, to be safe."""
    if not PLAYERS_RAW_DIR.exists():
        return []
    pages: dict[int, dict] = {}
    aliased: dict[int, list[dict]] = defaultdict(list)
    for path in sorted(PLAYERS_RAW_DIR.glob("*.json")):
        raw = _load_json(path)
        if not raw or raw.get("player_id") is None:
            continue
        pid, cid = raw["player_id"], canonical_pid(raw["player_id"])
        if pid == cid:
            pages[cid] = raw
        else:
            aliased[cid].append(raw)
    for cid, extras in aliased.items():
        base = pages.get(cid)
        if base is None:
            # The canonical id has no page of its own (never fetched). Promote the richest alias
            # so the career is graded as one player rather than dropped.
            extras = sorted(extras, key=lambda r: len(r.get("games") or []), reverse=True)
            base = dict(extras[0])
            base["summary"] = list(base.get("summary") or [])
            base["games"] = list(base.get("games") or [])
            extras = extras[1:]
            pages[cid] = base
        else:
            base = pages[cid] = {**base, "summary": list(base.get("summary") or []),
                                 "games": list(base.get("games") or [])}
        base["player_id"] = cid
        seen_stints = {(r.get("team"), r.get("season_label")) for r in base["summary"]}
        seen_games = {(g.get("game_id"), g.get("team")) for g in base["games"]}
        base["merged_from"] = sorted(r["player_id"] for r in extras)
        for extra in extras:
            for row in extra.get("summary") or []:
                key = (row.get("team"), row.get("season_label"))
                if key not in seen_stints:
                    seen_stints.add(key)
                    base["summary"].append(row)
            for game in extra.get("games") or []:
                key = (game.get("game_id"), game.get("team"))
                if key not in seen_games:
                    seen_games.add(key)
                    base["games"].append(game)
        base["games"].sort(key=lambda g: (g.get("date") or "", g.get("game_id") or 0))
    return [pages[pid] for pid in sorted(pages)]


def build_player_spotlights(seasons: list[SeasonData], franchises: dict, division_logs: dict[int, dict]) -> tuple[dict[int, dict], list[dict]]:
    """Returns (player_id -> full spotlight, index rows for the Players grid). The population is
    every skater with a scraped career page: everyone who has appeared in our division in any season
    we played (ours, every opponent's, one-off appearances). `is_ours` marks who has ever been on
    one of our own rosters."""
    ctx = LeagueContext(franchises)
    our_pids = {canonical_pid(row["player_id"]) for season in seasons
                for page in season.our_team_pages.values()
                for row in page["player_stats"] if row.get("player_id") is not None}
    # Positions are hand-maintained (the site records none) -- see data/positions.json.
    positions_raw = _load_json(POSITIONS_PATH, {})
    # Keyed through the identity map: a position hand-set against a duplicate id still applies to
    # the merged player, and a set value never loses to an unset one on the other id.
    positions: dict[int, str | None] = {}
    for k, v in positions_raw.items():
        if not k.isdigit():
            continue
        cid, pos = canonical_pid(int(k)), (v.get("pos") or None)
        if pos is not None or cid not in positions:
            positions[cid] = pos if pos is not None else positions.get(cid)
    # Players who dressed for us but whom the league credits to another division's team have no id
    # to key, so positions.json holds them under "name:<Full Name>". Those entries keep working
    # after the league starts crediting the player to us and an id appears: the id-keyed value wins
    # when it is set, and the name key is the fallback, so a position keyed before the upgrade is
    # not silently lost. Scoped to our own players, where names are unique.
    positions_by_name = {k[5:]: (v.get("pos") or None) for k, v in positions_raw.items()
                         if k.startswith("name:")}
    our_league_labels = {ctx.league_labels.get(int(f["league"])) for f in franchises.values() if f.get("league")}
    # "This season" for scouting = the latest of our seasons that actually has stats yet.
    played = [s.season_id for s in seasons if any(p["player_stats"] for p in s.our_team_pages.values())]
    current_season_id = max(played) if played else None
    wowy = build_wowy(seasons, division_logs)
    vs_us = build_vs_us(seasons, division_logs)
    plus_minus = build_plus_minus(seasons)["players"]
    situational = build_situational(seasons)["players"]
    our_team_names = {name for f in franchises.values() for t in f["team_ids"].values() for name in [t["name"]]}
    our_team_names |= {name for f in franchises.values() for name in f.get("aka", [])} | {f["name"] for f in franchises.values()}
    # The population is everyone who appeared in our division in a season we played -- which is
    # NOT the same as every career page on disk. data/raw/players is a cache that only ever grows:
    # a page fetched while a season was in scope stays there after it leaves, so a season dropped
    # from franchises.json leaves its opponents indexed and graded forever, in a division we no
    # longer claim to have played in. (That is exactly what happened to the sibling repo when a
    # reused team id was corrected there.) So the roster of record is the scraped division pages
    # for the configured seasons, and a career page outside it is left on disk as a cache without
    # being indexed.
    # The league's own clock, for the staleness check on every profile's trend.
    league_as_of = max((e["iso_date"] for dl in division_logs.values()
                        for entries in dl["player_logs"].values()
                        for e in entries if e.get("iso_date")), default=None)

    in_scope: set[int] = set()
    for season in seasons:
        for page in season.division_team_pages.values():
            for row in (page.get("player_stats") or []) + (page.get("goalie_stats") or []):
                if row.get("player_id") is not None:
                    in_scope.add(canonical_pid(row["player_id"]))

    profiles: dict[int, dict] = {}
    index: list[dict] = []
    if not PLAYERS_RAW_DIR.exists():
        return profiles, index
    for raw in _merged_career_pages():
        if not raw or not raw.get("summary"):
            continue
        if in_scope and raw["player_id"] not in in_scope:
            continue
        prof = build_player_spotlight(raw, ctx, our_team_names, raw["player_id"] in our_pids,
                                      positions.get(raw["player_id"]), positions, wowy,
                                      as_of=league_as_of)
        if prof is None:
            continue
        prof["position"] = positions.get(prof["player_id"]) or (
            canonical_position(positions_raw, prof["player_id"], prof["name"])
            if prof.get("is_ours") else None)
        prof["teams"] = sorted({st["team"] for st in prof["stints"]})
        # Teams in OUR division (D, in our league) the player has skated for -- the Players tab's team
        # filter is scoped to these, not to every C3/other-league team on their career.
        div_stints = [st for st in prof["stints"] if st["tier"] and st["tier"]["name"] == "D" and st["league_label"] in our_league_labels]
        prof["division_teams"] = sorted({st["team"] for st in div_stints})
        prof["tenure"] = _tenure(prof["log"], prof["stints"])
        prof["league_mix"] = _league_mix(prof["log"], our_league_labels)
        prof["vs_us"] = vs_us.get(prof["player_id"])
        prof["situational"] = situational.get(prof["player_id"])
        prof["wowy"] = wowy.get(prof["player_id"])
        prof["plus_minus"] = plus_minus.get(prof["player_id"])
        prof["division_teams_now"] = sorted({st["team"] for st in div_stints if st["season_id"] == current_season_id})
        profiles[prof["player_id"]] = prof
        index.append({
            "player_id": prof["player_id"], "name": prof["name"], "is_ours": prof["is_ours"],
            "points_trend": prof["points_trend"],
            "position": prof["position"], "teams": prof["teams"],
            "division_teams": prof["division_teams"], "division_teams_now": prof["division_teams_now"],
            "tenure": prof["tenure"], "league_mix": prof["league_mix"],
            "vs_us": ({k: v for k, v in prof["vs_us"].items() if k != "games"} if prof["vs_us"] else None),
            "situational": prof["situational"], "wowy": prof["wowy"], "plus_minus": prof["plus_minus"],
            # Caliber trajectory is a LEVEL signal and stays with the caliber grade; the cards
            # read points_trend instead. Keeping both on the index is deliberate -- they answer
            # different questions and used to be confused for one another.
            "trajectory": prof["caliber"]["trajectory"] if prof["caliber"] else None,
            "caliber": prof["caliber"], "fit": prof["fit"],
            "current_teams": prof["current_teams"], "latest_season_label": prof["latest_season_label"],
            "on_our_roster_now": prof["on_our_roster_now"],
            "levels_played": [l["tier"] for l in prof["levels"]],
            "gp": prof["windows"]["All"]["gp"], "points": prof["windows"]["All"]["points"],
            "points_per_game": prof["windows"]["All"]["points_per_game"],
            "l10_points_per_game": prof["windows"]["L10"]["points_per_game"],
            "momentum": prof["trend"]["momentum"], "spark_svg": prof["trend"]["spark_svg"],
        })
    # Default order: caliber score, strongest first -- the grid's job is "who's our best hockey player".
    index.sort(key=lambda r: (r["caliber"]["score"] if r["caliber"] else -1, r["points_per_game"]), reverse=True)
    return profiles, index


def _week_bucket(iso_date: str) -> tuple[str, str]:
    d = datetime.strptime(iso_date, "%Y-%m-%d").date()
    monday = d - timedelta(days=d.weekday())
    return monday.isoformat(), f"{monday.strftime('%b')} {monday.day}"


def _month_bucket(iso_date: str) -> tuple[str, str]:
    d = datetime.strptime(iso_date, "%Y-%m-%d").date()
    return f"{d.year:04d}-{d.month:02d}", d.strftime("%b %Y")


def _empty_bucket(label: str) -> dict:
    return {"label": label, "gf": 0, "ga": 0, "pims": 0, "w": 0, "l": 0, "t": 0, "gp": 0}


def _add_game_to_bucket(bucket: dict, g: dict) -> None:
    us = g["home_final"] if g["is_home"] else g["away_final"]
    them = g["away_final"] if g["is_home"] else g["home_final"]
    bucket["gf"] += us
    bucket["ga"] += them
    bucket["pims"] += g["pims"] or 0
    bucket["gp"] += 1
    if us > them:
        bucket["w"] += 1
    elif us < them:
        bucket["l"] += 1
    else:
        bucket["t"] += 1


def build_team_timeseries(all_games: list[dict]) -> dict:
    """Buckets our completed games into Week / Month / Season grains -- GF, GA, PIM, and W-L-T per
    bucket -- for the Overview tab's flexible multi-grain trend charts."""
    final = sorted(
        [g for g in all_games if g["is_final"] and g["home_final"] is not None],
        key=lambda g: (g["iso_date"], g["game_id"]),
    )

    def bucket_by(key_fn):
        buckets: dict[str, dict] = {}
        for g in final:
            key, label = key_fn(g["iso_date"])
            buckets.setdefault(key, _empty_bucket(label))
            _add_game_to_bucket(buckets[key], g)
        return [buckets[k] for k in sorted(buckets)]

    season_buckets: dict[int, dict] = {}
    for g in final:
        season_buckets.setdefault(g["season_id"], _empty_bucket(g["season_label"]))
        _add_game_to_bucket(season_buckets[g["season_id"]], g)
    season = [season_buckets[k] for k in sorted(season_buckets)]

    return {"week": bucket_by(_week_bucket), "month": bucket_by(_month_bucket), "season": season}


# Allowlist, not a blocklist: the facility's calendar is mostly stuff we don't want (other teams'
# league games with no desc at all, private lessons, skating classes) -- the small set of "come play"
# public drop-in sessions is much more stable to match on than trying to exclude every junk category,
# including ones that might show up later.
_HOCKEY_EVENT_KEYWORDS = ("stick & puck", "stick and puck", "pick-up hockey", "pickup hockey",
                          "pick-up goalie", "pickup goalie", "open hockey", "drop-in hockey", "drop in hockey")


def _is_public_hockey_event(desc: str) -> bool:
    d = (desc or "").lower()
    return any(kw in d for kw in _HOCKEY_EVENT_KEYWORDS)


def build_rink_events() -> list[dict]:
    """Public drop-in hockey events (Stick & Puck, Adult Pick-Up Hockey/Goalies -- not other teams'
    league games, private lessons, or skating classes, which the facility's API otherwise mixes in)
    for the calendar overlay. Uses the API's `start_gmt`/`end_gmt` (true UTC) rather than `start`/`end`
    (local time with no offset marker) -- the browser needs an unambiguous instant to convert to
    the viewer's own timezone, and a naive "2026-09-11T13:00:00" string would otherwise be
    misinterpreted as being in *the viewer's* timezone, not the rink's, for anyone not in US/Eastern.
    """
    raw = _load_json(RINK_EVENTS_RAW_PATH, [])
    out = []
    for e in raw:
        if not e.get("start_gmt") or not e.get("end_gmt"):
            continue
        if not _is_public_hockey_event(e.get("desc")):
            continue
        event_date = e["start_gmt"][:10]
        dashboard_url = None
        if e.get("_company"):
            params = f"date={event_date}&sport_ids={e.get('_sport_id')}"
            if e.get("_facility_id") is not None:
                params += f"&facility_ids={e['_facility_id']}"
            dashboard_url = f"https://apps.daysmartrecreation.com/dash/x/{e['_company']}/event-registration?{params}"
        out.append({
            "title": e.get("desc") or "Event",
            "start": e["start_gmt"] + "Z", "end": e["end_gmt"] + "Z",
            "label": e.get("_calendar_label"), "dashboard_url": dashboard_url,
        })
    return out


def _our_side_pims(box: dict, our_name: str) -> int | None:
    side = "home" if box["home_name"] == our_name else "away"
    return sum(p["minutes"] for p in box["penalties"].get(side, []) if p.get("minutes")) or 0


# ---------------------------------------------------------------------------
# Game recaps: a short written account of each completed game, built from the corrected box score
# on every run (nightly, and again whenever a correction or on-ice tag lands), so the words always
# match the numbers. Templates, not a language model -- deterministic and checkable.
# ---------------------------------------------------------------------------

def _ordinal_period(p: str) -> str:
    return {"1": "the first", "2": "the second", "3": "the third", "OT": "overtime", "OT1": "overtime", "SO": "the shootout"}.get(p, f"period {p}")


_COUNTS = {2: "two", 3: "three", 4: "four", 5: "five", 6: "six", 7: "seven", 8: "eight"}


def _count_word(n: int) -> str:
    """Small counts read as words in a sentence; a big night keeps its digits."""
    return _COUNTS.get(n, str(n))


def _pick(options: list[str], seed: int) -> str:
    """One of several wordings, chosen by game id rather than at random: the same game reads the
    same way on every rebuild (these are regenerated nightly), while the season doesn't read like
    the same sentence forty times."""
    return options[seed % len(options)]


def _join_names(names: list[str]) -> str:
    names = [n for n in names if n]
    if not names:
        return ""
    return names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1]


def _clock_seconds_safe(t: str) -> float:
    return _clock_seconds(t) or 0


def _when(t: str, period: str) -> str:
    """'7:40' -> 'at 7:40 of the second'; '30.6' (seconds left) -> 'with 30.6 seconds left in the second'."""
    return f"with {t} seconds left in {_ordinal_period(period)}" if ":" not in str(t) else f"at {t} of {_ordinal_period(period)}"


def build_recap(box: dict, our_name: str, record_after: dict | None, h2h_after: dict | None, streak_after: str | None,
                first_person: bool = True) -> dict | None:
    """One game -> {headline, paragraphs, stars, game_winner, corrections, generated_at}. Written from
    `our_name`'s side: "we / us" when first_person (our own box scores), otherwise the team's name
    (the division view, where every game gets a recap and none of them is "us")."""
    WE, US, OUR = ("We", "us", "our") if first_person else (our_name, our_name, f"{our_name}'s")
    hf, af = box.get("home_final"), box.get("away_final")
    if hf is None or af is None:
        return None
    us = "home" if box["home_name"] == our_name else "away"
    them = "away" if us == "home" else "home"
    names = {"home": box["home_name"], "away": box["away_name"]}
    ours, theirs = (hf, af) if us == "home" else (af, hf)
    lookup = {side: roster_index(box["rosters"].get(names[side], []))[0] for side in ("home", "away")}
    # A named scorer (a shared number, resolved by hand) is already the answer; a number still has
    # to go through the roster, and falls back to "#12" when the sheet names nobody for it.
    who = lambda side, num: credited_name(num, lookup[side]) or (f"#{num}" if num is not None else None)

    goals = sorted(box["goals"], key=lambda x: (["1", "2", "3"].index(x["period"]) if x["period"] in ("1", "2", "3") else 3,
                                                -_clock_seconds_safe(x["time"])))
    won = ours > theirs
    tied = ours == theirs
    margin = abs(ours - theirs)
    ot = box.get("decided_in")
    corrected = sum(1 for g in box["goals"] if g.get("_corrections"))

    # --- headline
    if tied:
        how = "skate to a tie with"
    elif won:
        how = ("edge" if margin == 1 else "beat" if margin <= 2 else "roll past" if margin <= 4 else "rout")
        if theirs == 0:
            how = "blank"
    else:
        how = ("drop a one-goal game to" if margin == 1 else "fall to" if margin <= 3 else "get run over by")
    headline = f"{our_name} {how} {names[them]} {ours}-{theirs}" + (f" in {'OT' if ot == 'OT' else 'a shootout'}" if ot else "")

    # --- walk the goals in order for the shape of the game
    run = {"home": 0, "away": 0}
    first_goal_side = goals[0]["team"] if goals else None
    max_deficit, deficit_at = 0, None
    max_lead, ever_trailed = 0, False
    gwg = None
    streak_side, streak_len = None, 0
    best_run, best_run_side, best_run_end = 0, None, None
    our_by_period: dict[str, int] = defaultdict(int)
    winner = us if won else them if not tied else None
    loser_final = min(hf, af)
    for g in goals:
        side = g["team"]
        run[side] += 1
        if side == us:
            our_by_period[_period_key(g["period"])] += 1
        state = run[us] - run[them]
        if state < -max_deficit:
            max_deficit, deficit_at = -state, g
        if state < 0:
            ever_trailed = True
        max_lead = max(max_lead, state)
        # Goals in a row without a reply: the one number that says where it got away.
        streak_len = streak_len + 1 if side == streak_side else 1
        streak_side = side
        if streak_len > best_run:
            best_run, best_run_side, best_run_end = streak_len, side, g
        if winner and side == winner and run[winner] == loser_final + 1 and gwg is None:
            gwg = (who(side, g.get("scorer_number")), g)

    # --- our stat leaders in this game
    tally: dict[str, dict] = {}
    for g in goals:
        if g["team"] != us:
            continue
        for key, num in (("g", g.get("scorer_number")), ("a", g.get("assist1_number")), ("a", g.get("assist2_number"))):
            nm = who(us, num)
            if nm:
                tally.setdefault(nm, {"g": 0, "a": 0})[key] += 1
    stars = sorted(tally.items(), key=lambda kv: (-(kv[1]["g"] + kv[1]["a"]), -kv[1]["g"], kv[0]))[:3]
    fmt = lambda v: " ".join(x for x in (f"{v['g']}G" if v["g"] else "", f"{v['a']}A" if v["a"] else "") if x)
    star_txt = _join_names([f"{n} ({fmt(v)})" for n, v in stars if v["g"] + v["a"] >= 1])

    pens = box.get("penalties", {}).get(us, [])
    pim = sum(p.get("minutes") or 0 for p in pens)
    infractions = sorted({p.get("infraction") for p in pens if p.get("infraction")})

    # --- the write-up: three lines, the way someone would caption the highlights.
    #
    # Still templates, not a language model: the nightly build regenerates these from the
    # scoresheet on every run, so the words can never drift from the numbers beside them. The
    # variety comes from having a phrase for each SHAPE a game takes (ran away with it, came back,
    # gave one away, needed a shootout) and from `_pick`, which chooses between wordings by game
    # id. Same game, same sentence on every rebuild, different sentences down the season.
    #
    # What each line is for: what kind of game it was, who did it, and the housekeeping. None of
    # them restates the score, which is already in the headline directly above, or replays the
    # goals, which are listed directly below with their own film links.
    seed = int(box.get("game_id") or 0)
    opp = names[them]
    keepers = [pl["name"] for pl in box.get("rosters", {}).get(names[us], []) if pl.get("position") == "G"]
    keeper = keepers[0] if len(keepers) == 1 and not keepers[0].lower().startswith("alt") else None
    broke_it_open = _ordinal_period(best_run_end["period"]) if best_run_end else None

    rink = (box.get("rink") or "").replace("Baptist Health Iceplex ", "").strip()
    l1 = [f"{box.get('date', '')}, {'at home' if us == 'home' else 'on the road'}{', ' + rink if rink else ''}."]
    if tied:
        l1.append(_pick(["Neither side could break it.", "Traded them all night and split the point."], seed))
    elif won and theirs == 0:
        l1.append(_pick([f"{keeper} didn't give one up." if keeper else "Clean sheet.",
                         f"Nothing got past {keeper}." if keeper else "They never got on the board.",
                         f"Shutout for {keeper}." if keeper else "Shut them out."], seed))
    elif won and max_deficit >= 2:
        l1.append(_pick([f"Down {max_deficit} {_when(deficit_at['time'], deficit_at['period'])} and came all the way back.",
                         f"Spotted them {max_deficit} and won it anyway."], seed))
    elif won and ot:
        l1.append(_pick([f"Took {'overtime' if ot == 'OT' else 'a shootout'} to settle it.",
                         f"Couldn't finish it in three, won it in {'OT' if ot == 'OT' else 'the shootout'}."], seed))
    elif won and best_run >= 3 and best_run_side == us:
        l1.append(_pick([f"{best_run} in a row through {broke_it_open} put it away.",
                         f"Reeled off {best_run} straight and that was the game."], seed))
    elif won and not ever_trailed and first_goal_side == us:
        l1.append(_pick(["Scored first and never trailed.", "Led it wire to wire."], seed))
    elif won and margin == 1:
        l1.append(_pick(["One goal in it the whole way.", "Had to hang on for this one."], seed))
    elif not won and max_lead >= 2:
        l1.append(f"Led by {max_lead} and gave it back.")
    elif not won and ours == 0:
        l1.append(_pick([f"Couldn't get one past {opp}.", "Never solved them."], seed))
    elif not won and ot:
        l1.append(_pick(["Got the point, not the win.", "Three periods wasn't enough, and the extra time went their way."], seed))
    elif not won and best_run >= 3 and best_run_side == them:
        l1.append(f"Gave up {best_run} without an answer through {broke_it_open}.")
    elif not won and first_goal_side == us:
        l1.append(_pick(["Scored first, couldn't hold it.", "Had the lead and lost it."], seed))
    elif not won and margin == 1:
        l1.append(_pick(["Came up a goal short.", "One goal in it and it went their way."], seed))
    elif not won:
        l1.append(_pick(["Chased it most of the night.", "Behind early and stayed there."], seed))
    else:
        l1.append(_pick(["Took care of it.", "Handled them."], seed))

    # Line 2, the people. Scorers by count rather than a stat line, the setup man when he had a
    # real night, and the winner only when the winner was in doubt -- the game-winner of an 8-1
    # is a first-period goal nobody remembers.
    goal_counts: dict[str, int] = defaultdict(int)
    assist_counts: dict[str, int] = defaultdict(int)
    for g in goals:
        if g["team"] != us:
            continue
        nm = who(us, g.get("scorer_number"))
        if nm:
            goal_counts[nm] += 1
        for num in (g.get("assist1_number"), g.get("assist2_number")):
            nm = who(us, num)
            if nm:
                assist_counts[nm] += 1
    scored = sorted(goal_counts.items(), key=lambda kv: (-kv[1], kv[0]))
    say = lambda n, c: n if c == 1 else f"{n} ({c})"
    l2 = []
    hats = [n for n, c in scored if c >= 3]
    if hats:
        l2.append(f"{_join_names(hats)} had {_count_word(min(c for n, c in scored if n in hats))}.")
        rest = [say(n, c) for n, c in scored if n not in hats]
        if rest:
            l2.append(f"{_join_names(rest)} got the others.")
    elif scored:
        l2.append(f"{_join_names([say(n, c) for n, c in scored])} scored.")
    else:
        l2.append("Nobody on the sheet for us." if first_person else f"Nobody on the sheet for {our_name}.")
    setup = [n for n, c in sorted(assist_counts.items(), key=lambda kv: (-kv[1], kv[0])) if c >= 2]
    if setup:
        l2.append(f"{_join_names(setup[:2])} set up {_count_word(assist_counts[setup[0]])}.")
    if gwg and gwg[0] and margin <= 2 and not tied:
        l2.append(f"{gwg[0]} had the winner {_when(gwg[1]['time'], gwg[1]['period'])}.")

    # Line 3, the housekeeping.
    l3 = []
    if record_after:
        rec = f"{record_after['w']}-{record_after['l']}" + (f"-{record_after['otl']}" if record_after.get("otl") else "")
        l3.append(f"Season {rec}" + (f", {streak_after[0].lower() + streak_after[1:]}." if streak_after else "."))
    elif streak_after:
        l3.append(f"{streak_after}.")
    side_txt = "" if first_person else f" for {our_name}"
    if pim:
        l3.append(f"{pim} PIM{side_txt}" + (f" ({', '.join(infractions)})." if infractions else "."))
    else:
        l3.append(_pick([f"Stayed out of the box{side_txt}.", f"No penalties{side_txt}."], seed))
    if h2h_after:
        played = (h2h_after.get("w") or 0) + (h2h_after.get("l") or 0) + (h2h_after.get("t") or 0)
        if played <= 1:
            l3.append(f"First time we've played {opp}." if first_person else f"First meeting with {opp}.")
        else:
            l3.append(f"All-time vs {opp}: {h2h_after['w']}-{h2h_after['l']}"
                      + (f"-{h2h_after['t']}" if h2h_after.get("t") else "") + ".")

    paragraphs = [" ".join(line) for line in (l1, l2, l3) if line]
    return {
        "headline": headline,
        "paragraphs": paragraphs,
        "stars": [{"name": n, **v} for n, v in stars],
        "game_winner": gwg[0] if gwg else None,
        "corrections": corrected,
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="minutes"),
    }


def build_recaps(games_out: dict, all_games: list[dict], seasons: list[SeasonData]) -> None:
    """Attach a `recap` to every completed game of ours (mutates games_out). Record and streak are
    as of that game, computed by walking each season chronologically."""
    our_names = set()
    for season in seasons:
        our_names |= set(season.our_team_name.values())
    by_season: dict[int, list[dict]] = defaultdict(list)
    for g in all_games:
        if g["is_final"] and g["home_final"] is not None:
            by_season[g["season_id"]].append(g)
    h2h: dict[str, dict] = defaultdict(lambda: {"w": 0, "l": 0, "t": 0})
    for sid in sorted(by_season):
        rec = {"w": 0, "l": 0, "otl": 0}
        streak = None
        for g in sorted(by_season[sid], key=lambda x: (x["iso_date"], x["game_id"])):
            us = g["home_final"] if g["is_home"] else g["away_final"]
            them = g["away_final"] if g["is_home"] else g["home_final"]
            r = "W" if us > them else "L" if us < them else "T"
            if r == "W":
                rec["w"] += 1
            elif r == "L" and g.get("decided_in"):
                rec["otl"] += 1
            else:
                rec["l" if r == "L" else "w"] += (1 if r == "L" else 0)
            h2h[g["opponent"]]["w" if r == "W" else "l" if r == "L" else "t"] += 1
            streak = (r, 1) if not streak or streak[0] != r else (r, streak[1] + 1)
            streak_txt = None
            if streak[1] >= 2:
                streak_txt = f"That's {streak[1]} {'wins' if r == 'W' else 'losses' if r == 'L' else 'ties'} in a row"
            box = games_out.get(str(g["game_id"]))
            if box is None:
                continue
            our_name = box["home_name"] if box["is_home"] else box["away_name"]
            recap = build_recap(box, our_name, dict(rec), dict(h2h[g["opponent"]]), streak_txt)
            if recap:
                box["recap"] = recap


# The keying table's population is "everyone who has dressed for us", which is NOT the same set as
# "skaters the league credits to a team in our division". The latter is what the players index
# holds, and it is quietly short: it drops goalies, it carries league-wide placeholder roster slots
# like "ALT Goalie", and it misses real skaters whose stats the league credits to another
# division's team, who therefore have no id of ours at all. The scoresheet roster is the only
# record of who actually dressed, so that is what this builds from.
PLACEHOLDER_TEAM_COUNT = 8  # a roster name on more teams than this in one season is a shared slot


def build_our_roster(seasons: list[SeasonData], franchises: dict, players_index: list[dict]) -> list[dict]:
    """Everyone who has dressed for us, from the scoresheet rosters, with a stable key for hand-
    keying their position.

    `key` is the player's league id when we can pin one down and `name:<Full Name>` when we cannot.
    Resolution is deliberately conservative: a few per cent of names in this league map to more
    than one player id, so a name is only resolved against players who have skated for US, where
    our 50-odd names are unique. A wrong id would attach a position to a stranger, which is worse
    than leaving the entry name-keyed.
    """
    our_names = {name for f in franchises.values() for t in f["team_ids"].values() for name in [t["name"]]}
    our_names |= {name for f in franchises.values() for name in f.get("aka", [])} | {f["name"] for f in franchises.values()}

    # A shared slot like "ALT Goalie" is one row on dozens of teams, so it is nobody's position to
    # set. The count has to come from the league-wide player tables, not from the box scores we
    # happen to hold: counted over our own games it is a function of how many seasons this
    # franchise is configured for, so dropping a season would take the count under the threshold
    # and put the placeholder back on the roster. The league tables put "ALT Goalie" on over a
    # hundred teams in a single season, which is the signal, and they do not move when our own
    # configuration does.
    teams_per_name: dict[str, set[str]] = defaultdict(set)
    for path in (sorted(LEAGUES_RAW_DIR.glob("*/*/level_*_players.json")) if LEAGUES_RAW_DIR.exists() else []):
        for row in _load_json(path, []) or []:
            if isinstance(row, dict) and row.get("name") and row.get("team"):
                teams_per_name[row["name"]].add(f'{path.parent.name}/{row["team"]}')
    rows: dict[str, dict] = {}
    seen_games: set[int] = set()
    for season in seasons:
        for page in season.division_team_pages.values():
            for g in page["games"]:
                # A division game is on both teams' schedule pages, so without this every box
                # score is read twice and every games-dressed count comes out doubled.
                if g["game_id"] in seen_games:
                    continue
                box = season.load_corrected_boxscore(g["game_id"])
                if not box:
                    continue
                seen_games.add(g["game_id"])
                for team, roster in (box.get("rosters") or {}).items():
                    if team not in our_names:
                        continue
                    for p in roster:
                        # Fold a known misspelling into the one spelling before counting, or the
                        # same person lands on the roster twice with their games divided up.
                        pname = canonical_name(p["name"])
                        r = rows.setdefault(pname, {
                            "name": pname, "numbers": set(), "games": 0,
                            "goalie_games": 0, "captain_games": 0, "last_date": "",
                        })
                        r["games"] += 1
                        if p.get("number") is not None:
                            r["numbers"].add(p["number"])
                        if p.get("position") == "G":
                            r["goalie_games"] += 1
                        elif p.get("position") == "C":
                            r["captain_games"] += 1
                        r["last_date"] = max(r["last_date"], g.get("iso_date") or "")

    # Only players who have skated for us are candidates for a name -> id match.
    by_name: dict[str, list[dict]] = defaultdict(list)
    for row in players_index:
        if set(row.get("teams") or []) & our_names:
            by_name[row["name"]].append(row)

    positions_raw = _load_json(POSITIONS_PATH, {})
    out = []
    for name, r in rows.items():
        if len(teams_per_name[name]) > PLACEHOLDER_TEAM_COUNT:
            continue  # shared roster slot, not a person
        hits = by_name.get(name, [])
        pid = hits[0]["player_id"] if len(hits) == 1 else None
        key = str(pid) if pid is not None else f"name:{name}"
        out.append({
            "key": key,
            "player_id": pid,
            "name": name,
            "numbers": sorted(r["numbers"]),
            "games": r["games"],
            # Whoever tended more than they skated is a goalie, and a goalie is neither F nor D --
            # the table shows the role instead of asking a question with no right answer.
            "is_goalie": r["goalie_games"] > r["games"] - r["goalie_games"],
            "captain": r["captain_games"] > 0,
            "in_index": pid is not None,
            "position": canonical_position(positions_raw, pid, name),
            "last_date": r["last_date"],
        })
    out.sort(key=lambda r: (r["is_goalie"], -r["games"], r["name"].lower()))
    return out


def build_data_health(seasons: list[SeasonData]) -> dict:
    """Division games whose scheduled date has passed but whose result never landed.

    A game stopped early -- a fight, an injury, a forfeit -- can sit unposted on the league site
    indefinitely, or get posted final with no score. Both cases are invisible everywhere else:
    build_division_recaps skips any game without a box score, and build_outlook treats `is_final`
    with no goals as not-final, so the game drops out of the standings while still counting as
    "remaining" in the projections. Nothing raises; the numbers are just quietly wrong. This is
    the one place that says so out loud.

    There is deliberately no cutoff on how old a flagged game can be. Across all four scraped
    seasons exactly one game has ever gone unposted, so there is no historical noise to suppress,
    and a result that never lands distorts the outlook permanently -- it keeps counting as a game
    remaining for both teams -- so it should stay visible until someone resolves it.

    STALE_AFTER_DAYS is 3 because the league is normally same-day: game 8818 (Sat Oct 3) was
    posted by Sunday morning. Three days leaves room for a slow weekend without crying wolf.
    """
    today = datetime.now(timezone.utc).date()
    stale: dict[int, dict] = {}
    for season in seasons:
        division_names = set(season.team_name_by_id.values())
        for page in season.division_team_pages.values():
            for g in page["games"]:
                iso = g.get("iso_date")
                if not iso:
                    continue
                try:
                    played = date.fromisoformat(iso)
                except (TypeError, ValueError):
                    continue
                days_late = (today - played).days
                if days_late <= STALE_AFTER_DAYS:
                    continue
                hg, ag = g.get("home_goals"), g.get("away_goals")
                if not g.get("is_final"):
                    state = "awaiting_result"
                elif hg is None or ag is None:
                    state = "final_without_score"
                elif season.load_corrected_boxscore(g["game_id"]) is None:
                    state = "final_without_boxscore"
                else:
                    continue
                # Both teams' schedule pages carry the same row; first one wins.
                stale.setdefault(g["game_id"], {
                    "game_id": g["game_id"], "season_id": season.season_id,
                    "season_label": season_label(season.season_id),
                    "iso_date": iso, "date": g.get("date"), "time": g.get("time"),
                    "days_late": days_late, "rink": g.get("rink"),
                    "home_name": g.get("home_name"), "away_name": g.get("away_name"),
                    "game_type": g.get("game_type"),
                    "in_division": g.get("home_name") in division_names and g.get("away_name") in division_names,
                    "state": state,
                })
    rows = sorted(stale.values(), key=lambda r: (r["iso_date"], r["game_id"]))
    return {"generated_at": datetime.now(timezone.utc).isoformat(timespec="minutes"),
            "stale_after_days": STALE_AFTER_DAYS, "stale_games": rows}


def build_division_recaps(seasons: list[SeasonData], outlook: dict) -> dict[int, dict]:
    """season_id -> {game_id: recap} for every completed division game with a box score, so the
    standings outlook and the scouting report can say what happened in games we weren't in. Written
    from the winner's side in a neutral voice; the box score of our own games keeps the first-person
    version. Record/streak lines come from the outlook's per-team schedules."""
    out: dict[int, dict] = {}
    for season in seasons:
        o = outlook.get(season.season_id)
        if not o:
            continue
        # per-team running record and streak as of each game, from the outlook schedules
        as_of: dict[tuple[str, int], tuple[dict, str | None]] = {}
        for t in o["teams"]:
            rec = {"w": 0, "l": 0, "otl": 0}
            streak = None
            for g in sorted((g for g in t["games"] if g["final"] and g["regular"]), key=lambda g: (g["iso_date"] or "", g["game_id"])):
                r = g["result"]
                if r == "W":
                    rec["w"] += 1
                elif r == "L" and g.get("decided_in"):
                    rec["otl"] += 1
                elif r == "L":
                    rec["l"] += 1
                streak = (r, 1) if not streak or streak[0] != r else (r, streak[1] + 1)
                txt = f"That's {streak[1]} {'wins' if r == 'W' else 'losses' if r == 'L' else 'ties'} in a row" if streak[1] >= 2 else None
                as_of[(t["name"], g["game_id"])] = (dict(rec), txt)
        recaps = {}
        seen = set()
        for t in o["teams"]:
            for g in t["games"]:
                gid = g["game_id"]
                if not g["final"] or not g["in_division"] or gid in seen:
                    continue
                seen.add(gid)
                box = season.load_corrected_boxscore(gid)
                if box is None:
                    continue
                hf, af = box.get("home_final"), box.get("away_final")
                if hf is None or af is None:
                    continue
                subject = box["home_name"] if hf >= af else box["away_name"]
                # Raw box scores carry no date/rink/OT flag -- those live on the schedule row.
                box = {**box, "date": g["date"], "rink": g.get("rink"), "decided_in": g.get("decided_in")}
                rec, streak = as_of.get((subject, gid), (None, None))
                recap = build_recap(box, subject, rec, None, streak, first_person=False)
                if recap:
                    recaps[str(gid)] = {**recap, "home": box["home_name"], "away": box["away_name"], "hf": hf, "af": af,
                                        "date": box.get("date"), "video": (box.get("video") or {}).get("url")}
        out[season.season_id] = recaps
    return out


def build_games(seasons: list[SeasonData]) -> tuple[dict, list[dict]]:
    """Returns (games_out, all_games): `games_out` is game_id -> full corrected box score, only for
    completed games with a box score (used for the per-game detail view). `all_games` is every game
    for our team across every season -- completed or not, with an inferred iso_date -- used for the
    condensed season-bucketed Games table and the calendar view, both of which need to show upcoming
    games too."""
    games_out = {}
    all_games: list[dict] = []
    game_videos = load_game_videos()

    for season in seasons:
        for team_id, page in season.our_team_pages.items():
            our_name = season.our_team_name.get(team_id)
            # iso_date was already assigned in SeasonData.__init__; sort by it here for true
            # chronological order (game_id is not reliable for that -- see assign_iso_dates).
            season_games = sorted(page["games"], key=lambda g: (g["iso_date"], g["game_id"]))
            for g in season_games:
                g["season_id"] = season.season_id

            for g in season_games:
                is_home = g["home_name"] == our_name
                opponent = g["away_name"] if is_home else g["home_name"]
                row = {
                    "game_id": g["game_id"], "season_id": season.season_id,
                    "season_label": season_label(season.season_id), "iso_date": g["iso_date"],
                    "date": g["date"], "time": g["time"], "rink": g["rink"], "game_type": g["game_type"],
                    "is_home": is_home, "opponent": opponent, "is_final": g["is_final"],
                    "home_name": g["home_name"], "away_name": g["away_name"],
                    "home_final": g["home_goals"], "away_final": g["away_goals"], "pims": None,
                    "decided_in": g.get("decided_in"),  # "OT" / "SO" when it went past regulation
                    "video": game_videos.get(g["game_id"]),
                }
                if g["is_final"] and g["has_boxscore"]:
                    box = season.load_corrected_boxscore(g["game_id"])
                    if box is not None:
                        row["pims"] = _our_side_pims(box, our_name)
                        # Jersey numbers two players share on this sheet, per team, so the box
                        # score can say "one of these two" rather than pick a name at random.
                        shared = {team: roster_index(roster)[1] for team, roster in box["rosters"].items()}
                        box["shared_numbers"] = {team: {str(n): names for n, names in sh.items()}
                                                 for team, sh in shared.items() if sh}
                        games_out[str(g["game_id"])] = {**row, **box}
                all_games.append(row)

    return games_out, all_games


RINK_TZ = ZoneInfo("America/New_York")  # every rink we play at (Baptist Health Iceplex) is in this tz
GAME_DURATION = timedelta(minutes=75)  # the league site never states an end time


def _ics_escape(text: str) -> str:
    return text.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\n", "\\n")


def _ics_fold(line: str) -> str:
    """RFC 5545 line folding: continuation lines start with a single space, max 75 octets/line."""
    encoded = line.encode("utf-8")
    if len(encoded) <= 75:
        return line
    out, chunk = [], b""
    for piece in re.findall(r".", line):
        candidate = chunk + piece.encode("utf-8")
        if len(candidate) > (75 if not out else 74):
            out.append(chunk)
            chunk = piece.encode("utf-8")
        else:
            chunk = candidate
    if chunk:
        out.append(chunk)
    return "\r\n ".join(c.decode("utf-8") for c in out)


def _game_start(iso_date: str, time_str: str) -> datetime | None:
    if not time_str:
        return None
    try:
        naive = datetime.strptime(f"{iso_date} {time_str}", "%Y-%m-%d %I:%M %p")
    except ValueError:
        return None
    return naive.replace(tzinfo=RINK_TZ)


def build_schedule_ics(all_games: list[dict], team_name: str) -> str:
    """Renders every game we have (past + upcoming, every season) as an .ics feed at
    data/derived/schedule.ics -> docs/data/schedule.ics. Point a bench-management app's calendar sync
    (e.g. BenchApp's Schedule > Add > Sync Schedule) at that published URL and it stays current on its
    own -- the daily refresh-data workflow rebuilds this file straight from the league site, so there's
    nothing to re-upload by hand when a game gets added, rescheduled, or its rink changes."""
    lines = [
        "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//mid-ice-crisis-stats//schedule//EN",
        "CALSCALE:GREGORIAN", f"X-WR-CALNAME:{_ics_escape(team_name)} Schedule",
    ]
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    for g in sorted(all_games, key=lambda g: (g["iso_date"], g["game_id"])):
        start = _game_start(g["iso_date"], g["time"])
        if start is None:
            continue
        start_utc, end_utc = start.astimezone(timezone.utc), (start + GAME_DURATION).astimezone(timezone.utc)
        summary = f"{team_name} {'vs' if g['is_home'] else '@'} {g['opponent']}"
        desc = [g["game_type"], g["season_label"]]
        if g["is_final"] and g["home_final"] is not None:
            desc.append(f"Final: {g['home_name']} {g['home_final']}-{g['away_final']} {g['away_name']}")
        lines += [
            "BEGIN:VEVENT",
            f"UID:game-{g['game_id']}@mid-ice-crisis-stats",
            f"DTSTAMP:{stamp}",
            f"DTSTART:{start_utc.strftime('%Y%m%dT%H%M%SZ')}",
            f"DTEND:{end_utc.strftime('%Y%m%dT%H%M%SZ')}",
            f"SUMMARY:{_ics_escape(summary)}",
            f"LOCATION:{_ics_escape(g['rink'] or '')}",
            f"DESCRIPTION:{_ics_escape(' | '.join(desc))}",
            "END:VEVENT",
        ]
    lines.append("END:VCALENDAR")
    return "\r\n".join(_ics_fold(l) for l in lines) + "\r\n"


def _save_text(path: Path, text: str) -> None:
    """Writes the file -- unless the only thing that would change is a DTSTAMP line.

    Same reason as _save_json: schedule.ics stamps every event with the build time, so it changed on
    every run even when the schedule had not, and that churn is what made overlapping jobs conflict.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        try:
            with open(path, encoding="utf-8", newline="") as f:
                old = f.read()
            strip = lambda t: [ln for ln in t.splitlines() if not ln.startswith("DTSTAMP:")]
            if strip(old) == strip(text):
                return
        except (OSError, UnicodeDecodeError):
            pass  # unreadable or half-written -- fall through and rewrite it
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)


def main() -> None:
    franchises = load_franchises()
    season_ids = discover_seasons()
    seasons = [SeasonData(sid, franchises) for sid in season_ids]
    seasons = [s for s in seasons if s.our_team_pages]  # drop seasons with nothing of ours

    division_logs = {s.season_id: collect_division_logs(s) for s in seasons}
    our_leaderboards, division_leaderboards = build_leaderboards(seasons, division_logs)
    team_pace = build_team_pace(seasons, division_logs)
    head_to_head = build_head_to_head(seasons)

    stamp_leaderboard_positions(our_leaderboards, division_leaderboards)

    _save_json(DERIVED / "team_summary.json", build_team_summary(seasons, franchises))
    _save_json(DERIVED / "player_leaderboards.json", our_leaderboards)
    _save_json(DERIVED / "division_leaderboards.json", division_leaderboards)
    _save_json(DERIVED / "head_to_head.json", head_to_head)
    _save_json(DERIVED / "schedule_heatmap.json", build_schedule_heatmap(seasons))
    _save_json(DERIVED / "league_outliers.json", build_league_outliers(seasons, division_leaderboards))
    _save_json(DERIVED / "team_pace.json", team_pace)
    league_ctx = LeagueContext(franchises)
    standings = build_standings(seasons, team_pace, league_ctx, franchises)
    _save_json(DERIVED / "standings.json", standings)
    outlook = build_outlook(seasons, league_ctx, franchises)
    _save_json(DERIVED / "outlook.json", outlook)
    _save_json(DERIVED / "playoffs.json", build_playoffs(seasons, standings, franchises))
    division_recaps = build_division_recaps(seasons, outlook)
    for sid, recaps in division_recaps.items():
        _save_json(DERIVED / "division_recaps" / f"{sid}.json", recaps)
    _save_json(DERIVED / "league_insights.json",
               build_league_insights(seasons, division_logs, division_leaderboards, team_pace))
    # Rink-local date, not UTC: the nightly run fires at 05:30 UTC, which is still the evening
    # before in Eastern, so a UTC "today" would window out the night's own games.
    today_local = datetime.now(RINK_TZ).date().isoformat()
    lowdown_data, lowdown_snapshot = build_league_lowdown(
        seasons, division_logs, outlook, standings, division_recaps, league_ctx, franchises,
        today_local)
    _save_json(DERIVED / "league_lowdown.json", lowdown_data)
    if lowdown_snapshot:
        # Outside data/derived on purpose: this is an input to next week's build, not output for
        # the page, and the docs sync mirrors derived only. Keyed by date, so a second build the
        # same day refreshes the day's snapshot rather than appending another.
        _save_json(LEAGUE_SNAPSHOTS_DIR / str(lowdown_snapshot["league_id"])
                   / str(lowdown_snapshot["season_id"]) / f"{today_local}.json", lowdown_snapshot)
    _save_json(DERIVED / "scouting_report.json",
               build_scouting_report(seasons, division_leaderboards, team_pace, head_to_head))
    health = build_data_health(seasons)
    _save_json(DERIVED / "data_health.json", health)
    _save_json(DERIVED / "meta.json", {"generated_at": datetime.now(timezone.utc).isoformat(timespec="minutes")},
               always=True)

    games, all_games = build_games(seasons)
    build_recaps(games, all_games, seasons)
    pm_games = build_plus_minus(seasons)["games"]
    for game_id, game in games.items():
        game["on_ice_tags"] = _load_json(ON_ICE_DIR / f"{game_id}.json", {}).get("goals", [])
        game["tag_coverage"] = pm_games.get(game_id)
    for game_id, game in games.items():
        _save_json(DERIVED / "games" / f"{game_id}.json", game)
    _save_json(DERIVED / "games_index.json", sorted(all_games, key=lambda g: (g["iso_date"], g["game_id"])))
    _save_json(DERIVED / "team_timeseries.json", build_team_timeseries(all_games))
    _save_json(DERIVED / "rink_events.json", build_rink_events())

    team_name = next(iter(franchises.values()))["name"] if franchises else "Team"
    _save_text(DERIVED / "schedule.ics", build_schedule_ics(all_games, team_name))

    profiles, players_index = build_player_spotlights(seasons, franchises, division_logs)
    # Prune profiles for players no longer in the index (a placeholder id, a scrape config change)
    # so docs/ doesn't accumulate orphaned files that nothing links to.
    players_dir = DERIVED / "players"
    if players_dir.exists():
        for stale in players_dir.glob("*.json"):
            if not stale.stem.isdigit() or int(stale.stem) not in profiles:
                stale.unlink()
    situational = build_situational(seasons)
    _save_json(DERIVED / "situational.json", {str(k): v for k, v in situational["teams"].items()})
    for pid, prof in profiles.items():
        _save_json(DERIVED / "players" / f"{pid}.json", prof)
    _save_json(DERIVED / "players_index.json", players_index)
    _save_json(DERIVED / "our_roster.json",
               build_our_roster(seasons, franchises, players_index))
    print(f"built {len(profiles)} player spotlights")

    for row in health["stale_games"]:
        print(f"STALE: game {row['game_id']} {row['iso_date']} {row['away_name']} @ {row['home_name']} "
              f"-- {row['state']}, {row['days_late']} days past schedule")
    print(f"built derived data for {len(seasons)} seasons, {len(games)} completed games, {len(all_games)} total")


if __name__ == "__main__":
    main()
