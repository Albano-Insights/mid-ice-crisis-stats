"""Find candidate scoring chances in a LiveBarn PANORAMIC feed.

Why the pano and not the master: the master is cut from the auto-follow camera, which pans and
zooms, so there is no fixed background to subtract. The pano camera never moves, so a per-column
brightness background isolates the players as dark blobs. Times are reported on the published
video's clock via --offset (video_t = pano_t - offset).

WHAT IT MEASURES -- and the mistake not to repeat. The first version scored the CENTROID of all
player mass and it was worthless: with ten skaters on the ice, four or five are always back at the
other end, so the centroid sits near centre ice all game. Every "candidate" came back at x~0.5 in
the first 12 minutes. What works instead is the FRACTION OF MASS INSIDE A FIXED NET ZONE. Validated
on game 9132: 7 of our 8 goals scored above the 73rd percentile of this signal (4 above the 92nd),
while the 2 goals AGAINST us scored at the 16th and 21st -- correctly low, since the signal is
directional and a goal against happens at the other net.

It still cannot see the puck -- at pano resolution it is a couple of pixels and occluded most of
the time. This finds SUSTAINED PRESSURE AT A NET, which correlates with chances and is not the same
thing. Output is a CANDIDATE LIST for a human to confirm, never a finished reel.
"""
import argparse, json, os, subprocess, sys
import numpy as np

# Pano ice geometry is PER RINK -- the cameras sit in different places, so a band derived for one
# rink clips the goal areas and runs into the seating at the other. Derived from a mid-game frame by
# thresholding brightness: the ice is the only large bright region, so rows with >=40% bright pixels
# give the band and columns with >=50% bright pixels inside that band give its extent.
#   north_rink: the original, validated on game 9132 (our goals high, their goals 16th/21st pct).
#   south_rink: corrected 2026-12-15 on game 9693 after the FIRST derivation failed. Do not trust a
#               band derived only from brightness statistics -- DRAW IT ON A FRAME AND LOOK. The
#               derived band (824,508,2373,299) was wrong three ways at once and still produced a
#               plausible-looking candidate list: it clipped the ice BEHIND both nets, its bottom
#               edge ran ~70px past the boards into the near railing and walkway, and its low_net
#               zone started 26px PAST the left goal instead of straddling it.
#               The nets at South sit at full-frame x=917 and x=3087, found by cropping each end
#               and looking; the ice runs x 640-3400, y 490-740. Net zones are centred on the goals,
#               +-45 of 480 columns (~37ft, goal line to the top of the circles).
#               DIRECTIONAL VALIDATION AT SOUTH IS INCOMPLETE -- see SKILL.md. Our own goals locate
#               correctly (9693 P1 60% / P3 89% of mass in our attacking half) but goals AGAINST do
#               not separate (P2 read 60% and 52% at the WRONG end). The signal is usable for finding
#               our chances and must not be read as evidence about chances against.
RINKS = {
    'north_rink': {'ice': (414, 526, 2933, 303), 'low_net': (45, 135), 'high_net': (375, 465)},
    'south_rink': {'ice': (640, 490, 2760, 250), 'low_net': (3, 93), 'high_net': (381, 471)},
}
ICE = RINKS['north_rink']['ice']
COLS = 480
# Net zones, read off the per-goal mass profiles: bins 2-3 and 13-14 of 16. Columns 0-45 and
# 465-480 are behind the goal line and carry almost no mass in any frame.
LOW_NET, HIGH_NET = RINKS['north_rink']['low_net'], RINKS['north_rink']['high_net']


