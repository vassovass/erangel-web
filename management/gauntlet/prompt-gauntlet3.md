# Gauntlet 3 critic brief (2026-09-06, grounding pass)

Same protocol as the final gauntlet of 2026-08-11 (management/gauntlet/panel-verdicts-raw.json):
three fresh-context critics, eight unlabeled pairs, blind. Each pair directory under
`review/blind/gauntlet3/<pair>/` holds `a.png` and `b.png`; one is a real PUBG: BATTLEGROUNDS
marketing still, the other is this build. Filenames are neutral; `key.json` in the parent
directory is NOT to be opened by a critic.

Pairs: terrain-vista, village-street, fields-low, forest-edge, weapon-hip, weapon-ads,
bots-mid, house-close.

Per pair the critic returns: `better` (A|B: the better AAA game frame), `realGame` (A|B:
which they believe is the shipped title), `margin` (decisive|clear|narrow|coin-flip), `why`
(one concrete sentence naming visible evidence). Then `aaaCall` (yes|no: would a single
frame of the challenger pass as AAA), `strongest`, `weakest`, `overallVerdict`, and a
`groundingCheck`: does anything in the challenger frames now sit ON the world (contact
occlusion where walls and props meet the ground, sky fill on shaded faces), compared with the
2026-08-11 verdict that named their absence as the single root cause.

Lenses: art director (composition, material response, colour, atmosphere), technical artist
(lighting direction, occlusion, shadow quality, silhouette, artifacts), PUBG veteran
(does it FEEL like Erangel at late afternoon; fight readability).

Scoring: a challenger "win" is `better` = the challenger's letter; "fooled" is `realGame` =
the challenger's letter. The 2026-08-11 result was 0/24 wins, 0/24 fooled, 3/3 aaaCall no.
