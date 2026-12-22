---
name: livebarn-youtube
description: Stitch downloaded LiveBarn 30-minute hockey segments into one game video, auto-detect the game start (cut warm-up) and end (keep the handshake line), encode at YouTube's recommended quality, and upload via the YouTube API. Use when the user mentions LiveBarn, stitching game clips, hockey game video for YouTube, or trimming warm-up/handshake.
---

# LiveBarn → YouTube

All work goes through one script: `node <skill dir>/scripts/livebarn.mjs <command>`.
The skill's home is the stats repo (`mid-ice-crisis-stats/.claude/skills/livebarn-youtube/`, so it is a project skill whenever the repo is the working directory); on the user's laptop `~/.claude/skills/livebarn-youtube` is a junction to that same folder, so either path works.
Define `$LB = "$HOME\.claude\skills\livebarn-youtube\scripts\livebarn.mjs"` and use `node $LB ...` in PowerShell.
Quote every path — game folders usually contain spaces.

## Workflow (follow in order)

1. **Check tooling**: `node $LB doctor`. If ffmpeg is MISSING, run
   `powershell -ExecutionPolicy Bypass -File "$HOME\.claude\skills\livebarn-youtube\scripts\setup.ps1"`
   (downloads a static ffmpeg into the skill's `bin/`, npm-installs `googleapis`). Tell the user it is a one-time ~90 MB download.

2. **Get the segments** — `node $LB fetch --game <id>` (or `--date YYYY-MM-DD` for one of ours). Any game id on the league site works — other divisions, the C3/C4 teams, opponents — it reads the scoresheet header for date/time/rink when the game is not in `data/derived/games_index.json`. Starts at :15/:45 get a 4th safety block (`--segments 3` to skip) — but **think before buying it**: LiveBarn download minutes are a capped monthly budget (1800/month on this user's plan) and a block is 30 of them. Three blocks were ample for a `:45` start on game 8846: the game ran 22:45→23:44 and the buzzer landed with **16 minutes of tape to spare**. The 4th block is only really earned by a **D1 stop-time** game on a `:15`/`:45` start, which runs ~82 min gate-to-gate (8818) against ~77 min for running-clock C3U. More importantly, **LiveBarn retains footage for days** — 8846 was downloaded three days after it was played — so the safety block never has to be bought up front. Download three, confirm the buzzer is in the last block, and only then buy a fourth. It maps the schedule's rink to the LiveBarn camera (`data/livebarn.json`: Rink 1 = South Rink, LiveBarn surface 3852; Rink 2 = North Rink, surface 3851), lists the three 30-minute windows (the block containing the scheduled time plus the next two), opens LiveBarn there, then watches `Downloads` and moves the segments into `~/Videos/LiveBarn/<date> <rink>` once they've finished (`--then detect` runs detection straight away). The user still clicks Download on each segment — LiveBarn has no public API, its sign-in is captcha-gated, and its terms forbid automated downloading, so **do not try to script the download itself or extract its auth secrets** (an investigation on 2026-09-19 confirmed this is the line). If a rink is missing from `data/livebarn.json`, add it (file_prefix = how LiveBarn names that camera's downloads). Filling in a rink's `surface_id` (the number in a `watch.livebarn.com/en/video/<id>/...` URL) makes `fetch` open the exact camera and time.
   If the user already has the files, just ask where they are.

3. **Identify the game**: `node $LB whichgame "<folder>"` — resolves the camera and block times from the LiveBarn filenames and matches them to the league schedule, so the game id comes from the tape rather than from memory. It also separates the panoramic from the auto-follow segments (same naming, timestamps within a second; told apart by width) and warns if both are in one folder. Everything downstream — the cut, the description, the anchors — must be read against this game's scoresheet.

4. **Probe**: `node $LB probe "<folder>"`. Segments are ordered by filename (natural sort — LiveBarn names carry the timestamp). Show the table; if the order looks wrong (files with odd names), pass the files explicitly in the right order instead of the folder.

5. **Detect the cut**: `node $LB detect "<folder>"`. Takes a few minutes (decodes all audio, then samples video motion around the horns).
   - It classifies loud tonal events as **horn** (100–1500 Hz, ≥0.6 s) or **whistle**. Proposed start = end of the first horn (end of warm-up), refined forward to the first sustained play if the ice visibly empties first. Proposed end = last horn + the handshake line, cut when motion on the ice collapses (60 s min, 5 min max after the horn; falls back to +3:00).
   - **Always show the user the horn list and the proposed start/end and ask them to confirm or adjust** before building. Point out any `note:` lines (e.g. too many horns → a goal horn or the next game's warm-up may have been picked as "last horn"; in that case pick the right horn from the list yourself and propose that).
   - **No usable audio** (about half of this user's games — the rink's north camera has an audio problem): the script says so. Then run `node $LB sheet "<folder>"` which writes `<segment>_sheet.png` next to each file (one thumbnail per minute, timestamp burned in, 6 per row) and ask the user for the start and end. Accept times as `H:MM:SS` on the stitched timeline or `N@MM:SS` (file number @ time within that file) — both are passed straight to `--start/--end`. Offer `--every 30` for finer sheets.
   - Even when audio works, `sheet` is a good way for the user to sanity-check a proposed cut.

5b. **VERIFY THE PROPOSED START AGAINST THE SCOREBOARD, NOT THE ICE.** This is the step whose absence
   cost a full rebuild on game 9693 (2026-12-13). `detect` proposed a start; the frame there showed a
   referee at the centre dot with two players squared up; that was accepted as the opening faceoff —
   and it was the faceoff **after the first goal**. The cut began 4:56 into the game and silently
   discarded a goal. A post-goal faceoff and an opening faceoff are *visually identical*: same dot,
   same referee, same two players. **No amount of looking at the ice can tell them apart.** The board
   can: it shows period, clock and score at once, and a game that has not started reads the full
   period length, frozen, at 0-0.

   So before building, pull one panoramic board frame at the proposed start (geometry in *Exact goal +
   penalty times* below) and confirm the clock is at or near the full period length with a 0-0 score.
   On 9693 the board read `14:00` frozen until 20:32:20 and `13:53` at 20:32:30 — the real puck drop
   was 20:32:23, five minutes before the proposed cut. One board sheet of the first block (`fps=1/60`)
   answers this in a single decode, and brackets every goal for the anchor work you will do anyway.

   `detect` cannot do this itself: it reads audio horns and ice motion, and at a rink whose PA fires 89
   horn-like events in one game (9693) the "warm-up horn" it locks onto may be anything. **Treat its
   proposed start as a hint and the scoreboard as the authority.** The same check guards the end, but
   the end is far more forgiving — a late end keeps dead ice, a late start destroys game action.

5c. **A LiveBarn download that aborted leaves a short stub and a real gap.** On 9693 the first
   auto-follow file was 3:17 instead of 30:00 and the feed resumed 13.767 s later, 40 seconds into
   period 1. Dropping the stub to avoid the seam also drops the opening faceoff, so that is no fix.
   What works, when the user would rather not spend LiveBarn minutes re-downloading the block, is a
   **black filler of exactly the gap length**, concatenated in order. Build it with `color=` and
   `anullsrc=` lavfi inputs, a `drawtext` caption saying the feed dropped, and encode it to match the
   sources *exactly* — resolution, fps, pix_fmt, h264 profile, and audio codec/rate/channels — or the
   concat demuxer rejects it.

   Name it so a **natural sort puts it between its neighbours** (`listInputs` always sorts by basename,
   even for explicitly listed files): e.g. `..._2026-12-13T203311.mp4` between `T202954` and `T203325`.

   The real payoff is not cosmetic. Because the filler is exactly the gap length, **wall-clock to
   master-time stays linear across the whole game**, so every anchor is just `wall - cut_start` with no
   piecewise correction. A jump cut would force a different offset either side of the seam.

6. **Build**: `node $LB build "<folder>" --start <T> --end <T>`. Output defaults to `<folder>\<folder name>_youtube.mp4`. Run it in the background (it is a full re-encode: with the default `libx264 -preset medium` on this i7-6700HQ expect roughly real-time to 1.5× real-time, i.e. 60–100 min for a 75-min game) and report when done. Options:
   - `--preset slow` — a bit better quality per bit, ~2× slower.
   - `--encoder nvenc` — GPU (GTX 960M), 3–5× faster but softer image; falls back to x264 automatically if NVENC fails. As of Sep 2026 it fails on this laptop ("Cannot load cuMemAllocAsync": the NVIDIA driver is too old for ffmpeg 9). Updating the GeForce driver should enable it; only worth it if the user asks for speed.
   - **1440p is the default.** `build` upscales to 2560×1440 unless you pass `--no-boost`.
     The source is 1080p so this adds no real detail, but YouTube gives ≥1440p uploads its
     VP9 / higher-bitrate ladder instead of AVC, and that is the single most effective fix for
     "the video looks blurry on YouTube" — the master is not sharper, the delivered stream is.
     Costs ~1.8× the encode time and ~1.7× the file size. Use `--no-boost` only when the extra
     hours matter more than the playback quality.
   - `--dry-run` prints the ffmpeg command without running it.
   - Encoding settings follow YouTube's upload recommendations: H.264 High, yuv420p, CRF 17 capped at 24 Mbps (40 Mbps with `--boost`), closed GOP of half the frame rate, 2 B-frames, source frame rate kept (CFR), AAC-LC 384 kbps 48 kHz, `faststart`. Sources below 1080p are upscaled with Lanczos + light unsharp.
   - If any segment lacks an audio track the output is built without audio (mixed audio/no-audio segments cannot be concatenated in sync). Tell the user.
   - **Always check the two stream durations before uploading — `build` now does it for you.** A truncated encode does not fail: on 2026-10-18 (game 9643, 4 segments) ffmpeg exited 0, printed `time=01:27:03`, and wrote 61726 of 156690 frames, leaving a master with **34:18 of video against 1:27:03 of audio**. The container reports the *longest* stream, so `format=duration` read a perfectly correct 5223 s and hid it; only `stream=duration` per stream showed the truth. The cause was the concat seam: `time=N/A` appeared from ~25:05 of output, which maps to the 1800 s boundary. Video PTS are now rebuilt from the frame index (`setpts=N/FRAME_RATE/TB`) exactly as the audio clock is rebuilt from the sample count, and `build` verifies video vs audio vs the requested cut and prints `THIS MASTER IS BROKEN` rather than a clean-looking summary. The input chain was never at fault — the same filter graph yields 156677 frames on its own.
   - **A segment is not always recorded at its nominal frame rate, and that silently shortens the video stream.** `r_frame_rate` says `30/1` on every LiveBarn file, but `avg_frame_rate` is what was actually captured. On 2026-12-13 (game 9693) segment 1 measured `3963500/132489` = **29.9157 fps** while segments 2 and 3 were 30. `setpts=N/FRAME_RATE/TB` stamps the Nth frame at N/30 regardless, so the 40,560 real frames of that segment were relabelled **3.9 s shorter than the wall-clock span they cover**. Result: video ran progressively ahead of audio through period 1 and stayed ~4 s out for the rest of the game — you would hear each whistle four seconds after seeing play stop. **Nothing was truncated**: all 140,207 frames were present, ffmpeg exited 0, and the only thing that caught it was the per-stream duration check (`video is 1:17:54, asked for 1:17:58`). The fix is in `build`: conform to the nominal rate *first* with `fps=<r_frame_rate>` so the `setpts` relabel afterwards is exact. `fps=` resamples against the real source timestamps, duplicating ~100 frames over 22 minutes, which is imperceptible. **This is deterministic — re-running an unpatched build reproduces it exactly, so never answer a 2–5 s mismatch by just re-running.** Verified on a 24-minute test spanning the bad segment and the seam: 43,200 frames / 1440.000 s, video and audio identical.
   - **Check the segment frame rates before a long encode**, since a 2-hour re-encode is the cost of finding out late: `ffprobe -v error -select_streams v:0 -show_entries stream=avg_frame_rate,r_frame_rate,nb_frames,duration -of default=nw=1 "<seg>"` on each file. Any `avg_frame_rate` that is not within ~0.01 of nominal means the old behaviour would have lost `span x (1 - avg/nominal)` seconds.   - **Audio is rebuilt from the sample count, not the container timestamps.** LiveBarn segments carry garbage audio PTS (thousands of repeated/backwards timestamps per file) while the samples are complete; trusting them makes AAC drop/repeat frames — the "choppy audio" the user used to fix with HandBrake. `build` uses `asetpts=N/SR/TB` + filter-graph trims and pins each segment's concat offset to its video length. Verified: output audio correlates 1.00 with the source with 0–3 ms lag across seams, no dup/drop frames.

7. **Upload** (user asked for this): `node $LB upload "<file>" --title "..." [--desc "..." | --desc-file notes.txt] [--tags a,b] [--privacy unlisted|private|public] [--playlist <id>|none] [--refresh]`.
   - The video is added to the team's game-film playlist by default (the id comes from `data/franchises.json`'s `youtube_playlist_id`); the dashboard only ever sees videos in that playlist. `--playlist none` opts out.
   - Ask for the title (and privacy, default `unlisted`) before uploading; don't invent a title.
   - First run needs `%LOCALAPPDATA%\livebarn-youtube\secrets\client_secret.json` (see setup below) and opens a browser for Google sign-in once; the token is cached next to it as `token.json`. Credentials deliberately live outside the skill/repo folder.
   - Print the `https://youtu.be/<id>` link back. YouTube's own processing of a 1080p/1440p upload takes a while — HD renditions appear some minutes after the upload finishes.
   - **Replacing a published video takes three API calls, and the script has none of them.**
     YouTube cannot swap a video's file, so a re-cut is always a NEW video and the old one has to
     be taken down by hand. `upload` has no `--replace` and there is no `delete` command: drive
     `youtube/v3` directly with the cached token in `%LOCALAPPDATA%\livebarn-youtube\secrets\token.json`,
     which already holds the full `youtube` scope (not just `youtube.upload`), refreshed with a
     plain POST to `oauth2.googleapis.com/token` -- no `googleapis` import needed. In order:
     1. `GET videos?part=snippet,status&id=<old>` and copy privacy + `categoryId` onto the new
        upload, so the replacement is not accidentally more public than what it replaces.
     2. Upload the new cut and **verify it is up and in the playlist before deleting anything.**
     3. `DELETE videos?id=<old>` (204 = gone, irreversible), then
        `DELETE playlistItems?id=<item>` -- **both**. Deleting a video leaves its playlist entry
        behind as a dead `Deleted video` row that nothing cleans up; that is where the stale
        tombstones in these playlists came from. Get the item id from
        `playlistItems?part=snippet&playlistId=<pl>&videoId=<old>` BEFORE the delete, since
        afterwards the row no longer names the video.
   - **A reel upload exits 1 and that is normal.** `upload` runs `link` as a post-step, which needs
     a `Game #<id>` marker in the description. A highlight reel deliberately has none -- the
     dashboard links the game *film*, not the reel -- so the reel prints
     `THE UPLOAD SUCCEEDED, BUT 1 FOLLOW-UP STEP(S) DID NOT` and returns a failing exit code every
     time. Read the log before believing a reel upload failed, and do not "fix" it by running
     `link` on a reel.

8. **Key the anchors — goals AND penalties.** `film`'s own timings are never published, so until
   this step runs the video has no `▶` stamps and no chapter list. The clock-freeze method in
   *Exact goal + penalty times* is the only procedure that has ever placed either accurately.
   - Goals have a UI (the box score's on-ice tag form). **Penalties have none at all** — they are
     hand-written into `by_penalty` in `data/film_anchors/<id>.json` and committed. That asymmetry
     is exactly why penalties get skipped: nothing prompts for them, and nothing reports them
     missing. `describe` prints a clean PENALTIES block with no `▶` on it and does not complain,
     so the omission is invisible in the output you are checking.
   - Do every penalty on the scoresheet, not a sample. `by_penalty: []` on a game that had
     penalties is an unfinished game, not a game that happens to have no penalty links.
   - **Two shortcuts, before probing anything.** A minor whose scoresheet END time equals a goal's
     time was killed by that goal, which both confirms the goal was a PP and bounds the search
     hard: the clock elapsed between the two is a FLOOR on the real time elapsed, never the
     answer, because the clock stops and video time does not. Subtract it from the goal's
     anchor to get the LATE edge of the window and probe backwards from there. For the rest,
     interpolate the stopped clock between the goal anchors in the same period to get a ±40 s
     window, and probe only that. On 9703 this turned five blind hunts into three narrow ones.
     An interpolated time picks the probe window; it is never written as an anchor.
   - Then `describe` → `update`. The all-or-nothing guard covers goals, so one mistimed goal
     anchor publishes nothing for the whole game.

9. **Highlights — this is part of the job, not an extra.** A game is not finished at `update`.
   The user wants the reel every time, so do not wait to be asked and do not ask whether they
   want one; the only things worth asking are the clip list and the title. Full detail in
   *Highlight reels, and the human approval step* below — this is the running order:

   a. **Measure the pano→master offset. Never infer it.** `pano_clock.py offset` cross-correlates
      the audio envelopes; trust only `STRONG` (peak/median > 20). Filename timestamps get both
      the size and the sign wrong. When the rink's audio is dead there is nothing to correlate:
      fall back to reading one clock value in both feeds and differencing them (±1 s, which the
      20 s lead-in absorbs). Write the arithmetic down — on game 9703 it was
      `master_t = pano_t - 336`, from `tape_t = pano_t + 7` and a cut starting at 5:43.
   b. **`chance_scan.py` on the panoramic feed**, with `--periods` given explicitly (the masks
      must not overlap) and `--us home|away` set correctly — `--us` defaults to `away` and
      silently inverts the whole analysis while still printing a plausible agreement line.
   c. **Build the review artifact and hand it over.** Anchored goals and penalties first, then
      the candidates in their own batch, labelled as candidates with the hit rate stated.
   d. **Wait for the user's decisions, then export and validate them.** Every kept row must
      satisfy `start <= anchor <= end`; resolve each violation with the user before cutting.
   e. **Cut with `highlights --clips`, verify per-stream, then upload with
      `--playlist none --no-link`** and a description carrying no `Game #` marker. Pick the
      reel's playlist explicitly — with no `Game #` token `upload` cannot route by franchise
      and will quietly drop the reel in the default playlist. `playlist-move.mjs` fixes one
      that landed wrong.

   The reel is a separate deliverable from the master: different video, different playlist, and
   it must never enter the game-film playlist (see *Keep the reel OUT of the game-film playlist*).

## Title + description from the stats repo (and re-syncing after corrections)

The team's stats live in `C:\Users\alban\code\mid-ice-crisis-stats` (see its README). Two commands turn that data into the video's text and keep it current:

- **Games that aren't in the dashboard data** (another division, the C3/C4 teams): `describe --game <id> --us "<Team Name>"` pulls the scoresheet from the league site via `scripts/boxscore_json.py` (needs the local Python) — scoring summary, penalties, game notes and notes.txt work; standings, +/- and leaders don't exist for it. These games get their own playlists: `playlist list`, `playlist create "<title>"`, then `upload --playlist <id>`. Existing: Globo Gym King Cobras C3U = `PLHaXYMurzneY`; each franchise's own playlist is in its repo's `data/franchises.json`. Don't `link`/`film` a game that is in no franchise's `games_index.json` — a dashboard only tracks its own division.
- **Skateful Dead is no longer one of these.** It has its own repo (`C:\Users\alban\code\skateful-dead-stats`), its own dashboard and its own playlist (`PLHXbcn4qN9w4`), so its games take the normal `describe` → `upload` → `link` → `film` path and route themselves — see *Which franchise, which dashboard* under *Linking the video to the dashboard*.
- `node $LB describe "<game folder>" --game <id>` (or `--date YYYY-MM-DD`; if two games that day it lists them and asks for `--game`). It `git pull`s the repo, then writes `youtube-title.txt` and `youtube-description.txt` into the game folder: scoring summary with running score (corrected goals marked `*`), penalties, standings context, GAME NOTES (only the rule-based insights that are true: multi-goal games, PP goal timing, GWG, ties, discipline vs season average, season series / all-time H2H), **+/- for this game when its goals are on-ice tagged** (same NHL rules as the repo: PP goals move nobody; coverage shown), season +/- totals, scoring leaders, site link, hashtags.
- `notes.txt` in the game folder is the hand-written narrative ("THE STORY"). It is inserted verbatim on every regeneration, so write the juicy stuff there, never into `youtube-description.txt` (that file is overwritten each time). Offer to draft `notes.txt` from the data, then let the user edit it.
- `youtube-title.txt` is generated once and then kept (the user may have tuned it); `--force-title` regenerates it.
- `node $LB update <videoId|url> --dir "<game folder>"` pushes the title + description to the existing video. **It is a full rewrite of the description, never an append.** `--dry-run` shows what would be sent; `--privacy public` can flip visibility at the same time. Costs ~50 quota units, so it can be run freely.

### Goal and penalty deep links (the ▶ stamps and the YouTube chapters)

`describe` puts a `▶ m:ss` on each goal line in SCORING SUMMARY and on each PENALTIES line, and emits a `CHAPTERS` block (`0:00 Puck drop`, then one ascending line per goal) that YouTube renders as a clickable chapter list on the scrubber.

- **Every published link is backdated 20 seconds** — `LEAD_IN_S` in the repo's `scripts/film_sync.py`. An anchor records the instant the puck crossed the line (that is what the tagging form asks for), but `video_t` is where playback *starts*, so the link opens on the play that produced the goal rather than on the celebration, and on the infraction rather than on the player already sitting in the box. The subtraction happens **once**, inside `film_sync.py`, and is already baked into `video_t` in `data/derived/film_sync.json`. `describe` reads `video_t` as-is and must never subtract again — doing so would double it to 40 s. (Verified on game 8786: raw anchor 162 s → published 142 s, exactly 20 s on all 8 goals and all 8 penalties.)
- **Only hand-keyed anchors (`method: "manual"`) are published.** The scoreboard analysis's own timings (`method: "estimate"`, backed off by `EST_LEAD_IN_S = 75` since a guess is coarse and the goal should still be ahead of the viewer) are deliberately excluded from the description: on game 8786 they were out by up to 67 s, and on 8750 one landed at 51:55 while the board still read 8:40 left in the period. They are good enough for the dashboard's ▶ button, not for a published chapter list.
- **Penalties are anchor-only and never estimated** — `film_sync.py` only watches the *score* digits, and a penalty does not move those, so no anchor means no link. (It is **not** true that nothing on the board changes: in a stop-time division the clock stops dead on a penalty and the penalty slot goes blank → `2:00`. That freeze is exactly what the clock-freeze procedure keys on. Verified on 2026-10-21: a tripping call held the clock at `9:40` for 44 s. An earlier version of this file claimed otherwise, generalising from a running-clock C3U game.)
- Anchors live in `data/film_anchors/<game_id>.json` (`by_goal` / `by_penalty`, keyed by team + period + the scoresheet's time), not written by `film`. **Goal** anchors have a UI: the box score's on-ice tag form takes a `mm:ss` video time, which opens a GitHub issue that `process-on-ice-issue.yml` turns into a `by_goal` entry. **Penalty** anchors have none — nothing writes `by_penalty`, so they are hand-edited into that JSON and committed. Both kinds of time are produced by the clock-freeze procedure in *Exact goal + penalty times* below, which is the only method that has ever placed a penalty accurately. As of Oct 2026 only 7 of 28 games have any anchors, and only 8786 and 9634 have penalty ones.
- **All-or-nothing guard**: read in scoresheet order the manual anchors must ascend, or *none* are published for that game (`trustedGoals` in `scripts/describe.mjs`). An empty chapter list on a game you know you tagged means one anchor is mistimed, not that the data is missing.
- Practical consequence for the order of work: `film` does **not** produce publishable links, so a fresh upload ships without chapters. Run build → upload → `link` → `film` → key the anchors on the box score → `describe` → `update`. `update` is a cheap (~50 unit) full rewrite, so re-running it once the anchors exist is the normal path, not a correction.

**After a stat correction or new +/- tags** (the repo's GitHub workflows commit those): run `describe` (pulls) then `update`. That is the whole loop. Use `--no-pull` only when offline.

Typical new-game flow: build → `describe --game <id>` → upload (`--title-file youtube-title.txt --desc-file youtube-description.txt`) → **`link <videoId>`** → **`film <videoId> <master.mp4>`** → `refresh --wait` → **key the anchors** (goals: the box score's on-ice tag form, with the video time in `mm:ss`; penalties: hand-edit `by_penalty` in `data/film_anchors/<id>.json`) — see *Exact goal + penalty times* for how the times are actually derived → `describe` again → `update` → `refresh`. The last four steps are what put the `▶` stamps and the YouTube chapter list into the description; skip them and the video is published without chapters, since `film`'s own timings are estimates and are never published (see *Goal and penalty deep links* above). Then the **highlights pass** (step 9): offset → `chance_scan` → review artifact → user's decisions → `highlights --clips` → upload off-playlist. A game is not done until the reel is out. The game id is in `data/derived/games_index.json` (`game_id`, `iso_date`); the video id comes back from `upload`. If you uploaded with a hand-written description instead, follow with `describe` → `update`, then `link`.

## Linking the video to the dashboard and timestamping the goals (laptop-side, since Sep 2026)

YouTube bot-blocks GitHub's runner: the nightly scrape gets an empty description for a new upload and `yt-dlp` can't download for film sync. The laptop is not blocked, so two commands hand the repo what the runner can't fetch, as data commits pushed straight to `main` (the same way the tag/correction workflows commit):

- **Both of these commit data and push it, and both refuse to run on anything but the default branch.** The refresh workflow only ever runs against `main`, so data pushed from a feature branch never reaches the dashboard — while the commit *and* the push both report success and nothing warns. On 2026-10-23 the film sync for game 8908 went to `lowdown-headline` purely because that branch was checked out, and it only surfaced by reading the refresh logs and noticing the mapping was still empty. `film` checks before it analyses, since that takes minutes. Override with `--any-branch`, or keep it local with `--no-push`.
- `node $LB link <videoId>` — reads the description (must contain `Game #<id>`, which `describe` writes) and duration via the Data API, writes `data/raw/youtube/<id>.json` + `data/raw/film/durations.json`, pushes. This is what makes the box score's ▶ button point at the video.
- `node $LB film <videoId> "<game folder>\<name>_youtube.mp4"` — runs the repo's `scripts/film_sync.py` on the local master (`--local-file`), i.e. the scoreboard analysis that estimates a video time for every goal (`method: "estimate"`, each backed off by `EST_LEAD_IN_S = 75`). Prints each goal's video time; commits `data/raw/film/<id>.json` + `data/derived/film_sync.json`; pushes. **Sanity-check the output**: goal times must be in game order and minutes apart — if the board was "seen" in fewer than ~20% of samples or the times are bunched together, the rink's scoreboard probably has no template yet: crop one into `data/film/templates/<rink>.png` with a `<rink>.json` giving `score_boxes` (fractions of the crop where the two red score digits sit) and `min_match`, then re-run. Existing: `seatgeek_rink`, `south_rink` (Baptist Health IcePlex). These estimates drive the dashboard's ▶ button only; they are **not** published as description links or chapters (see *Goal and penalty deep links* above) — that needs hand-keyed anchors from the clock-freeze procedure below.

  **`matched`, `total` and `order_matches_scoresheet` cannot see the failure that actually
  happens.** On game 9703 `film` reported `4/4 goals linked` and `order_matches_scoresheet: true`
  and was wrong on every goal — it put the 3rd-period `19.1` goal at 2145 s in a 4037 s master,
  29 minutes early, with 31 minutes of hockey still to come after it. The sequence was internally
  consistent (ascending, correctly spaced relative to each other) and absolutely misplaced, so
  every ordering check passed. The board was seen in 178/807 samples — 22%, just over the ~20%
  bar above, which is therefore not a safe floor.
  **So check the estimates against the clock, not against each other.** The cheapest test is the
  last goal: take its scoresheet time, which is a countdown, and confirm it sits that far from the
  end of the master. A goal at `19.1` belongs within a minute of the final horn; anywhere else and
  the whole set is shifted. Two frame grabs settle it — the ice at the claimed time versus the ice
  near the end. When the estimates are wrong the fix is not to re-run `film`: hand-key the anchors
  from the clock freezes, which is the only method that has ever placed a goal accurately here.
- Then `refresh --wait` publishes both. Needs Python 3.12 with `pip install -r requirements-film.txt` (python.org installer; `winget` is not on this laptop) — `film` finds it under `%LOCALAPPDATA%\Programs\Python`.

### Three silent failures, fixed 2026-12-13 — and the check that catches the next one

All three let the pipeline report success while a step had not happened. They were found on game
9090, whose film sync sat unpublished behind a green "Refresh finished".

- **`git add` is atomic on pathspec errors.** `git add -- a.json b.json` where `b.json` does not
  exist aborts and stages *nothing*, including `a.json`. `link` passed `durations.json`, which a
  repo need never have (the duration comes back `0` while YouTube is still processing, so it is
  never written), so the `youtube/<id>.json` beside it was never staged and the commit died with
  the misleading "nothing added to commit but untracked files present" — identically on every
  retry, because nothing about it is transient. Both commit sites now go through `gitAddPaths()`,
  which stages only what exists and throws if git still refuses.
- **`refresh --wait` watched the wrong run.** It slept 8 s and took the newest run, but GitHub
  often takes longer to register a `workflow_dispatch`, so it picked up the *previous*, already
  finished run; `gh run watch` returned instantly and it printed a clean success. It now records
  the newest run id *before* dispatching, polls up to 2 min for a genuinely new id, and warns if
  that run's `headSha` is not local HEAD. **This was the dangerous one** — it is the only failure
  of the three that produced no error text at all.
- **`upload`'s follow-up steps exit 0.** `link`, `describe`/`update` and `refresh` run after the
  bytes are on YouTube, so they must not fail the upload — but their warnings scroll past in a log
  hundreds of lines long. They are now collected and reprinted in a banner as the last thing on
  screen, and `upload` exits non-zero.

**Never trust a refresh's own success message. Verify the data landed:** the workflow's whole job
is to copy `data/derived/film_sync.json` into `docs/data/film_sync.json`, so compare them.

```sh
git pull -q
python -c "import json;a=json.load(open('data/derived/film_sync.json'));b=json.load(open('docs/data/film_sync.json'));g='9132';print(g in a, g in b)"
```

Both `True` means the dashboard ▶ buttons are genuinely live. `True False` means the refresh did
not land, whatever it printed — dispatch it by hand with `gh workflow run refresh-data.yml`.


## Linking the video to the dashboard (how the sync works, and `refresh`)

The dashboard never stores video ids by hand. Its nightly workflow (`.github/workflows/refresh-data.yml`, 12:30 AM Eastern) runs `scripts/scrape.py`, which

1. reads the **game-film playlist** page (`youtube_playlist_id` in `data/franchises.json`) -- a video not in that playlist is invisible to it;
2. fetches each new video's **description** once (cached in `data/raw/youtube/<video_id>.json`; never re-read) and takes the game id from the first `Game #<id>` it finds (`scripts/lib/youtube_client.py`, `GAME_ID_RE`);
3. writes `data/raw/youtube_videos.json` (`video_id` → `game_id`), which `build_site_data.py` uses for the ▶ film links and `film_sync.py` uses to find the goal timestamps (one ~10 min download+decode per new video, max 2 per run).

So the two things a video needs are: **in the playlist** (`upload` does this by default) and **`Game #<id>` in its description** (`describe` writes it on the first line -- do not delete it; if the user hand-writes a description, make sure it contains `Game #<id>`).

### Which franchise, which dashboard (two repos now)

There is more than one franchise, each with its own repo, playlist and GitHub Pages dashboard, and
this skill is checked into exactly one of them (mid-ice-crisis-stats). "Where the skill lives" is
therefore **not** the answer to "which dashboard does this video belong to", and getting it wrong
fails silently: the link lands in the other team's repo, pushes a game id that dashboard has never
heard of, and the description points at the wrong site.

**The game id is the routing key.** It is league-wide and unique, and a game appears in exactly one
franchise's `data/derived/games_index.json`, so `resolveRepo()` in `describe.mjs` maps game -> repo
(falling back to the playlist id, then `DEFAULT_REPO`). Everything else derives from that:

| What | Where it comes from |
|---|---|
| repo for the data commits | the repo whose `games_index.json` has the game |
| playlist to add the video to | that repo's `franchises.json` `youtube_playlist_id` |
| site link in the description | that repo's `git remote` -> `https://<owner>.github.io/<repo>/` |
| which workflow `refresh` fires | `gh` run with `cwd` = that repo |

Commands that route themselves: `upload` (reads `Game #<id>` out of the description **before** it
sends anything, and prints the franchise it resolved), `link` (from the game id in the live
description), `film`, `describe`, `fetch`, `refresh`. `whichgame` searches **every** franchise's
schedule and labels each match with the team, so the tape itself tells you which dashboard it is
for. `--repo <path>` still overrides everything.

Repos are discovered by scanning `C:\Users\alban\code\*` for a directory holding both
`data/derived/games_index.json` and `data/franchises.json`, so a third team needs no code change.
Never hardcode a site URL or a playlist id in these scripts again -- both are per-repo facts.

`node $LB refresh [--wait]` fires that workflow right away via `gh workflow run refresh-data.yml` (GitHub CLI must be logged in: `gh auth status`), so the video shows up on the dashboard within ~15 minutes instead of the next morning. `--wait` streams the run and reports when it finished. `upload --refresh` and `update --refresh` do the same as a final step. Since the description is cached after the first scrape, get `Game #<id>` right **before** the first refresh; if a video was scraped with a wrong/missing id, delete `data/raw/youtube/<video_id>.json` in the repo, commit, and refresh again.

## One-time YouTube API setup (tell the user if `doctor` shows client_secret.json MISSING)

1. console.cloud.google.com → create/select a project → **APIs & Services → Library → YouTube Data API v3 → Enable**.
2. **Google Auth Platform → Branding**: app name, support email, developer contact email, plus a home page URL and privacy policy URL (the stats site `https://albano-insights.github.io/mid-ice-crisis-stats/` works for both). Audience: External.
3. **Audience → Publish app** (unverified is fine). Do not rely on *Test users*: adding the owner's Gmail fails with "ineligible account", and Testing mode expires the login every 7 days.
4. **Credentials → Create credentials → OAuth client ID → Desktop app** → Download JSON.
5. Save it as `%LOCALAPPDATA%\livebarn-youtube\secrets\client_secret.json` (i.e. `C:\Users\<you>\AppData\Local\livebarn-youtube\secrets\`).
The first login shows "Google hasn't verified this app" → **Advanced → Go to LiveBarn Uploads** → allow. The token is cached afterwards. (Already done on this machine as of Sep 2026.)
The default quota (10,000 units/day) allows ~6 uploads per day (1,600 units each).


## Exact goal + penalty times: the clock-freeze method on the panoramic board

This is how every published `▶` link and chapter actually gets made. It is a **hand-run procedure
with model vision in the loop, not a script** — nothing in the repo automates it yet. It has been
done end to end once (game 9634, Skateful Dead, 4/4 goals and 10/10 penalties verified) and it is
the only method that has ever produced trustworthy penalty times. Read this before proposing
anything else; the obvious alternatives below have each been tried and have each failed.

**Why not the automatic path.** `film_sync.py` watches the *score* digits on the auto-follow master
and never reads the clock, because on that feed the camera pans and zooms, so the board matches at a
different scale every frame and the clock digits are ~14 px — unreadable. That produces phantom
score changes and timings out by up to 67 s. Those are the `method: "estimate"` entries, fine for
the dashboard's `~▶` button and never published to a description. A penalty never moves the *score*
digits, so the automatic path cannot place one at all, at any accuracy — but the **clock** does stop
for it, which is what the procedure below reads.

**Rink 2 (North / SeatGeek sheet) is now measured too.** Its board is a long horizontal strip on
the right-hand wall: full strip **`crop=430:115:3185:398`**, game clock alone **64x36 at 3300,428**
(in `pano_clock.py` as `seatgeek_rink`, selected with `--rink`). It is a different board from Rink
1's -- CRW / clock / FTC across one bar with shots-on-goal at each end -- so nothing about Rink 1's
geometry transfers. Measured on game 9040 (2026-11-19) and cross-checked against all 13 goals on
that scoresheet. `pano_clock.py` now refuses a rink name it has no geometry for rather than reading
the wrong patch of wall and returning plausible-looking darkness.

**Why the panoramic works.** The pano feed is 4080×1360 and the camera is *provably* static —
sampled across 24 minutes, horizontal and vertical offset were 0 px every time, alignment
confidence 0.98–1.00. So the board sits in identical pixels all game: one crop, no rescaling, no
re-matching. On the south rink pano the board is at **`crop=300:130:3170:330`** (w:h:x:y), and at
that size the clock, period, both scores and the penalty countdown are legible once scaled up ~1.3×.
Cache that strip once per segment and reading becomes nearly free.

> **The board is on the right-hand wall, under the "Baptist Health RINK" sign.** An earlier version
> of this file put it at `x=646, y=406, 145×52` (and a variant crop `330:210:595:375`). **That is the
> Panthers ad videoboard on the *opposite* wall**, which cycles through advertising all game and
> never shows a clock — on 2026-10-07 it was showing a "PAHL" promo at every sample, which reads as
> random wall art and wasted a chunk of the session. Verified correct on game 8846 across all three
> blocks. If a crop comes back showing ads or masonry, you are on the wrong wall — dump a full frame
> scaled to 1632×544 and find the board before sampling anything else.

**The fastest way to map a game is one tiled board sheet per 30-minute block**, then a fine sweep
only around each event:

```
ffmpeg -i <pano block>.mp4 -vf "fps=1/60,crop=300:130:3170:330,scale=400:173,\
drawtext=text='%{eif\:n\:d}':x=4:y=4:fontsize=30:fontcolor=yellow:box=1:boxcolor=black@0.8,tile=5x6" \
  -frames:v 1 sheet.png
```

That is 30 board readings per block in one image and one decode — enough to place the warm-up
countdown, the opening faceoff, every goal to ±30 s and the final buzzer. Then re-sample at 5 s
around each event to pin it. **Do not trust a coarse 60 s reading of a goal**: on 8846 a tile read as
"3:06, score 0-2" was actually 3:35 at 0-1, and the real freeze was 29 s later. Every anchor must come
off a 5 s sweep.

### Step 0 — resolve the game from the filenames, and read everything against that scoresheet

Every time below is only meaningful against the scoresheet of the game actually on the tape, so
establish which game that is **from the files themselves** before reading a single frame:

```
node $LB whichgame "<folder>"
```

LiveBarn names each download `<venue>_<surface>_<YYYY-MM-DD>T<HHMMSS>.mp4`, which carries the camera
and the block's real start (a few seconds before the half hour — `22:29:56` is the `22:30` block).
`data/livebarn.json` maps that camera back to the schedule's rink name, so camera + block times are
enough to find the game in `data/derived/games_index.json`: the first downloaded block is the one
containing the scheduled start, so a real match starts inside it. Verified against three games on
disk — 9/26 → 8786, 9/17 → 8750 (correctly rolling past midnight), 9/03 → 8627 (a 9:15 PM start
inside the 21:00 block).

Then take the goal and penalty times — period and clock — from **that** game's scoresheet, and treat
them as the targets the clock-freeze search has to hit. Do not work from a recollection of the game.

- **A game that isn't ours** (another division, the C3/C4 teams) is not in `games_index.json`, so
  `whichgame` says so rather than guessing. Its id is only on the league site; pass `--game <id>` and
  confirm the scoresheet header's date/time/rink against the block times `whichgame` printed. That is
  the case for game 9634, the one this whole procedure was proven on.
- **Never tell the feeds apart by filename.** A block's panoramic and auto-follow downloads are named
  the same way and their timestamps are at best a second apart: on 2026-09-27 they were identical
  (`T215956` for both), while on 2026-10-03 the panoramic arrived a second earlier (`T205954` against
  `T205955`). Size is no guide either — the panoramic was the *smaller* file on 9/27 (789 MB vs 880 MB)
  and the *larger* one on 10/03 (923 MB vs 789 MB). `whichgame` classifies by **width** (≥3000 px is
  panoramic), the only stable signal. When the names do collide the browser renames the second
  `" (1)"`, which breaks the natural sort `probe`/`build` depend on and leaves a file whose block
  cannot be parsed.
  Keep the panoramic in its own `<date> <rink> pano` folder; `whichgame` warns when it sees both.
  **Rename the `" (1)"` file as you move it.** When a block's two feeds collide in Downloads the
  browser suffixes the second, and that suffix survives into the game folder and breaks the natural
  sort `probe`/`build` depend on. On 9040 the `" (1)"` file was the AUTO-FOLLOW 23:30 block, not the
  pano -- download order decides which one gets suffixed, so classify by width and then rename to
  the clean LiveBarn name. Three of the six files for that game needed this check.


### Always confirm the proposed cut against the board — `detect` gets it wrong at this rink

At Baptist Health IcePlex South Rink the **buzzer is not reliably picked up by the audio
classifier**, so `detect`'s proposal can be confidently wrong in both directions. On game 8818
(2026-10-03) it produced no `horn` event for either the warm-up-end buzzer or the final buzzer, and
so:

- it took the **first goal horn** (0:17:21) for the warm-up horn and proposed a start of 0:18:26 —
  **5:49 late, cutting off the opening minutes and the game's first goal**;
- it took a **post-game horn** (1:22:37, after the board had already reverted to the time of day) for
  the final horn and proposed an end of 1:24:19, about 50 s of empty ice.

The tell is in the event list: between the whistles at 0:09:12 and the horn at 0:17:21 there was no
horn at all, yet whistles mean play has started. **Whistles before the "first horn" mean the horn is
not the warm-up horn.** Read the panoramic board rather than arguing with the audio.

Reading the board settled it in a few frames (crop `300:130:3170:330` on the 4080×1360 south-rink
pano): faceoff **0:15:31**, final buzzer **≈1:21:27**, handshake done by **1:23:00**. Cut used:
`--start 0:15:20 --end 1:23:10`.

**It happened again, worse, on game 8846 (2026-10-07).** `detect` proposed `--start 0:20:12 --end
1:30:00`, i.e. it ran the cut to the literal end of the tape, **12½ minutes past the final buzzer**.
It had locked onto a cluster of **low-frequency horns (188–336 Hz) at 1:25:35–1:27:19 belonging to
the next game's warm-up**, and reported `Could not see the ice empty; end = final horn + 3:00`. The
board put the real buzzer at **1:14:08**. Two tells worth internalising:

- **A "could not see the ice empty" note plus a proposed end at or near the tape end is a failure,
  not a cut.** Check the board before believing it.
- **The next game's warm-up horns are much lower in pitch than the game buzzer** — 188–336 Hz against
  641–797 Hz for the real horns in the same game. When the horn list ends in a tight cluster of
  sub-400 Hz events, those are the next game, not yours.
- The cheapest confirmation of all: the board **reverts to time of day and date** (`11:45 OCT 7TH
  WEDNESDAY`) within a minute of the buzzer. One board sheet of the last block shows exactly where
  the game stopped being a game.

**Board states that are easy to misread:**

- **Before the game** the board runs a **warm-up countdown** — seconds with tenths (`40.7`) and *no*
  period label. It is not a game clock.
- **Between the countdown and the opening faceoff** the board shows the period clock **parked at its
  full value with the period label already lit** (`14:00  1ST`). A stopped clock is not a started
  game: on 8818 it read `14:00 1ST` from 12:50 through 15:00 while the teams were still lining up.
  Two identical readings a minute apart mean the clock is stopped, which is the single cheapest
  check available.
- **After the final buzzer** the board reverts to the **time of day and date** (`Saturday Oct 3rd
  10:22`), which reads like a clock and is not one.

**Periods in this league are 14:00, not 15:00.** Verified twice on 8818 — the board parks at `14:00
1ST` before the opening faceoff and at `14:00 2ND` at the start of the second. Note that
`scripts/film_sync.py` hard-codes `PERIOD_LEN_S = 15 * 60`, so its `_elapsed_s` and the learned clock
model are skewed for every game here; that only affects `estimate` timings, which are never
published, but it should be fixed before anyone trusts an estimate.

### When the rink's audio is dead -- Rink 2, and it breaks three things at once

The North Rink camera's microphone is effectively dead: on game 9040 both feeds measured mean
-67 dB, peak 104/32768, **identical to three decimal places on both feeds**, which is a shared noise
floor and not a quiet arena. Identical RMS across the two feeds is the tell; check it before
trusting anything audio-derived. That single fault disables three separate tools:

- **`detect`** has nothing to classify. Go straight to the board; do not argue with its proposal.
- **`pano_clock.py offset`** returns WEAK (4.9x peak/median against a >20 threshold). Its number
  may still be right -- see below -- but the script's own verdict cannot bless it.
- **`pano_clock.py check`** cannot score anchors against whistles, so the independent
  cross-check at the end of the procedure is simply unavailable. Say so rather than implying the
  anchors were verified that way.

**Two ways to recover the offset without usable audio**, both used on 9040 and agreeing:

1. **Run the correlation anyway, with several features, and look for agreement rather than
   strength.** Envelope, high-frequency (`|diff|` within each window) and variance all returned the
   SAME -6.27 s lag. One weak peak proves nothing; three different transforms of the signal landing
   on the same centisecond is not luck.
2. **Read the board in the AUTO-FOLLOW feed.** This is the strong one and it is easy to forget the
   board is ever visible there. When the camera happens to face the board wall, the clock is
   perfectly legible in the 1920x1080 feed -- on 9040 at file2 t=586..600 it ticks
   `4:31, 4:30, 4:29, 4:28, 4:27, 4:26, 4:25` and then freezes on the goal, with the score still
   reading 2-8 because the operator had not flipped it yet. That gives the same event's time on
   BOTH timelines directly: auto reached 4:25 at file2 t=591.5 (auto_t 2389.5), pano at 2384, so the
   offset is bracketed to 5.0-7.0 s. Look for a stoppage with the camera pointed at the board; a
   freeze is ideal because the digits hold still for several seconds.

**The filenames were wrong about the sign for the THIRD recorded time** (after 2026-09-27 and
2026-10-07). Pano `T225954` against auto-follow `T225956` implies the pano leads by 2 s; it in fact
trails by 6.27 s, a 8 s error in the wrong direction. Treat the filename delta as having no
information content whatsoever, including its sign.

### Step 1 — measure the offset between the two feeds (never infer it)

Times are read on the pano but must land on the auto-follow master's timeline.

- **Do not trust the filenames.** On 2026-09-27 both feeds were named `T215956`, implying a zero
  offset; the true offset was **5.88 s**, the pano running ahead. Assuming zero would have put every
  link ~6 s late — opening on the celebration instead of the shot, and subtle enough to ship
  unnoticed. (On the Sep 19 games the filenames differed by 2 s, so they are not merely imprecise.)
  **The filenames can even get the *sign* wrong.** On 2026-10-07 the pano was named `T222953` and the
  auto-follow `T222958`, implying the pano led by 5 s; measurement said the pano started **7.02 s
  after** the auto-follow (r = 0.977, neighbouring lags falling to 0.68). That is a 12 s error in the
  wrong direction — enough to put every published link on the wrong side of the play. Measure every
  time; never reason from the names, not even for the sign.
- **A usable envelope correlation needs no scipy.** 180 s of mono 8 kHz audio from each feed, a
  100 Hz absolute-value energy envelope, z-scored, FFT cross-correlated, restricted to ±30 s, gives a
  peak sharp enough to read to the centisecond. Python 3.12 with numpy alone is enough
  (`%LOCALAPPDATA%\Programs\Python\Python312`).
- **Use audio cross-correlation**, not motion. Motion was the wrong tool and said so: r = 0.24, no
  peak, because the auto-follow camera's frame differences track the camera, not the play. Audio
  gave r = 0.987, with the five loudest events landing 5.88 s apart to the centisecond.
- Then, with `cut_start` the `--start` used for `build` and `pano_lead` the measured amount the pano
  runs ahead:

  ```
  t_master = t_pano − (cut_start − pano_lead)
  ```

  Worked example, game 9634: `1005 − 5.88` → `t_master = t_pano − 999.12`.

- **Better: correlate the master against the pano directly and skip both terms.**

  ```
  python scripts/pano_clock.py offset "<game folder>\<name>_youtube.mp4" "<pano folder>\*.mp4"
  ```

  This correlates the finished master's audio against all pano blocks at once and prints
  `master_t = PANO_T − K` in a single number, where `PANO_T` is seconds from the start of pano
  block 1 (`block_index*1800 + time_in_file`). It needs neither the feed offset nor the `--start`
  you cut with, so the two things most often misremembered drop out of the arithmetic entirely.
  It prints `STRONG` or `WEAK`; trust it only on `STRONG`. Game 8908 measured `K = 1322.69` at
  102× the median correlation, and the independently-found `9:40` penalty landed on it exactly.

### Step 2 — find each event by where the clock freezes

**Check which clock the division runs before assuming anything.** The two are not the same and the
method differs:

- **D1 (Mid Ice Crisis) plays stop time** — the clock stops on every whistle, so both goals *and*
  penalties show up as a freeze at the scoresheet value. Periods are 14:00.
- **…but D1 switches to a running clock once the game is out of hand.** On game 8908 (2026-10-21,
  won 8–1) periods 1 and 2 were full stop time with clean freezes for every event, and then the
  **third period ran continuously** — the clock went 4:18 → 3:26 → 56.0 at exactly 1 s per 1 s of
  video with no stoppage anywhere, straight through the 3:55 goal. So a period with no freezes is
  not a broken search; check the score first. On a running clock, read the goal time **off the
  running clock directly** — that is exact rather than approximate, since the board time at the
  goal is the goal time. Confirm the 1:1 rate against two readings minutes apart before trusting it.
  Confirmed again on game 9040 (2026-11-19, lost 2-11): periods 1 and 2 were stop time at a rate
  of about 0.7, every goal freezing cleanly at the scoresheet value, and then the **third period ran
  dead 1:1** -- 100 s of clock per 100 s of video across six consecutive samples, straight through a
  roughing major at 9:47 that did not stop it for even a second. On a running clock a penalty leaves
  no trace at all, so read it off the clock directly; the board time IS the event time, which is
  exact rather than approximate.
- **C3 Upper (Globo Gym) plays a largely running clock** — verified on game 8846 at exactly 1 s of
  clock per 1 s of video across all three periods. It stops **only for goals**, not for penalties.
  Periods are also 14:00.
- **C4 (Skateful Dead) plays full stop time** -- verified on game 8990 (2026-11-08), where period 1
  took 1475 s of video for 840 s of clock (a rate of 0.57) and every one of the 19 goals and
  penalties showed a clean freeze at the scoresheet value. So C4 behaves like D1, not like the C3U
  game above: do not generalise a division's clock from the one next to it on the ladder. Periods
  are 14:00 here too. The longest freeze was 7+ minutes at 2nd 11:42 while a fighting major, a
  kicking call and a game ejection were sorted out -- a freeze that long is an ejection being
  written up, not a broken search.

So on a running-clock game a **goal** is still a freeze (and the score digits flip 5–15 s later —
on 8846 the gap ran 5 s to 11 s), but a **penalty** never freezes anything. Read a penalty off the
running clock instead, and cross-check it against the **penalty countdown**, which ticks down in
lockstep with the game clock and is the single best confirmation available: on 8846 the board read
`9:54` with `28  1:47` left, and 2:00 − 1:47 = 13 s back up the clock gives 10:07, the scoresheet
time to the second. The countdown also tells you when a goal was *not* on the power play — Arroyo's
minor expired at 8:07 and the goal landed at 8:06, one second after, correctly unmarked `PP`.

**Use `pano_clock.py probe`, and work coarse → fine.** It renders the clock at any list of `PANO_T`
values as one labelled montage to read by eye, so a whole game is a handful of passes instead of one
seek per event:

```
python scripts/pano_clock.py probe --dir "<pano folder>" probe1.png range 1322 5032 100
python scripts/pano_clock.py probe --dir "<pano folder>" probeA.png 2005 2008 2011 ...
```

1. **One coarse sweep over the whole game** at ~100 s spacing (≈38 probes) gives the clock curve and
   the period boundaries. Read only the bright samples; ignore the dim ones rather than guessing.
2. **Predict each event** from the local rate. Between two readings the clock advances 1 s per 1 s of
   video *minus* stoppage time, so a local rate of ~0.6–0.8 is normal in a stop-time period. Predict,
   then probe ±25 s around the prediction at 3–5 s spacing.
3. **The onset is what you want**, not the middle of the freeze: the first sample showing the target
   value. If the sample before it shows a value N seconds higher, the clock reached the target N
   seconds after that sample, because a running clock ticks 1:1.
4. **Probes can be non-contiguous**, so batch several events into one montage (~50 probes reads
   comfortably at 4 columns). Four or five passes covered all 13 events on game 8908.

Under 1:00 the clock shows `SS.S` tenths, which still freezes — `53.6` held for 20+ s on 8908.

**Do not try to automate the read.** Differencing the board to detect "frozen" fails three
independent ways, all measured and all documented at the top of `scripts/pano_clock.py`. The short
version: the strip mixes the LED panel with the static building so no normalisation fits both; codec
noise swamps the handful of pixels a digit occupies; and the panel beats against the exposure so the
digits go black for seconds at a time. A known 44 s freeze scored as *more* changed than live play.
`probe` keeps the brightest of 26 frames per sample, which is what makes the dark stretches readable.

Sampling is coarser than a second, so interpolate from how much clock elapsed across the gap:

- Klein, 2nd 5:54 — clock ran 6:41→5:59 across pano 3150–3192, then froze at 5:54 by 3198: 5 s of
  clock across 6 s of video, so the freeze was ~1 s early → pano ≈3197 → **master 2198** ✓
- the 2:10 double minor — 2:14 at pano 3516, 2:10 at 3522: 4 s of clock across 6 s of video → pano
  ≈3520 → **master 2521** ✓

### Step 3 — verify every time against the master, and weight the evidence correctly

Pull the frame at the computed `t_master` and confirm. The strongest confirmation available is the
board being readable *in the master itself*: on game 9634's third goal it read Bandits 1, Skateful 0
with 17.0 left in the 1st — exactly the clock predicted from the pano, with players clustered at the
net and spectators' arms up.

**The clock freeze is the reliable signal; what the play looks like is corroboration at best.** One
penalty (Kagan, 1st 4:46) was nearly discarded because the frame "looked like live play" — that read
was simply wrong, since at the instant of a whistle players are still spread out mid-stride. Do not
treat a visual impression as evidence against a clean clock freeze.

### Step 4 — write the anchors

Write every confirmed time into `data/film_anchors/<game_id>.json` as `by_goal` / `by_penalty`
entries, keyed by team + period + the scoresheet's time, with `video_t` in **master seconds**:

```json
"by_goal":    [{ "team": "away", "period": "1", "time": "13:25", "video_t": 63 }],
"by_penalty": [{ "team": "home", "period": "2", "time": "5:54",  "video_t": 2198 }]
```

`video_t` is the instant of the event — `film_sync.py` subtracts `LEAD_IN_S = 20` itself, so do
**not** pre-subtract. These become `method: "manual"`, the only kind `describe` publishes. Then
`describe` → `update`. League-site games (outside our division) read film data too since `dec267b`.

**Then check the anchors against a signal that had no part in making them:**

```
python scripts/pano_clock.py check "<game folder>\<name>_youtube.mp4" data/film_anchors/<id>.json
```

Every anchor is a stoppage, so a whistle should be audible in the **master's own audio** within a
few seconds of it. That is independent of the board, the offset and the digit reading, so a bad `K`
or a misread digit shows up as anchors with no whistle. It also checks the ascending order the
all-or-nothing guard needs. On game 8908, 12/13 landed on a whistle; the one miss (`6:11`) had a
clean 60 s clock freeze behind it, so it was kept — **the clock freeze is the evidence, the whistle
is corroboration.** Treat a sweep where *many* anchors miss as a broken offset, not bad luck.

**A penalty anchor has no UI at all**, so this procedure is the only way penalty links ever get made.

**None of this waits for the upload.** Anchors are master-timeline seconds, derived entirely from
the pano board and the local master; only the final `film_sync.json` entry needs a video id. So key
the anchors while the upload runs, then `describe` → `update` afterwards. `update` is a cheap (~50
unit) full rewrite, so re-running it once the video exists is the normal path, not a correction.

## Deriving our own auto-pan from the panoramic feed (`scripts/pano_autopan.py`)

LiveBarn bills download minutes **per feed**, so publishing a game today costs two buys
(auto-follow + panoramic) = 180 min against a 1800 min/month cap. `scripts/pano_autopan.py`
renders a broadcast-style 1080p pan **out of the panoramic feed alone**, so one 90-min buy
covers both the published video and the scoreboard/anchor work.

```
python scripts/pano_autopan.py "<pano segment>.mp4" --start <s> --dur <s> --out out.mp4
```

Validated against LiveBarn's own auto-follow on game 8846: the derived pan is tighter
(players noticeably larger, jersey numbers legible), geometrically straighter, and level.

**How it frames.** Track play by background subtraction inside an auto-derived ice mask, then
frame on the **goalie-excluded** skater span -- drop the outermost blob at each end. That one
choice is what makes everything else work:

| framing target | median span | what it costs |
|---|---|---|
| all players | 81.6 deg | forces ~95 deg fov, no better than LiveBarn |
| p5..p95 | 53.0 deg | still too wide |
| **drop the goalie each end** | **40.0 deg** | camera lives near 60 deg -> 99.9% of skaters in frame |

Geometric crease zones were tried for goalie detection and failed (occupancy peaks only
0.38 / 0.25, and a deep forechecker stands where a goalie stands). Dropping the outermost blob
is cruder and far more robust.

**The ice mask must exclude the seats, and brightness alone does not.** The near glass is
transparent, so bright ice shows through it and joins the ice region to the bright walkway
behind it and then to the first rows of seating -- spectators then register as skaters. Measured
on game 9643: one frame carried 26 "players", five of them sitting in the stands, which
stretched the span to 83.1 deg and put the tracked centre at -3.6 deg (centre ice) while play
was in fact in the left end. So the camera framed the whole rink AND the zone bias never fired,
because |centre| never approached ZONE_KNEE. Both complaints -- "too wide" and "not enough bias
for the end play" -- were this one bug. Fixed by requiring ice to be bright AND smooth (seating,
railings and people are textured), using that only to find the BOUNDARY, which is smooth in x so
narrow downward spikes are glass leaks that a wide median removes, then filling solid between the
smoothed top and bottom -- a texture mask used directly carves holes at the centre-ice logo and
the painted lines, where a player would go undetected. Same frame after: 15 blobs, span 23.4 deg,
centre -32.6 deg.

**The span figures in the table above were measured with the leaking mask and are inflated.** The
choice they justify still stands -- dropping the outermost blob at each end is what keeps the
camera tight -- but do not treat 40.0 deg as the reference span. With the mask corrected, game
9643 ran medians of 22-33 deg over five sampled windows, p90 32-56, and 12-14 tracked blobs per
frame, which is the physical count (10 skaters, 2 goalies, 2-3 officials). FOV_MIN = 48 was fitted
against the inflated spans. It still breathes at roughly the documented rate on four of those five
windows (58 deg/min travel, 6.0 reversals/min against the 64 / 7.7 reference), but it now sits at
its tightest 31% of the time; FOV_MIN 44 halves that to 17%, 40 cuts it to 8%. Not changed yet --
tightening the floor trades breathing against skaters leaving frame, and that needs eyes on a
render, not a statistic.

**Two motion rules, do not confuse them.** Choppy zoom is a BUG -- it came from caching
sampling maps quantised to 0.25 deg of fov, so the zoom held ~20 frames then jumped 3.2 px.
Build the map exactly every frame. Zoom *breathing* is WANTED: do not suppress it, and use no
deadband (a deadband causes stick-slip, which reads as choppy even with exact maps).

**Calibration is PER RINK and the script refuses to run without it.** `ih_fov`, `rig_tilt`,
`roll` and the ice-edge elevations all describe how one specific camera is mounted; borrowing
another rink's numbers yields a silently tilted, bowed video. **Only South Rink (Rink 1) is
calibrated.** North Rink (Rink 2) must be calibrated before this can be used there -- the
procedure is in the `CALIBRATION` block at the top of the script.

**The tilt lesson, because it cost three attempts.** The pano camera is mounted angled DOWN
(~12 deg at South Rink), so the panorama's rows are not lines of true elevation. Panning by
adding to the panorama yaw rotates about that tilted axis and the horizon rocks ~0.22 deg per
degree of pan. A roll constant cannot fix it, because the error is a *function* of pan --
measuring tilt only at pan 0 reports 0.16 deg and looks solved while the real swing is 7.7 deg.
Compose the rotations instead: Rx(pitch), Ry(pan) **about the true vertical**, Rx(rig_tilt).
Diagnostic: near and far boards tilting the SAME way is an orientation error and is
correctable; tilting OPPOSITE ways is perspective convergence and is correct, leave it alone.

**Proven on a full game as of 2026-10-22** (game 9643, 1:27:35 including a shootout and the
handshake), but read *Tuning it* below before rendering one: the first attempt at that game had
to be thrown away and re-rendered, which is 3h44m each time on this laptop.

## Tuning the auto-pan, and the three traps

**A SHORT RENDER IS NOT A SAMPLE OF A LONG ONE.** The background model, the ice mask, the goalie
anchors (percentiles over the tracked window) and the path smoothing are all derived from
whatever range is tracked. Render 30 s on its own and you get a *different camera* than the same
30 s inside a 30-minute chunk -- same code, different inputs. A 60 s sample of game 9643 came out
visibly tighter than the full chunk and was used to approve settings; the full render then did
not match it. Use `--dump-track` once per chunk and `--use-track` with `--clip-start/--clip-dur`
for every comparison after that. Tracking does not depend on any framing constant, so one track
serves every variant, and clips then cost ~90 s each instead of hours.

**SWEEP A CONSTANT BEFORE YOU RENDER IT.** The path maths is pure arithmetic over the cached
track, so the effect of a constant can be computed in seconds. Do that first and only render
what the sweep says will move. Two cases from 9643 that justify the habit:
- A `FOV_MIN` sweep predicted 58.3 deg/min of zoom travel and 6.0 reversals/min; the real
  renders came in at 56.0-56.2 and 6.3-6.7. Within ~5%, for free.
- A `zone_gain` A/B was rendered *without* sweeping first and produced byte-identical files,
  because the pan was already saturated (below). Twelve renders, two of them wasted.

**`zone_gain` IS INERT WHILE THE PAN IS SATURATED.** The bias drives `pan_t` toward the
defending goalie, but `pan` is then clipped to `PAN_LIMIT`. On 9643 at `PAN_LIMIT = 34` the pan
sat on its limit 31% of the time at gain 0.60 and 54% at gain 0.85 -- raising the gain only
drove the target into the wall harder and changed nothing on screen. The knob that moves the
camera into the end is `PAN_LIMIT`, not `zone_gain`. At 42 the saturation goes to ~0% and the
gain starts doing its job (mean |pan| 22.4 -> 26.2 deg). Note the goalie anchors measured
-42.3 and +38.4 deg, so ~42 is the principled ceiling: "you may look at the goalie, no further".
This has bitten twice -- the 2026-10-19 commit already raised it 28 -> 34 for the same reason,
and then the ice-mask fix deepened the tracked centres and re-saturated it.

**PITCH IS WELDED TO ZOOM, AND THAT IS THE BOUNCE.** `pitch_for()` pins the near boards at
`NEAR_AT` of frame height, so when the fov opens the frame must tilt down to keep that pin. On a
rush the fov opens ~30 deg and the pitch swings ~9 deg at up to 10 deg/s -- 30% of frame height,
which reads as the camera bouncing vertically. It is not the mask and not the pan: on the cycle
window, where the pan is steady, the swing is 0.39 deg. `--pitch-smooth SECONDS` decouples them.
The cost is that the near boards stop being pinned exactly; the script prints where the near
edge actually lands, as a fraction of frame height, and **above 1.0 means a player skating the
near boards loses his skates**. Measured on 9643's rush:

| `--pitch-smooth` | max pitch rate | near edge |
|---|---|---|
| 0 (solve every frame) | 10.0 deg/s | 0.970, pinned |
| **0.5 s (chosen)** | **2.5 deg/s** | 0.920 - 1.030 |
| 1.0 s | 1.7 deg/s | 0.921 - 1.053 |

0.5 s removes three quarters of the bounce for a crop you have to look for. Cycle and neutral
windows are unaffected (their pitch rate is already < 0.7 deg/s), so it costs nothing where
there is no bounce.

**TRIED AND REJECTED: framing all the players in the zone.** When play is deep, keep the
play-side outermost blob instead of dropping it, on the theory that the dropped blob is then a
skater behind the net rather than the goalie. It sounds right and it is not worth having. The
sweep moved the fov by **0.3 deg** on the cycle window it was meant to fix (19.4 -> 21.1 deg of
span) and 0.8 deg on the rush. The motivating evidence was also bad: "the span reaches 41.7 deg
while the goalie anchor is 38.4" is circular, because the dropped blob is *by construction* the
outermost one and so always beyond the kept edge. Tested properly, during deep play the dropped
blob sits within 3 deg of the goalie anchor 44-54% of the time, with a median gap of 2.2 deg to
the kept edge -- there is no clean separation to exploit, which is exactly why geometric crease
zones failed too. What actually puts the zone's players on screen is `PAN_LIMIT`, not the span
rule.

**Settings chosen for 9643 on A/B clips, by eye, and now the defaults in the script:**
`FOV_MIN 40, PAN_LIMIT 42, ZONE_GAIN 0.85, ZONE_KNEE 10, PITCH_SMOOTH_S 0.5`.
Build the comparisons as labelled 2x2 or stacked grids of the SAME 30 s with game audio, from
one cached track, and pick the moments from the tracking rather than by eye -- a deep cycle
(high mean |centre|, low spread), a rush (biggest centre swing), and neutral ice as a control.
If a change alters the control clip, the change is firing when it should not: that control is
what confirmed the pan bias correctly does nothing at centre ice.

## Territorial / pressure analysis (the panoramic feed)

LiveBarn has a second feed per surface: a **panoramic** 4080x1360 camera that never moves. Keep publishing the auto-follow feed — it is what people want to watch — but for analysis have the user also download the panoramic block, because the auto-follow camera pans and zooms so nothing can be measured from it.

- `python scripts/pano_flow.py <panoramic.mp4> --out flow.json` — one pass over the segment, writing per-second player positions (empty-rink background model + flood-filled ice mask). ~5 min per 30-minute segment.
- `python scripts/pano_report.py flow.json` — live play vs stoppages, how tightly players bunch, zone split, sustained-pressure spells.

Needs the local Python (`pip install -r requirements-film.txt`). **Bound the window to actual play** before quoting numbers — warm-up and the post-game handshake both sit at centre ice and distort the split; use the same start/end you used for `build`.

Two limits to state plainly rather than paper over: output is **left end / right end, not per team** (goalies are found, but both jerseys average to grey at this distance — one known goal time would fix it), and play location is the **median skater position, not the puck** (four pixels, untrackable), so it is least reliable during line changes and neutral-zone play.

## Notes / troubleshooting

- Detection heuristics are tuned for hockey (warm-up horn → game → final horn → handshake line). They are a proposal, not ground truth — always confirm with the user.
- If the recording started after warm-up, the "first horn" will be the end of period 1; the script warns when the first horn is inside the first minute. Use `--start 0` or a manual time.
- If the last segment includes the next game's warm-up horn, the wrong "last horn" gets picked; choose the correct one from the printed list.
- `--handshake-max 420` extends the window for long handshake lines / team photos; `--start-offset -30` (or positive) shifts the start.
- `livebarn-detect.json` is written into the game folder with all events and the proposal.
- The build prints `could not seek to position ...` from the concat demuxer. It is harmless — ffmpeg decodes from the start and discards frames up to `--start`; the cut has been verified accurate to the second.
- **Keep derived files out of the game folder.** `probe`/`detect`/`build` take every video in the folder, and anything that is not a segment sorts after them, so the stitched total grows and the cut shifts with no error. A goal clip saved there on 2026-10-03 turned a 1:30:00 input into 1:31:35 mid-encode. They now ignore files that do not match the LiveBarn name pattern `_<YYYY-MM-DD>T<HHMMSS>.<ext>` and print what they skipped, but only when the folder also holds real segments; put clips in `~/Videos/LiveBarn/clips` regardless. Passing files explicitly still works for deliberately odd names.
- **A killed encode leaves an unplayable file.** ffmpeg writes the `moov` atom at the end, so a crash mid-build yields `moov atom not found` and nothing is salvageable -- there is no resume. Delete the partial and re-run from the start. A laptop crash at 02:08 on 2026-10-03 lost 26:23 of a 1:07:50 encode.
- Never delete the user's source segments.

## Highlight reels, and the human approval step

`node $LB highlights "<master.mp4>" --game <id>` cuts one clip per anchored goal and penalty
(`--goals-only` to skip penalties), captions each for its first 5 s, and concats them through a
`filter_complex` with the same PTS rebuild and the same per-stream duration check that
`build` uses. It also reports into the `status --serve` page as a `highlights <id>` job, so a
20-minute reel cut no longer leaves that page showing the last thing that finished.

**Each clip is its own input, seeked with `-ss` BEFORE `-i`.** It used to be one input with N
`trim` filters, which is the obvious way to write it and is a trap: every trim reads the same
decoded stream, so ffmpeg decodes the WHOLE master once per run. Cutting 13:33 of reel out of
the 67-minute 9703 master ran at **0.26x** that way, heading for ~52 min. Per-clip input seeking
decodes only what is kept: the same reel came out in **19:41 at 0.675x**, about 2.6x faster.
Not the 5x the decode saving alone suggests -- the 1440p *encode* is the remaining floor and no
amount of seeking touches it, so expect roughly 1.5x reel length on this laptop. Input-side `-ss`
is frame-accurate in modern ffmpeg (it decodes the keyframe pre-roll and discards it rather than
snapping the cut), verified on 9703 by extracting reel t=19/44 and master t=950/975 and finding
the frames identical. Use `-t` for the length, not `-to`: on the input side `-to` is an absolute
timestamp and silently gives the wrong clip. It **refuses to run without hand-keyed anchors**: `film`'s estimates are off by up to
67 s, which is longer than a clip, so a reel built on them would contain no goals at all.

**The user approves the clip list before anything is encoded.** `tools/highlight-review.html` is the
source of a published artifact (https://claude.ai/artifact/8v7PrtvrdbuxGTpQVkBshw — update that URL
rather than publishing a new one, or the saved decisions are orphaned). Keep the file and the
artifact in step: edit the file, publish it, commit it. It loads the master through a file picker — `URL.createObjectURL`, so a 10 GB
file never leaves the laptop — and takes keep/drop plus in/out nudges per clip into the artifact's
`db`. Read those back with the ArtifactData tool, write them to a JSON file, and pass
`highlights --clips <file>`. That path uses each row's `start`/`end` verbatim and does **not**
reapply `--pre`/`--post`; the whole point of reviewing is that the user's in/out points are final.
On game 9132 the nudges cut the reel from 7:28 to 6:13, mostly by trimming dead pre-roll.

**The page also marks clips the detector cannot find.** Its second mode plays the whole master with
a scrubber, `[` and `]` set the in and out points, a kind is chosen (Rush / Passing play / Near miss
/ Save / Other) and `A` adds it. This exists because the user asked for passing plays and rushes,
and the chance scan finds *pressure at a net* — it will catch a net-front scramble and miss a clean
rush that ends in a save, so there has to be a way in for plays no detector proposes. User clips are
written to the same `clips` collection with `custom: true` and a `cid` instead of an `idx`, are read
back and appended after the fixed batch, and carry explicit `start`/`end` that `--clips` uses
verbatim. Keying them by `cid` rather than by position is what keeps the by-position rule above
intact when the user adds or deletes their own clips mid-review.

Three traps in the review page, all already paid for:
- The store keys decisions by position (`idx`). **Append new clips, never interleave them** — an
  insert in time order silently reattaches already-made decisions to the wrong clips.
- Em-dashes in captions get mangled passing through Windows argv into the filter graph. Normalise
  them to hyphens before encoding. Colons inside `drawtext` must be escaped (`escDraw` does it).
- **A clip window can drift off its own anchor, and nothing in the page says so.** On load the page
  restores `start`/`end` from the stored doc onto whatever row now sits at that `idx`, and the
  trim nudges move `c.s`/`c.e` with no bound tying them to `c.anchor`. On game 9147 the doc at
  `clips/9147-29` came back with `anchor 3731.7` but `start 3109.7 / end 3126.7` — a 622 s gap,
  `pre 622 / post -605` — so the row's label read `3rd period, 62:11` while the player cut 51:50.
  Five more rows on that game sat a few seconds off their anchors from ordinary trimming, which is
  legitimate; the 622 s one is not reproducible from any nudge. **So validate on export**: a chance
  row whose window does not contain its anchor is a flag, not a fact. Print
  `start <= anchor <= end` per row and resolve every violation with the user before cutting —
  which window they actually watched is the thing their Keep refers to, and only they know it.

### Candidate "high danger chances" — what works and what does not

`scripts/chance_scan.py` scans the **panoramic** feed (never the master: auto-follow pans and zooms,
so there is no fixed background to subtract) and emits a ranked candidate list for the user to
review as a second batch. Times are converted with `--offset`, where `video_t = pano_t - offset`.

**The ice geometry is PER RINK, and getting it wrong fails silently.** `ICE`, `LOW_NET` and
`HIGH_NET` were originally hardcoded to the North Rink pano. The cameras sit in different places,
so the North band drawn on a South Rink frame clips both goal areas and runs down into the seating
— it still produces a ranked candidate list, just a meaningless one. Geometry now lives in a
`RINKS` table selected with `--rink` (`--ice x,y,w,h` and `--nets lo0,lo1,hi0,hi1` override it),
and the resolved values print before anything decodes, so a wrong rink is visible in the first line
of output.

| | north_rink | south_rink |
|---|---|---|
| ice band (x, y, w, h) | 414, 526, 2933, 303 | 640, 490, 2760, 250 |
| net zones (of 480 cols) | (45, 135) (375, 465) | (3, 93) (381, 471) |
| goals at full-frame x | — | 917 and 3087 |
| status | validated on 9132 | validated on 9693 (2nd attempt) — see below |

**Derive a new rink from the pixels, THEN DRAW IT ON A FRAME AND LOOK.** Threshold brightness on a
mid-game pano frame (the ice is the only large bright region: rows with >=40% bright pixels give the
band, columns with >=50% bright pixels inside it give its extent), then find the two goals and place
the net zones on them — **do not rescale another rink's zone columns**, because the goals do not sit
at the same fraction of the band at every rink.

**But the brightness statistics alone are not enough, and South Rink is the proof.** The band they
produced on 9693 — `824, 508, 2373, 299` — was wrong in three ways at once and *still* emitted a
ranked, plausible-looking candidate list:
- it clipped the ice **behind both nets** (the band started at x=824; the left goal is at x=917,
  with playable ice back to ~640);
- its bottom edge ran ~70px **past the boards** into the near railing and spectator walkway;
- its `low_net` zone started **26px past the left goal** instead of straddling it.

One `drawbox` of the band and both zones onto a real frame showed all three in seconds. Spend the
seconds. Then crop each end at 1.5× and read the goal's x off the zoom — eyeballing the goal
position on the full 4080px pano is how the zone ended up beside the net instead of on it.

**Validate by DIRECTION, and demand that goals AGAINST rank low.** The signal is the fraction of
player mass inside our attacking net zone, so our goals should rank high *and* theirs should rank
low; only the second half of that is a real test, because "mass near a net" ranks high near either
net. North passed both on 9132 (7 of our 8 goals above the 73rd percentile, the 2 against at the
16th and 21st). **South passes both, but only once the band was right** — and the failure in
between is the lesson. With the original derived band, 9693's four goals against sat at the 50th
to 66th percentile, which is the signature of a mis-drawn zone rather than of a bad metric. With
the corrected band the same game reads:

| | ours | theirs |
|---|---|---|
| percentile of the chance signal at each goal | 79.8, 97.8 | 33.6, 28.0, 46.7, 56.5 |

Every goal against ranks below both of ours, and the period alternation agrees with all six goals
(1/1, 2/2, 3/3). That is a pass. It is a looser pass than North's 16th/21st, so treat two of theirs
landing mid-table as the honest ceiling of this signal at South, and keep the candidate list a list
for a human to confirm.

**Watch where the candidates fall before trusting the batch.** All 10 on 9693 landed in the last 26
minutes of an 83-minute master, none in the first period. That may be real — Skateful Dead chased
the game — but a candidate list that clusters in one stretch is the same shape a broken scan
produces, so check it against what happened before presenting it as a finding.

**The default `--pct 95` is too strict, and the clustering above is the symptom.** On 9693 the user
pointed at a first-period sequence at master 8:20–8:30 that the scan had not proposed. Re-running
the cache at `--pct 80` found it immediately: **8:31, a 14.0 s hold peaking at 0.412**, against a
p95 cutoff of 0.567. It was never missed by the metric, only by the cutoff — and 0.412 ranks it
*above our own first-period goal*, which scored 0.293 at the 79.8th percentile. A threshold that
discards a sequence scoring higher than a goal is mis-set.

So when a game's candidates bunch into one period, re-run the cached scan at `--pct 85` or `--pct 88`
before concluding the quiet stretches were quiet. The re-run is seconds once `--cache` exists. Raising
recall costs the user one keypress per dud, which is the trade the review page was built for; on 9693
`--pct 80` took 10 candidates to 32, with 4 of them in the first period that the strict run had none of.

**`--pct` is the wrong knob for short events; `--smooth` is the one that gates them.** The signal is
smoothed with a moving average of `--smooth` seconds (default 4.0) *before* it is compared to the
threshold, and only then must a run last `--min-hold` seconds (default 4.0). So a 2-3 second burst at
the net is averaged down toward the baseline and discarded **at any `--pct` whatsoever** -- dropping
the percentile cannot recover it, because the peak it would need to clear the bar no longer exists.
This is exactly the shape of a rush that ends in one save: bodies arrive at the net and are gone.
**The detector has no rush criterion at all** -- it measures sustained crowding in the attacking net
zone and nothing else. "Rush" is only a manual kind in *Find your own*, a label the user applies to
clips they mark themselves; nothing proposes one. When the user asks why rushes are missing, say
that, rather than offering a lower threshold.
To reach them, shorten the window and the hold together: `--pct 85 --smooth 2.0 --min-hold 2.0`.
On 9703 that moved the threshold 0.482 -> 0.352 and produced 20 candidates that were not already
reviewed, **6 of them under a 4 s hold and therefore unreachable by the first pass at any
percentile**, plus the first candidate anywhere in a scoreless opening period. Re-runs are seconds
once `--cache` exists, since the cache holds the per-column samples and both knobs are applied after
it. Dedupe a re-scan against every window the user has already seen (20 s) and around the known goals
(30 s), and **append the survivors as a new batch** -- the review store keys fixed clips by position,
so appending is what keeps earlier decisions attached to the right clips.

**The bigger cause of clustering is coverage, not the threshold: ~24% of the game cannot score
at all.** `chance_scan.py` only evaluates a window around the *anchored events* in each period
(`min(ts) - 300` to `max(ts) + 300`). Everything outside those windows is left at `sig = 0` and can
never become a candidate at any `--pct`. On 9693 that leaves:

| period | anchored events | scored window |
|---|---|---|
| 1 | 1 | -0.1 to 9.9 min |
| 2 | 4 | 26.8 to 52.6 min |
| 3 | 4 | 56.9 to 84.7 min |

63.6 of 83.2 minutes, 76%. Minutes **9.9 to 26.8 score zero** — nearly 17 straight minutes, most of
the first period — because P1 holds exactly one anchor. Proof rather than inference: at `--pct 80`
the four P1 candidates land at 340.6, 511.1, 534.1 and 592.1 s, every one of them under the 595 s
window edge, and nothing past 9:55 of the period appears however low the cutoff goes. The user's
8:31 example survived only because it sits ~80 s inside that edge.

So **read the coverage table before reading the candidate list.** A period with one anchor is a
period you have barely scanned. The threshold note above is still true and still worth acting on,
but raising recall inside a window cannot recover a stretch that was never examined. The real fix is
to take period extents from the clock track (`pano_clock.py` already caches per-frame clock reads)
instead of from the anchor spread; until that exists, add anchors — even a couple of penalties in a
thin period widens its window by 10 minutes at each end.

**Pass `--us` explicitly, every time.** It defaults to `away`. Getting it wrong does not error: it
inverts the our-goal/their-goal test, flips the attacking-net vote, and silently reports a different
set of candidates with a plausible-looking 1/1, 2/2, 3/3 alternation agreement. On 9693 (Skateful
Dead are **home**) the default swapped every goal's percentile — ours 79.8/97.8 became 33.3/23.0 —
and the whole directional validation with it. Check `is_home` in `games_index.json` before the run.

**Pass `--periods`, and never let the period masks overlap.** The extents decide which attacking
net each sample is scored against, and the sides switch every period, so a wrong extent is a silent
inversion exactly like a wrong `--us`. Until Dec 2026 each period was scored over
`min(anchor)-300 .. max(anchor)+300`, the loop ran 1,2,3, and a later period **overwrote** an earlier
one wherever two windows met. On 9147 the overlaps were 1102-1572 and 2402-2854 — about 900 s, ~24%
of the tape — all measured at the far net, and the goals-agree line still printed 6/7, 2/3, 1/1.
The proof it was real, and the diagnostic to reuse: our 2nd-period goal at 40.8 scored pct **6.5
before the fix and 88.4 after**, because it sits inside the P2/P3 overlap. Read the extents off the
clock track with `pano_clock.py probe` and pass them in master seconds —
`--periods "1:15-1276,2:1292-2595,3:2628-3752"`. Without the flag the fallback now clips each window
at the midpoint of the gap so the masks cannot overlap, but that is a guard, not an answer: the ±300
padding still straddles the intermissions. A candidate proposed *between* two periods (9147 had one
at 1367, in the gap between a first period ending at 1276 and a second starting at 1292) means you
forgot the flag.

**The detector ranks candidates close to backwards, so do not trust `peak` or a long hold.** Matching
game 9693's 27 reviewed candidates back to the scan's own numbers (10 kept, 37% base rate):

| feature | split | n | kept | precision |
|---|---|---|---|---|
| hold | `< 10 s` | 19 | 9 | **47%** |
| hold | `>= 10 s` | 8 | 1 | **12%** |
| peak | `< 0.60` | 15 | 7 | 47% |
| peak | `>= 0.60` | 7 | 2 | 29% |

A long hold at the net is ~3x *worse* than random — it is usually a puck dead in the corner or
players milling about after a whistle, not a chance. And `peak`, the quantity `--pct` thresholds on,
carries no usable signal at all; the higher group scored worse. The practical consequence is that
tuning `--pct` 95 → 88 → 85 only ever changed **how many** candidates came through, never **which**;
the one real improvement on 9693 came from fixing coverage. Capping hold near 10 s looked like it would drop ~30% of the
review volume for the loss of about one keep.

**It did not replicate, so do not cap it.** Game 9147 was reviewed the next day and went the other
way:

| | 9693 | 9147 | pooled |
|---|---|---|---|
| `hold < 10 s` | 9/19 = 47% | 13/27 = 48% | 22/46 = **48%** |
| `hold >= 10 s` | 1/8 = **12%** | 5/9 = **56%** | 6/17 = **35%** |

Base rate over both games is 28/63 = 44%. Pooled, a long hold is mildly worse, not the 3x worse that
one game suggested: 9693's 12% rests on eight candidates and one keep, which is noise, and I treated
it as a mechanism. The honest state is that **no feature the scan computes predicts a keep well
enough to filter on** — `peak` is flat and `hold` is weakly negative at best. Keep collecting labels
and re-pool; do not promote a split to a default off one game, however clean the story sounds.
(This is the whole reason the loop exists. It cost one re-pool to catch, and the only thing that
made that possible was having 9693's decisions still on disk.)

**Keep the signal cache and the candidate features, or the next game learns nothing.** The per-column
`.npy` goes in `%LOCALAPPDATA%\livebarn-youtube\cache\cols-<game>-<rink>.npy`, beside `state/` and
`secrets/`, **not** the scratchpad — it is what lets a parameter change be re-scored in seconds
instead of re-decoding two hours of tape (the 9147 period fix was re-run three times for free this
way). The candidates themselves go in the stats repo as
`data/highlight_reviews/<game>.candidates.json`, with `t`, `hold`, `peak`, `period`, the pass that
surfaced each one, and the run's parameters. The review page records only the label text, so without
that file `peak` has to be re-derived by matching on time.

**What the review labels cannot tell you.** Every label is conditioned on the detector having
surfaced the clip, so precision is measurable and **recall is not** — candidates it never proposed
are invisible to the loop permanently, which matters a lot given how often the coverage has been
wrong. The cure is the review page's *Find your own* mode: clips the user marks themselves are the
only evidence of what the detector misses. On 9693 they marked **none**, so ask for them explicitly.

**Check the end assignment against the goalies, not the mass.** The script votes on which net we
attack from the goal anchors and then enforces alternation. When the mass profiles disagree with
that vote, the profiles are the suspect, not the alternation: crop both nets at one mid-period frame
per period and read the goalie sweaters. On 9693 that took three frames and showed white-left /
blue-left / white-left across P1-P3 — a clean switch every period, confirming the script's
`{'1': 'low', '2': 'high', '3': 'low'}` was right while the raw profiles appeared to contradict it.

**A cache is only valid for the rink it was built with**, since `--cache` stores post-crop column
samples. Put the rink in the cache filename.
**The approach that failed, so nobody rebuilds it:** scoring the *centroid of all player mass*. With
ten skaters on the ice four or five are always back at the other end, so the centroid sits near
centre ice all game. Every candidate came back at x≈0.5 inside the first 12 minutes of a 65-minute
game — a result that looks like tuning trouble and is actually the metric being wrong.

**What works:** the *fraction of player mass inside a fixed net zone* (columns 45–135 and 375–465 of
the 480-column ice band; bins 0–1 and 15 are behind the goal line and are empty all game). Validate
it on every new game the way the script prints automatically — **the known goals must rank high**.
On 9132: 7 of our 8 goals above the 73rd percentile, 4 above the 92nd, while the 2 goals *against*
us landed at the 16th and 21st. That last part is the check worth trusting: the signal is
directional, so a goal against *should* read low, and if it does not, the ice is oriented wrong.

Orientation is measured, not assumed: each goal votes for the attacking net (our goal at our end,
theirs at the other), and the result is anchored on the best-sampled period and **alternated** across
periods, because a period holding one goal — a buzzer-beater, say — is not evidence enough alone.

Decoding 90 min of 4080×1360 costs ~18 min, and the scoring needs several passes to get right, so
always pass `--cache <file>.npy`; only the first run pays for the decode.

It cannot see the puck — at pano resolution it is a couple of pixels and occluded most of the time.
This finds sustained pressure at a net, which correlates with chances and is not the same thing.
**Measured precision on game 9132: the user kept 1 of 9 candidates.** Judge it by that number, not
by how the frames look -- from a contact sheet of the peak instants I judged 6 of the 9 to be
genuine net-front play, and the user cut five of those six. A still at the peak moment says nothing
about whether the seconds around it are worth watching, so **never estimate precision by eyeballing
frames**, and never promote candidates into a reel without the human pass. One kept clip out of
nine is still worth the run: the scan is free once cached, and the cost of a bad candidate is one
keypress.

Two consequences for the next game. Expect to generate ~10 candidates to gain ~1 clip, so there is
no point raising `--top` much. And the review page must label them as candidates, in their own
batch, with the hit rate stated -- a user who thinks these are curated highlights will (rightly)
lose patience.

A caption like "Candidate 9 - 11.0s hold at the net" is detector jargon: rewrite kept chances as
"Scoring chance" before they reach a published video.

### Keep the reel OUT of the game-film playlist

`scripts/scrape.py` maps **any** video in that playlist to a game by finding `Game #<id>` in its
description, and it has a second discovery path that folds in `data/raw/youtube/*.json` caches.
A highlight reel carrying that token would become a second video claiming the game, and the
dashboard could serve the reel in place of the full film -- where every `▶` deep link points at a
timestamp that does not exist in it. Upload reels with `--playlist none --no-link` and a
description that links to the full game instead of naming `Game #<id>`. Verify afterwards that
exactly one cache file claims the game id.