def sample_columns(ffmpeg, files, fps, rows=48, ice=None):
    ice = ice or ICE
    w, h = COLS, rows
    nbytes = w * h
    for path in files:
        cmd = [ffmpeg, '-v', 'error', '-i', path,
               '-vf', f'crop={ice[2]}:{ice[3]}:{ice[0]}:{ice[1]},scale={w}:{h},format=gray',
               '-r', str(fps), '-f', 'rawvideo', '-']
        p = subprocess.Popen(cmd, stdout=subprocess.PIPE, bufsize=nbytes * 8)
        while True:
            buf = p.stdout.read(nbytes)
            if len(buf) < nbytes:
                break
            yield np.frombuffer(buf, np.uint8).reshape(h, w).mean(axis=0)
        p.stdout.close(); p.wait()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('folder', help='folder of PANORAMIC segments')
    ap.add_argument('--game', required=True)
    ap.add_argument('--repo', required=True)
    ap.add_argument('--offset', type=float, required=True, help='video_t = pano_t - offset')
    ap.add_argument('--ffmpeg', required=True)
    ap.add_argument('--us', default='away', choices=['away', 'home'], help='which side is our team')
    ap.add_argument('--fps', type=float, default=2.0)
    ap.add_argument('--smooth', type=float, default=4.0, help='seconds of smoothing')
    ap.add_argument('--pct', type=float, default=95.0, help='in-play percentile that counts as pressure')
    ap.add_argument('--min-hold', type=float, default=4.0)
    ap.add_argument('--guard', type=float, default=30.0, help='seconds around a known goal/penalty to skip')
    ap.add_argument('--top', type=int, default=20)
    ap.add_argument('--rink', default='north_rink', choices=sorted(RINKS),
                    help='which pano geometry to use; the ice band and net zones differ per rink')
    ap.add_argument('--ice', help='override the ice band as x,y,w,h')
    ap.add_argument('--nets', help='override the net zones as lo0,lo1,hi0,hi1 (columns of %d)' % COLS)
    ap.add_argument('--cache', help='.npy of per-column samples; reused if present')
    ap.add_argument('--periods', help='explicit period extents in MASTER seconds, '
                    '"1:15-1276,2:1292-2595,3:2628-3752". Read these off the clock track (pano_clock.py probe); they are far better than the anchor-derived fallback, which pads by 300 s and therefore bleeds into the intermissions.')
    ap.add_argument('--master-duration', type=float, default=0.0)
    ap.add_argument('--out', required=True)
    a = ap.parse_args()

    # Resolve the pano geometry before anything decodes. A cache built for one rink is meaningless
    # for another, so the rink name is printed next to the cache line and belongs in the filename.
    geom = RINKS[a.rink]
    ice = tuple(int(v) for v in a.ice.split(',')) if a.ice else geom['ice']
    if a.nets:
        n4 = [int(v) for v in a.nets.split(',')]
        low_net, high_net = (n4[0], n4[1]), (n4[2], n4[3])
    else:
        low_net, high_net = geom['low_net'], geom['high_net']
    if len(ice) != 4:
        sys.exit('--ice needs x,y,w,h')
    print(f'rink {a.rink}: ice band x={ice[0]} y={ice[1]} w={ice[2]} h={ice[3]}, '
          f'net zones {low_net} and {high_net} of {COLS} columns', flush=True)

    files = sorted(os.path.join(a.folder, f) for f in os.listdir(a.folder) if f.lower().endswith('.mp4'))
    if not files:
        sys.exit('No mp4 segments in ' + a.folder)

    if a.cache and os.path.exists(a.cache):
        cols = np.load(a.cache)
        print(f'loaded cached samples from {a.cache}', flush=True)
    else:
        print(f'{len(files)} pano segment(s); sampling {a.fps} fps (this decodes the whole feed)', flush=True)
        cols = np.array(list(sample_columns(a.ffmpeg, files, a.fps, ice=ice)), dtype=np.float32)
        if a.cache:
            np.save(a.cache, cols)
            print(f'cached samples to {a.cache}', flush=True)
    n = len(cols)
    print(f'{n} samples ({n / a.fps / 60:.1f} min of tape)', flush=True)

    bg = np.percentile(cols, 90, axis=0)      # a high percentile, not the max: one over-exposed
    mass = np.clip(bg[None, :] - cols, 0, None)  # frame would otherwise define the background
    tot = np.maximum(mass.sum(axis=1), 1e-9)
    frac = {'low': mass[:, low_net[0]:low_net[1]].sum(axis=1) / tot,
            'high': mass[:, high_net[0]:high_net[1]].sum(axis=1) / tot}
    t_video = np.arange(n) / a.fps - a.offset

    anc_path = os.path.join(a.repo, 'data', 'film_anchors', f'{a.game}.json')
    if not os.path.exists(anc_path):
        sys.exit(f'No anchors at {anc_path}; the ice cannot be oriented without them.')
    anc = json.load(open(anc_path, encoding='utf-8'))
    goals, pens = anc.get('by_goal', []), anc.get('by_penalty', [])
    if not goals:
        sys.exit('No goal anchors to orient the ice with.')

    def idx(t):
        return min(n - 1, max(0, int(round((t + a.offset) * a.fps))))

    # Which net do WE attack in each period? Vote with every goal: our goal at our attacking net,
    # their goal at the other one. Then enforce alternation from the best-sampled period, because a
    # period holding a single goal (a buzzer-beater, say) is not evidence enough on its own.
    votes = {}
    for g in goals:
        i = idx(g['video_t'])
        end = 'low' if frac['low'][i] > frac['high'][i] else 'high'
        if g['team'] != a.us:
            end = 'high' if end == 'low' else 'low'          # their goal -> our attacking end is the other
        votes.setdefault(str(g['period']), []).append(end)
    tally = {p: (v.count('low'), v.count('high')) for p, v in votes.items()}
    best = max(tally, key=lambda p: abs(tally[p][0] - tally[p][1]))
    best_end = 'low' if tally[best][0] > tally[best][1] else 'high'
    attack = {}
    for p in ('1', '2', '3'):
        flip = (int(p) - int(best)) % 2 == 1
        attack[p] = ('high' if best_end == 'low' else 'low') if flip else best_end
    print('attacking net per period (ours), anchored on period '
          f'{best} {tally[best]} and alternated: ' + str(attack), flush=True)
    for p, v in sorted(tally.items()):
        agree = (v[0] if attack[p] == 'low' else v[1]), sum(v)
        print(f'  period {p}: {agree[0]}/{agree[1]} goal(s) agree with the alternation', flush=True)

    # Period extents. EVERY SAMPLE BELONGS TO AT MOST ONE PERIOD -- the masks must not overlap.
    # They used to: each period was min(anchor)-300 .. max(anchor)+300, the loop ran 1,2,3 and a
    # later period's assignment OVERWROTE an earlier one wherever the two windows met. On game 9147
    # that put ~900 s of play (both period seams, 24% of the tape) on the WRONG attacking net, since
    # the sides switch every period -- a silent inversion exactly like passing the wrong --us, and
    # the goals-agree line still printed a confident 6/7, 2/3, 1/1. The padding also bled scoring
    # into the intermissions, so candidates appeared between periods.
    extents = {}
    if a.periods:
        for part in a.periods.split(','):
            per, _, span = part.strip().partition(':')
            lo, _, hi = span.partition('-')
            extents[per.strip()] = (float(lo), float(hi))
    else:
        # Fallback: anchors, padded, then clipped at the midpoint of each gap so nothing overlaps.
        raw = {}
        for p in ('1', '2', '3'):
            ts = [e['video_t'] for e in goals + pens if str(e['period']) == p]
            if ts:
                raw[p] = (min(ts) - 300, max(ts) + 300)
        for p, (lo, hi) in raw.items():
            prev, nxt = raw.get(str(int(p) - 1)), raw.get(str(int(p) + 1))
            if prev and prev[1] > lo:
                lo = (prev[1] + lo) / 2.0
            if nxt and hi > nxt[0]:
                hi = (hi + nxt[0]) / 2.0
            extents[p] = (lo, hi)
        print('period extents derived from anchors and de-overlapped; pass --periods with values '
              'read off the clock track for a real answer', flush=True)

    sig = np.zeros(n)
    for p in ('1', '2', '3'):
        if p not in extents:
            continue
        lo, hi = extents[p]
        m = (t_video >= lo) & (t_video <= hi)
        sig[m] = frac[attack[p]][m]
        print('  period %s scored over %.0f-%.0f s (%.1f min) attacking %s'
              % (p, lo, hi, (hi - lo) / 60.0, attack[p]), flush=True)
    covered = float((sig > 0).mean()) * 100
    print('  %.0f%% of the sampled tape is scoreable' % covered, flush=True)

    k = max(1, int(a.smooth * a.fps))
    sm = np.convolve(sig, np.ones(k) / k, mode='same')
    inplay = sm[sig > 0]
    thr = float(np.percentile(inplay, a.pct))
    print(f'in-play median {np.median(inplay):.3f}, p{a.pct:.0f} threshold {thr:.3f}', flush=True)

    # Report where the known goals land, every run: if our own goals stop ranking high on a future
    # game, the geometry or the offset is wrong and the candidates are not worth reviewing.
    print('known goals on this signal:', flush=True)
    for g in goals:
        i = idx(g['video_t'])
        pct = float((inplay < sm[i]).mean() * 100)
        tag = 'ours' if g['team'] == a.us else 'theirs'
        print(f"  P{g['period']} {g['time']:>6s} {tag:6s} sig={sm[i]:.3f} pct={pct:5.1f}", flush=True)

    runs, cur = [], None
    for i in range(n):
        if sig[i] > 0 and sm[i] >= thr:
            cur = [i, i] if cur is None else [cur[0], i]
        elif cur is not None:
            runs.append(cur); cur = None
    if cur is not None:
        runs.append(cur)

    known = [e['video_t'] for e in goals + pens]
    cands = []
    for lo, hi in runs:
        dur = (hi - lo) / a.fps
        if dur < a.min_hold:
            continue
        peak = lo + int(np.argmax(sm[lo:hi + 1]))
        t = float(t_video[peak])
        if t < 5:
            continue
        if a.master_duration and t > a.master_duration - 5:
            continue
        if any(abs(t - x) < a.guard for x in known):
            continue
        # Label from the extent that CONTAINS t. The old test took the first period with any event
        # within 900 s -- a whole period's width -- so it always preferred the lowest period number
        # and mislabelled 15 of 16 candidates on game 9147.
        per = next((p for p, (lo, hi) in sorted(extents.items()) if lo <= t <= hi), None)
        if per is None:
            per = min(((str(e['period']), abs(e['video_t'] - t)) for e in goals + pens),
                      key=lambda x: x[1], default=('?', 0))[0]
        cands.append({'video_t': round(t, 1), 'hold_s': round(dur, 1),
                      'peak': round(float(sm[peak]), 3), 'period': per})

    cands.sort(key=lambda c: c['peak'] * c['hold_s'], reverse=True)
    cands = cands[:a.top]
    cands.sort(key=lambda c: c['video_t'])
    json.dump({'game': a.game, 'offset': a.offset, 'threshold': thr, 'candidates': cands},
              open(a.out, 'w', encoding='utf-8'), indent=1)
    print(f'\n{len(runs)} run(s) over threshold -> {len(cands)} candidate(s) -> {a.out}')
    for c in cands:
        m, s = divmod(int(c['video_t']), 60)
        print(f"  {m}:{s:02d}  P{c['period']}  hold {c['hold_s']:4.1f}s  peak {c['peak']:.3f}")


main()
