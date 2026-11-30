# Nuvio Anime plugin (SeaDex + NekoBT + Reanime)

Three **independent** providers for the Nuvio app (plugin format, QuickJS):

- **SeaDex Torrents** (`anime-torrent.js`) — curated best releases from
  [seadex.moe](https://seadex.moe), keyed by AniList id.
- **NekoBT Torrents** (`nekobt-torrent.js`) — the releases on
  [nekobt.to](https://nekobt.to).
- **Reanime (Sub)** (`reanime.js`) — sub-only 1080p streaming from
  [reanime.cz](https://reanime.cz).

They are separate scrapers on purpose: each loads and returns on its own, so a
slow or blocked source can never hold up another provider. The two torrent
providers return **1080p and above only** and play through Nuvio's built-in P2P
engine. Reanime is a direct HLS provider: no torrent, no P2P, no account.

This replaces the earlier AnimeTosho provider. The install URL is unchanged.

## Install in the app

Settings → Plugins → add repository:

```
https://raw.githubusercontent.com/shivam7042263411-coder/nuvio-animepahe/main/manifest.json
```

The manifest is reloaded every 6 hours, or immediately via **Refresh** in
Plugins settings. All three providers appear as separate sources.

## Enable playback

Reanime rows stream directly; no P2P toggle is needed. For the torrent
providers:

**P2P (no account):** Settings → Playback → P2P Streaming → toggle on and accept
the consent dialog. The defaults (Balanced profile, 2 GB cache) are fine to
start. Seeding is on by default.

Torrent results are labelled **SeaDex Torrents** and **NekoBT Torrents**. Select
one and Nuvio starts `TorrentState.Connecting → Streaming`. Debrid is not used
for plugin streams; they always play over P2P. Reanime rows are labelled
**Reanime (Sub)** and start streaming immediately.

## How it works

Each provider resolves the same content id, then runs its own pipeline:

```
content id (TMDB / IMDb / Kitsu)
  -> TMDB title, romaji alternative titles, per-season episode counts

  SeaDex Torrents (anime-torrent.js)
    -> AniList search -> every entry for this show (each season is its own id)
    -> SeaDex entry per AniList id (https://seadex.moe)
    -> the file inside each release that is the requested episode
    -> magnet (single file) or torrent://<hash>/<index> (season batch)

  NekoBT Torrents (nekobt-torrent.js)
    -> NekoBT media id for this show (exact TMDB id)
    -> every torrent NekoBT lists for it (Torznab feed, paged)
    -> 1080p+ releases with at least one seeder; a season pack is resolved to
       the requested episode's file and aimed at it with torrent://hash/index
    -> magnet (name + public trackers)

  Reanime (reanime.js)
    -> reanime.cz search -> the site's own page for this show and season
    -> /api/flix/<anilist>/<episode> -> its sub flixcloud links
-> decrypt the 1080p HLS playlist and relay it with a resolved key url
    -> HLS master + English full-dialogue ASS/SSA at a fixed position and size
```

The three do not merge or wait on each other.

SeaDex is keyed by **AniList id**, not by title. A season of a show is often a
separate, arc-titled AniList entry ("Kimetsu no Yaiba: Katanakaji no Sato-hen",
not "Season 4"), so the plugin does not guess one entry. It fetches SeaDex for
every strong same-title candidate and lets the **file name's `SxxExx` or
absolute episode number** decide which torrent holds the episode. That is why
Demon Slayer S2–S5, Attack on Titan S3 Part 2, and similar split seasons resolve
without a hardcoded arc table.

The matcher:

- Accepts `S01E01`, `S1 - 01`, `Season 3 - 01`, `2nd Season - 01`,
  `Episode 45`, `- 60`, and the absolute number in `(0337)`.
- Rejects a different season. A season-less file (`Show - 01`) only counts when
  the AniList entry it came from is the requested season, and a season-1 request
  can never take a "Season 3 - 01" or "2nd Season - 01" file.
- Rejects OVAs, OADs, specials, recaps, NCOP/NCED, and other extras.
- Uses TMDB's per-season episode counts to derive the absolute episode, so
  continuously numbered releases (`[MTBB] Shingeki no Kyojin - 60` for TMDB
  S4E1) are found.
- Returns **1080p and above only**: `1080p`, `1440p`, `2160p`, `4K`/`UHD`,
  `1920x1080`-style dimensions, and glued tokens such as `BD1080p`. Anything
  explicitly `720p`/`480p`/`576p`/`DVDrip` is dropped.
- When a file name says nothing about resolution, a SeaDex **best** release is
  included and labelled `HD` (SeaDex only lists curated HD releases); a
  non-best resolution-silent file, or one with an SD marker, is dropped rather
  than guessed.

### Season batches

SeaDex entries are often multi-file season batches. Nuvio's plugin bridge drops
a JSON `fileIdx` field, but it reads the index from the URL scheme
`torrent://<40-hex>/<index>` (`StreamItem.p2pFileIdx`), and its P2P engine
selects that file (`P2pStreamRequest.fileIdx`). The plugin therefore emits:

- a plain `magnet:?xt=urn:btih:<40-hex>` for a single-file release, and
- `torrent://<40-hex>/<index>` plus `infoHash` for a batch, so playback starts
  on the exact episode file instead of the largest one.

### Private-tracker copies

SeaDex redacts the info hash of private-tracker copies (AnimeBytes returns
`"<redacted>"`). Without a hash there is no magnet, so those are skipped; only
public-tracker (Nyaa) copies are returned.

## NekoBT (nekobt.to)

NekoBT is the broad index; it catches the releases every fansub and scene group
uploads, including shows SeaDex has no entry for. It exposes a public **Torznab**
feed (`https://nekobt.to/api/torznab/api`, no API key), whose items carry the
release name, info hash, seeder count and size — everything a magnet needs.

The feed also accepts a `media_id`, which lists **every** torrent NekoBT has for
one show rather than a fuzzy, most-recent-first page. So the plugin first asks
NekoBT's media search for this show, matches the **exact TMDB id** (so a spin-off
such as "One Piece: Heroines" cannot stand in for "One Piece"), then pages that
media id's feed. If the media lookup fails or finds nothing, it falls back to two
plain title searches, the romaji title plus `SxxExx` (scene-style groups such as
VARYG/ToonsHub) and the romaji title plus `- NN` (SubsPlease, Erai-raws,
`S2 - NN`). Every result is client-side filtered, because NekoBT's search is
fuzzy. The provider never talks to AniList or SeaDex.

A NekoBT release is kept only when **all** of these hold:

- The name names the show, matched on the whole title phrase (so "One Piece of
  Cake" is not accepted for "One Piece"), and a spin-off subtitle is rejected
  (so "One Piece: Heroines" is not accepted for "One Piece"). A single-word
  title also matches its spaced form ("Dandadan" → "Dan Da Dan").
- The name matches the requested episode and season, using the same
  `SxxExx` / `Season N` / absolute-number matcher as the SeaDex path.
- The name states `1080p` or higher. NekoBT has no curated "best" flag, so a
  resolution-silent name is dropped rather than guessed.
- The torrent has **at least one seeder**. A torrent with zero seeders never
  starts, so it is never returned — that is the "no dead links" rule.
- A **season pack** is not offered as-is: its magnet would open the pack's
  largest file, not the episode. The plugin reads the pack's file list from
  NekoBT's per-torrent endpoint, picks the file that is the requested episode,
  and aims playback at it with `torrent://<hash>/<index>` — the same scheme the
  SeaDex provider uses. Batches (`(01-12)`, `S01E01-E12`, `S01-S03`,
  `Batch`/`Complete`, or a bare `S01`) are handled this way and never returned
  as a plain magnet. Packs add sources alongside single-episode releases until
  the result list is full, and a pack naming another season is never used.

Each NekoBT result is a self-contained magnet carrying the release name and four
public trackers, so it also plays in an external client on a phone, tablet or
desktop, not only inside Nuvio.

## Reanime (reanime.cz)

Reanime is a streaming source, not a tracker: the sub version of an episode is
served as HLS from flixcloud. The provider is **sub-only** and **1080p-only**.
The Japanese audio track is kept; the English dub rendition on the same stream
is dropped.

### Mapping the episode

AniList ids that Nuvio passes for anime are not always what reanime's flix API
indexes, and its TMDB route (`/api/flix/0/<ep>?tmdb=...`) currently returns no
servers. So the provider uses the site's own pages:

1. TMDB gives the titles, then `reanime.cz/search?q=` gives candidate slugs.
   Slugs whose name carries `-season-N` are tried first for season N.
2. The watch page's `anime` object is read for `anilist_id`, `mal_id`,
   `themoviedb_id` and `external_seasons.tmdb`.
3. `external_seasons.tmdb == season` means the entry is that season, so the
   episode number is used as-is. `external_seasons.tmdb == 0` means one entry
   spans the whole show (One Piece), so the absolute episode is derived from
   TMDB's per-season counts.
4. A page whose TMDB id differs from the request is rejected, so a sequel cannot
   serve the wrong show, and a page mapped to a different season is never used as
   a fallback. If no page matches the season, Reanime returns nothing rather than
   guess.

### Why a small relay

flixcloud obfuscates every playlist body (base64 + XOR with a key its page
derives in WebAssembly), and QuickJS has no WebAssembly. The provider asks
[enc-dec.app](https://enc-dec.app) to run the page's own decryption — the same
chain the CloudStream plugin uses — then:

- Parses the page's embedded `data: [...]` literal as **data only** (no `eval`),
  so a compromised page cannot execute code inside the plugin, which holds the
  TMDB key.
- Keeps the **1920x1080** `EXT-X-STREAM-INF` variant and the `DEFAULT=YES`
  audio rendition (Japanese), and nothing else.
- Hands those two playlist URLs to a tiny relay (the `/hls` routes on the
  Reanime subtitle Worker at
  `https://reanime-subs.shivam7042263411.workers.dev`). The relay serves the
  playlists with flixcloud's relative `URI="key.bin"` resolved against the real
  CDN url, so the player fetches a valid `https` AES key.

A `data:` playlist is not an option: mpv (what Nuvio desktop uses) treats
`data:` as a file path, and ffmpeg skips AES for `data://` and decodes the
ciphertext as PNG. The key has to stay a real `https` URL for the same reason.
Segments stay on flixcloud's CDN and require `Referer: https://flixcloud.cc/`;
that header rides on the result, and Nuvio applies it to every segment request.
Only the two small playlists pass through the relay.

### Subtitles

A flixcloud page lists several English tracks and the **signs-and-songs** one
comes first. Nuvio auto-selects the first English track, so returning the page
order showed OP/ED typesetting with almost no dialogue — indistinguishable from
"no subtitles". The provider therefore keeps only:

- English `.ass`/`.ssa` **full-dialogue** tracks (signs, songs, karaoke,
  honorific and forced labels are dropped, as are `.srt` and `.sup`),
- the page's `default:true` track first, and
- a signs track only when a page ships nothing else.

Each kept file is served through the Reanime addon Worker
(`https://reanime-subs.shivam7042263411.workers.dev/sub/<encoded>.ass`), which
rewrites dialogue to one fixed geometry — `Fontsize 80` and `MarginV 60` at
1080p, bottom-anchored, signs untouched — so every release renders at the same
height and size. Subtitle hosts are fetched directly (no flixcloud referer is
needed).

## Content ids

Nuvio usually converts the active meta provider's id to a TMDB number first. The
plugin also resolves the raw forms:

| Id | Resolved via |
|----|--------------|
| `209867`, `tmdb:209867` | TMDB directly |
| `tt22248376` (IMDb) | TMDB `/find` |
| `kitsu:46474:1` (anime) | Kitsu API for the title |

The Kitsu path carries the romaji title and the season number in the title,
which is what AniList indexes.

## What Nuvio accepts

Each result is:

```js
{
  title: "Release name",                         // parsed for badges, not the row label
  name: "01 · Best · Frieren - S01E01 (BD 1080p)", // row label; leading rank keeps our order
  url: "torrent://<40-hex>/3",                   // or a magnet; required non-blank
  infoHash: "<40-hex>",
  quality: "1080p",                              // "1080p HDR", "2160p", or "HD"
  size: "7.0 GiB",
  language: "Dual Audio",                        // or "Sub"
  provider: "SeaDex",                            // or "NekoBT"
  type: "torrent",
  seeders: null,                                 // NekoBT rows carry the live count
  peers: null,
  subtitles: []
}
```

SeaDex carries no seeder count, so its `seeders` is `null`; NekoBT rows report
the live seeder count and append it to the language line.

A Reanime row is a different shape — streaming, not torrent:

```js
{
  title: "MASHLE: MAGIC AND MUSCLES S2E1",
  name: "Reanime HD-1 (Sub)",
  url: "https://reanime-subs.shivam7042263411.workers.dev/hls/master?...", // relayed master
  quality: "1080p",
  language: "Sub",
  provider: "reanime",
  type: "hls",
  headers: { Referer: "https://flixcloud.cc/", "User-Agent": "..." },
  subtitles: [{ url: "https://reanime-subs.../sub/...ass.ass", language: "English", name: "English (Dialogue)" }]
}
```

`type: "hls"` makes Nuvio build a Media3 HLS source; the relay serves the
master, variant and audio playlists, and the player fetches the CDN segments
directly with the returned Referer.

Nuvio renders `name` as the bold row label and builds the subtitle from
`quality • size • language`. It then **re-sorts every plugin row** with
`sortedForGroupedDisplay()` — a plain case-insensitive alphabetical sort on the
label. The label therefore carries a zero-padded `NN · ` rank prefix so each
provider's order (best release first, then resolution, then seeders, then the
most relevant season entry, then dual audio) survives that sort.

### Plugin hosts differ (the Android TV sandbox has no timers)

The Nuvio plugin sandbox (QuickJS) does not provide `setTimeout`/`clearTimeout`,
and the **Android TV** runtime (`NuvioTV`) is the strictest case. The two
torrent scrapers detect timer support once (`typeof setTimeout === "function" &&
typeof clearTimeout === "function"`) and, when either is missing, skip their
per-request deadline instead of calling a timer that throws `ReferenceError`.
Requiring both halves matters: a host that bridges `setTimeout` but not
`clearTimeout` would otherwise throw when the deadline clears. The host's own
60 s plugin cap still bounds each call, so a slow host costs that provider's
results, never a stuck lookup. Reanime never uses timers at all.

All three scrapers are plain ES5-style code (`var`/`function`, `async`/`await`,
no `?.`, `??`, arrow functions or template literals) and read responses with
`res.text()`/`res.json()`, so nothing else depends on a mobile-only bridge
function.

## Rate limits and request budget

Each provider is bounded on its own; none waits on another.

- **SeaDex Torrents:** two TMDB requests, one AniList search (the romaji title;
  the English title only if that yields no strong match), then up to eight SeaDex
  entry requests in parallel. The common case is one AniList request, which
  matters because AniList rate-limits. A `429` gets one retry after a short pause
  when timers exist.
- **NekoBT Torrents:** two TMDB requests, then up to three media lookups
  (NekoBT splits some shows into one entry per season and renames others), then
  up to four feed pages of 100 for a show, or up to two for a movie. If the feed
  yields nothing, two title-search feed requests run as a fallback. Up to five
  per-torrent file-list lookups then aim packs at the episode; they run in
  parallel and stop once the result list is full. NekoBT does not rate-limit the
  feed the way AniList does, but it drops connections now and then, so each
  request is retried up to three times. NekoBT calls nothing else — no AniList,
  no SeaDex.
- **Reanime:** two TMDB requests, up to three searches, up to four watch pages
  (one per candidate, tried in order and stopped at the first match), one flix
  API request, then the fixed flixcloud chain: page, token, m3u8, decrypt,
  master parse, key, variant parse, audio parse. The live case is ~18 sequential
  requests and 6–8 s; it returns at most one stream because HD-1 and HD-2 are the
  same flixcloud episode. A 4xx is not retried; a network error gets one retry.

## Limits

- SeaDex is a **curated "best release" database, not a full torrent index**.
  Shows or episodes with no entry, or with only private-tracker copies, return
  no SeaDex rows — NekoBT covers those.
- NekoBT lists what its users uploaded; a show or episode nobody uploaded has no
  row. A season pack is aimed at the exact episode file, so batch-only shows such
  as Undead Unluck still play even when the pack is the only source.
- Later seasons are matched through their own AniList entries on the SeaDex
  path, and through the season in the release name on the NekoBT path. A season
  that neither indexes may be missed; the file's own `SxxExx` still prevents a
  wrong episode from being returned.
- Most releases are **softsub MKV** (subtitles as a track inside the file).
  Playback depends on Media3/ExoPlayer supporting the codec (HEVC/x265 is
  common) and rendering the subtitle track.
- A low-seed release buffers on a TV stick; NekoBT rows show their seeder count,
  and zero-seeder rows are never offered.
- Long-running anime are numbered two ways; the absolute episode is derived from
  TMDB's season counts, so a release that restarts numbering inside a batch is
  still matched by its `SxxExx`.
- A season's own arc title (e.g. "Bleach: Thousand-Year Blood War") is matched
  as that season's name, so releases that restart season numbering inside the arc
  still resolve. NekoBT's coverage of long-running shows is patchy: early seasons
  often exist only below 1080p (correctly excluded), later seasons may be
  incomplete packs, and some episodes have no row at all. Those are data gaps,
  not missing plugins — the provider returns exactly what NekoBT has at 1080p+
  with at least one seeder, nothing more.
- Reanime returns **one** stream per episode: HD-1 and HD-2 point at the same
  flixcloud id, so there is nothing to choose between. A show reanime does not
  index, a page with no AniList id, or an episode with no sub server returns no
  Reanime row.
- Reanime depends on **enc-dec.app** for flixcloud decryption. If that service is
  down, Reanime returns nothing; the torrent providers are unaffected.
- Subtitles are normalized by the Reanime addon Worker. If it is down, the
  stream still plays but the subtitle track fails to load; the raw, unstyled
  file is not used as a fallback.
- Reanime's stream URL points at the Worker relay (`/hls/master`), so playback
  needs the Worker reachable as well as enc-dec.app. Segments still come
  straight from the flixcloud CDN with the returned Referer.
- Reanime is **sub-only**. The provider never selects a dub server, and on a sub
  stream it keeps the Japanese audio rendition and drops the English one.

## Files

| File | Purpose |
|------|---------|
| `anime-torrent.js` | SeaDex provider (`getStreams`): TMDB/Kitsu resolve, AniList, SeaDex, file matching |
| `nekobt-torrent.js` | NekoBT provider (`getStreams`): TMDB/Kitsu resolve, NekoBT media id + Torznab feed, release matching |
| `reanime.js` | Reanime provider (`getStreams`): TMDB resolve, reanime search/watch page, flix API, flixcloud decrypt, 1080p HLS + subtitles |
| `manifest.json` | Repository manifest read by Nuvio; registers all three scrapers |
| `selftest.js` | Offline checks for the SeaDex provider |
| `selftest-nekobt.js` | Offline checks for the NekoBT provider |
| `selftest-reanime.js` | Offline checks for the Reanime provider |

Run the self-checks:

```
node selftest.js
node selftest-nekobt.js
node selftest-reanime.js
```

`tools/` is leftover AnimePahe harvesting tooling and is not used by the
installed plugin. `subs/` is left over from the AnimeTosho subtitle-index
feature; the torrent providers do not use it (their MKVs carry their group's
subtitles), and Reanime takes the subtitles its source lists.

## Rollback

The previous providers are in git history:

```
git log --oneline -- anime-torrent.js
```

Restore one with `git checkout <commit> -- anime-torrent.js manifest.json README.md`,
or reset the branch to the tagged AnimePahe backup if you need the older scraper.
