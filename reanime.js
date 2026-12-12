// =============================================================================
// Reanime (sub) - NuvioTV plugin (QuickJS / PluginRuntime)
//
// Streaming (not torrent) provider for the sub sources indexed by reanime.cz.
//
// Pipeline:
//   content id (TMDB / IMDb / Kitsu) -> TMDB titles (+ season episode counts)
//     -> reanime search -> the watch page for this show and season
//     -> /api/flix/<anilist>/<ep> -> the flixcloud pages for this episode
//     -> decrypted 1080p HLS playlist + every subtitle the page lists
//
// Two things make this different from a normal HLS scraper:
//
//   * flixcloud obfuscates every playlist response (base64 + XOR with a key
//     that a WebAssembly function derives on each page load). QuickJS has no
//     WebAssembly, so the provider asks enc-dec.app to run the page's own
//     decryption (the same service the CloudStream plugin uses).
//   * the playlists come back through a small relay (WORKER_BASE). flixcloud
//     names its AES key as a relative `key.bin`, which a player resolves
//     against enc-dec.app and 404s; mpv also treats `data:` as a file path and
//     skips AES for `data://`. The relay resolves that URI against the real CDN
//     url. Only 1080p and the Japanese audio rendition are returned.
//
// Segments require `Referer: https://flixcloud.cc/`; that header rides on the
// stream result and is applied to every segment request by the player.
// =============================================================================

var REANIME_BASE = "https://reanime.cz";
var ENCDEC_BASE = "https://enc-dec.app/api";
var TMDB_BASE = "https://api.themoviedb.org/3";

// Playlist relay (the /hls routes on the same Worker as the Reanime subtitle
// addon). flixcloud names its AES key as a relative `key.bin`, which a player
// resolves against enc-dec.app and 404s; mpv also refuses `data:` playlists and
// skips AES for `data://`. The relay serves the playlists with that URL fixed.
var WORKER_BASE = "https://reanime-subs.shivam7042263411.workers.dev";

var UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";

var REANIME_HEADERS = { "User-Agent": UA, Referer: "https://reanime.cz/" };
var FLIX_HEADERS = { "User-Agent": UA, Referer: "https://flixcloud.cc/" };

// The plugin bridge drops season/episode for anime ids, so a show's own pages
// are the source of truth. Cap the lookups to stay inside Nuvio's 60s budget.
var MAX_CANDIDATE_PAGES = 4;
var MAX_SEARCHES = 3;
var MAX_SUBTITLES = 8;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function toInt(value, fallback) {
    var n = parseInt(value, 10);
    return isNaN(n) ? fallback : n;
}

function isPositiveInt(value) {
    var n = parseInt(value, 10);
    return !isNaN(n) && n > 0;
}

// ---------------------------------------------------------------------------
// HTTP
//
// No setTimeout/AbortController: the Android TV sandbox has neither, and the
// host's own 60s cap already bounds a blocked request.
// ---------------------------------------------------------------------------

async function request(url, options, label, attempts) {
    attempts = attempts || 2;
    var last = null;
    for (var attempt = 0; attempt < attempts; attempt++) {
        try {
            var res = await fetch(url, options);
            if (res.ok) return res;
            last = new Error(label + " HTTP " + res.status);
            // 403/429 from these Cloudflare-fronted hosts are momentary throttles,
            // not bad credentials, so retry them like 5xx. Any other 4xx is final.
            if (res.status >= 400 && res.status < 500 && res.status !== 403 && res.status !== 429) break;
        } catch (e) {
            last = e;
        }
    }
    throw last || new Error(label + " failed");
}

async function getText(url, headers, label, attempts) {
    var res = await request(url, { headers: headers }, label, attempts);
    return await res.text();
}

async function getJson(url, headers, label, attempts) {
    var res = await request(url, { headers: headers }, label, attempts);
    return await res.json();
}

async function postJson(url, body, label) {
    var res = await request(
        url,
        {
            method: "POST",
            headers: { "Content-Type": "application/json", "User-Agent": UA },
            body: JSON.stringify(body)
        },
        label
    );
    var json = await res.json();
    if (json && json.status === 200 && json.result) return json.result;
    throw new Error(label + " rejected: " + (json && (json.error || json.status)));
}

// ---------------------------------------------------------------------------
// TMDB
// ---------------------------------------------------------------------------

async function tmdbJson(path) {
    var key = typeof TMDB_API_KEY !== "undefined" && TMDB_API_KEY ? TMDB_API_KEY : "";
    if (!key) throw new Error("TMDB_API_KEY is not configured in the Nuvio build");
    var url =
        TMDB_BASE +
        path +
        (path.indexOf("?") === -1 ? "?" : "&") +
        "api_key=" +
        encodeURIComponent(key) +
        "&language=en-US";
    return await getJson(url, { Accept: "application/json" }, "TMDB " + path, 3);
}

/** English/original/JP alternative titles and per-season episode counts. */
async function getTmdbInfo(tmdbId, mediaType) {
    var kind = String(mediaType || "").toLowerCase() === "movie" ? "movie" : "tv";
    var data = await tmdbJson("/" + kind + "/" + encodeURIComponent(tmdbId));

    var titles = [];
    function add(value) {
        if (value && titles.indexOf(value) === -1) titles.push(value);
    }
    add(data.name || data.title);
    add(data.original_name || data.original_title);

    var seasons = [];
    if (Array.isArray(data.seasons)) {
        for (var i = 0; i < data.seasons.length; i++) {
            var row = data.seasons[i] || {};
            seasons.push({ n: toInt(row.season_number, 0), c: toInt(row.episode_count, 0) });
        }
    }

    try {
        var alt = await tmdbJson("/" + kind + "/" + encodeURIComponent(tmdbId) + "/alternative_titles");
        var rows = (alt && (alt.results || alt.titles)) || [];
        for (var j = 0; j < rows.length; j++) {
            var title = rows[j] && rows[j].title;
            if (title && /^[\x20-\x7e]+$/.test(String(title))) add(title);
        }
    } catch (e) {
        console.error("[reanime] alternative titles unavailable: " + (e && e.message));
    }

    return { kind: kind, tmdbId: String(tmdbId), titles: titles, seasons: seasons };
}

/** Fold an IMDb/Kitsu id into a TMDB number the way the other providers do. */
async function resolveContent(contentId, mediaType) {
    var raw = String(contentId == null ? "" : contentId).trim();

    var kitsu = raw.match(/^kitsu:(\d+)/);
    if (kitsu) {
        var body = await getJson(
            "https://kitsu.io/api/edge/anime/" + encodeURIComponent(kitsu[1]),
            { Accept: "application/vnd.api+json" },
            "Kitsu"
        );
        var attrs = (body && body.data && body.data.attributes) || {};
        var t = attrs.titles || {};
        return {
            kind: "tv",
            tmdbId: null,
            titles: [t.en_jp, attrs.canonicalTitle, t.en].filter(function (v, i, a) {
                return v && a.indexOf(v) === i;
            }),
            seasons: []
        };
    }

    var imdb = raw.match(/^(tt\d+)/);
    if (imdb) {
        var found = await tmdbJson("/find/" + encodeURIComponent(imdb[1]) + "?external_source=imdb_id");
        var wantMovie = String(mediaType || "").toLowerCase() === "movie";
        var tv = (found && found.tv_results) || [];
        var movies = (found && found.movie_results) || [];
        var pick = wantMovie ? movies[0] || tv[0] : tv[0] || movies[0];
        if (!pick || !pick.id) throw new Error("No TMDB match for " + imdb[1]);
        return await getTmdbInfo(String(pick.id), mediaType);
    }

    var tmdb = raw.match(/^(?:tmdb[\/:])?(\d+)$/);
    if (tmdb) return await getTmdbInfo(tmdb[1], mediaType);

    throw new Error("unsupported content id: " + raw);
}

/** Absolute episode from TMDB's per-season counts (long-running shows). */
function absoluteEpisodeFrom(seasons, season, episode) {
    if (!seasons || !seasons.length || !(season > 1)) return null;
    var sum = 0;
    for (var i = 0; i < seasons.length; i++) {
        var s = seasons[i] || {};
        if (s.n >= 1 && s.n < season) sum += toInt(s.c, 0);
    }
    return sum > 0 ? sum + episode : null;
}

// ---------------------------------------------------------------------------
// Reanime: search, then the watch page that owns this episode
// ---------------------------------------------------------------------------

async function searchSlugs(title) {
    var html = await getText(
        REANIME_BASE + "/search?q=" + encodeURIComponent(title),
        REANIME_HEADERS,
        "reanime search"
    );
    var slugs = [];
    var re = /href="\/anime\/([a-z0-9-]+)"/g;
    var m;
    while ((m = re.exec(html))) {
        if (slugs.indexOf(m[1]) === -1) slugs.push(m[1]);
    }
    return slugs;
}

/** Slug markers first ("...-season-2"), so a blind first page is rarely wrong. */
function orderCandidates(slugs, season) {
    var want = toInt(season, 1);
    var marker = new RegExp("-season-" + want + "(?:-|$)");
    var anySeason = /-season-\d+(?:-|$)/;
    var first = [];
    var rest = [];
    for (var i = 0; i < slugs.length; i++) {
        var hit = want > 1 ? marker.test(slugs[i]) : !anySeason.test(slugs[i]);
        (hit ? first : rest).push(slugs[i]);
    }
    return first.concat(rest);
}

/**
 * The watch page carries the ids and the TMDB season this entry represents.
 * `external_seasons.tmdb` is the season number, or 0 when one entry spans the
 * whole show (One Piece), where the site numbers episodes continuously.
 * `season` is null when the page has no mapping at all, so it is never mistaken
 * for a whole-show entry.
 */
async function watchInfo(slug) {
    var html = await getText(REANIME_BASE + "/watch/" + slug, REANIME_HEADERS, "reanime watch");
    // Scope to the page's own anime object: recommendation cards can carry
    // other shows' ids elsewhere in the same document.
    var at = html.indexOf("data:{anime:");
    if (at < 0) at = html.indexOf("{anime:");
    var region = at >= 0 ? html.slice(at, at + 20000) : html;
    function num(re) {
        var m = region.match(re);
        return m ? toInt(m[1], 0) : 0;
    }
    var seasonMatch = region.match(/external_seasons\s*:\s*\{[^}]*?tmdb\s*:\s*(\d+)/);
    return {
        slug: slug,
        tmdbId: num(/(?:themoviedb_id|"themoviedb_id")\s*:\s*(\d+)/),
        anilist: num(/(?:anilist_id|"anilist_id")\s*:\s*(\d+)/),
        mal: num(/(?:mal_id|"mal_id")\s*:\s*(\d+)/),
        season: seasonMatch ? toInt(seasonMatch[1], 0) : null
    };
}

async function findEntry(info, season, episode, isMovie) {
    var titles = info.titles.slice(0, MAX_SEARCHES);
    var slugs = [];
    for (var t = 0; t < titles.length; t++) {
        try {
            var found = await searchSlugs(titles[t]);
            for (var i = 0; i < found.length; i++) {
                if (slugs.indexOf(found[i]) === -1) slugs.push(found[i]);
            }
        } catch (e) {
            console.error("[reanime] search failed for " + titles[t] + ": " + (e && e.message));
        }
        if (slugs.length >= 12) break;
    }

    var wanted = orderCandidates(slugs, season).slice(0, MAX_CANDIDATE_PAGES);
    for (var n = 0; n < wanted.length; n++) {
        var w;
        try {
            w = await watchInfo(wanted[n]);
        } catch (e) {
            console.error("[reanime] watch page failed for " + wanted[n] + ": " + (e && e.message));
            continue;
        }
        // The site's flix API needs the AniList id; a MAL-only page cannot
        // serve streams through it.
        if (!w.anilist) continue;

        if (w.tmdbId && info.tmdbId && String(w.tmdbId) !== String(info.tmdbId)) continue;

        if (isMovie) return { anilist: w.anilist, mal: w.mal, episode: 1, slug: w.slug, tmdb: w.tmdbId };

        if (w.season === toInt(season, 1)) {
            return { anilist: w.anilist, mal: w.mal, episode: toInt(episode, 1), slug: w.slug, tmdb: w.tmdbId };
        }
        // One entry can span the whole show (external_seasons.tmdb = 0, e.g.
        // One Piece); the site numbers its episodes continuously there.
        if (w.season === 0) {
            var absolute = absoluteEpisodeFrom(info.seasons, toInt(season, 1), toInt(episode, 1));
            return {
                anilist: w.anilist,
                mal: w.mal,
                episode: absolute || toInt(episode, 1),
                slug: w.slug,
                tmdb: w.tmdbId
            };
        }
        // A page that maps to a different season is the wrong show entry; never
        // fall back to it, or a sequel could serve another season's episode.
    }
    return null;
}

// ---------------------------------------------------------------------------
// flixcloud: page data -> decrypted playlist
// ---------------------------------------------------------------------------

/** The page renders `data: [null,null,{type:"data",data:{...}}]` as a JS literal. */
function extractFlixData(html) {
    var at = String(html).indexOf("data: [");
    if (at < 0) throw new Error("flixcloud page has no data literal");
    var start = String(html).indexOf("[", at);
    var depth = 0;
    var end = -1;
    var quote = null;
    var esc = false;
    var text = String(html);
    for (var i = start; i < text.length; i++) {
        var c = text.charAt(i);
        if (quote) {
            if (esc) esc = false;
            else if (c === "\\") esc = true;
            else if (c === quote) quote = null;
            continue;
        }
        if (c === '"' || c === "'") {
            quote = c;
            continue;
        }
        if (c === "[" || c === "{") depth++;
        else if (c === "]" || c === "}") {
            depth--;
            if (depth === 0) {
                end = i;
                break;
            }
        }
    }
    if (end < 0) throw new Error("flixcloud data literal is unterminated");
    var arr = parseLiteral(text.slice(start, end + 1));
    var data = arr && arr[2] && arr[2].data;
    if (!data) throw new Error("flixcloud data literal has no payload");
    return data;
}

/**
 * Parse the page's data literal as data only. The page is remote and the plugin
 * has TMDB_API_KEY in scope, so the literal is never eval'd: only arrays,
 * objects, strings, numbers, booleans and null are accepted. Anything else
 * (a call, a template literal, a regex) throws and the stream is skipped.
 *
 * It also covers the literals a bundler emits: `!0`/`!1`, `undefined` and
 * `void 0`.
 */
function parseLiteral(text) {
    var i = 0;

    function fail(what) {
        throw new Error("flixcloud literal: " + what + " at " + i);
    }
    function ws() {
        while (i < text.length && /\s/.test(text.charAt(i))) i++;
    }
    function value() {
        ws();
        var c = text.charAt(i);
        if (c === "{") return objectValue();
        if (c === "[") return arrayValue();
        if (c === '"' || c === "'") return stringValue();
        if (c === "-" || (c >= "0" && c <= "9")) return numberValue();
        if (c === "!") {
            if (text.substr(i, 2) === "!0") { i += 2; return true; }
            if (text.substr(i, 2) === "!1") { i += 2; return false; }
            fail("unexpected !");
        }
        if (text.substr(i, 4) === "true") { i += 4; return true; }
        if (text.substr(i, 5) === "false") { i += 5; return false; }
        if (text.substr(i, 4) === "null" || text.substr(i, 9) === "undefined") {
            i += text.substr(i, 9) === "undefined" ? 9 : 4;
            return null;
        }
        if (text.substr(i, 6) === "void 0") { i += 6; return null; }
        fail("unexpected " + c);
    }
    function objectValue() {
        var out = {};
        i++;
        ws();
        if (text.charAt(i) === "}") { i++; return out; }
        while (true) {
            ws();
            var key = text.charAt(i) === '"' || text.charAt(i) === "'" ? stringValue() : keyName();
            ws();
            if (text.charAt(i) !== ":") fail("expected :");
            i++;
            out[key] = value();
            ws();
            var close = text.charAt(i++);
            if (close === "}") return out;
            if (close !== ",") fail("expected , or }");
            ws();
            if (text.charAt(i) === "}") { i++; return out; }
        }
    }
    function arrayValue() {
        var out = [];
        i++;
        ws();
        if (text.charAt(i) === "]") { i++; return out; }
        while (true) {
            out.push(value());
            ws();
            var close = text.charAt(i++);
            if (close === "]") return out;
            if (close !== ",") fail("expected , or ]");
            ws();
            if (text.charAt(i) === "]") { i++; return out; }
        }
    }
    function keyName() {
        var m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(text.slice(i));
        if (!m) fail("bad key");
        i += m[0].length;
        return m[0];
    }
    function numberValue() {
        var m = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(i));
        if (!m) fail("bad number");
        i += m[0].length;
        return Number(m[0]);
    }
    function stringValue() {
        var quote = text.charAt(i++);
        var out = "";
        while (i < text.length) {
            var c = text.charAt(i++);
            if (c === "\\") {
                var e = text.charAt(i++);
                if (e === "n") out += "\n";
                else if (e === "r") out += "\r";
                else if (e === "t") out += "\t";
                else if (e === "b") out += "\b";
                else if (e === "f") out += "\f";
                else if (e === "u") { out += String.fromCharCode(parseInt(text.substr(i, 4), 16)); i += 4; }
                else out += e === "x" ? String.fromCharCode(parseInt(text.substr(i, 2), 16)) : e;
                if (e === "x") i += 2;
            } else if (c === quote) {
                return out;
            } else {
                out += c;
            }
        }
        fail("unterminated string");
    }

    var result = value();
    ws();
    if (i !== text.length) fail("trailing data");
    return result;
}

async function decryptMaster(link) {
    var html = await getText(link, REANIME_HEADERS, "flixcloud page");
    var data = extractFlixData(html);
    var subtitles = Array.isArray(data.subtitles) ? data.subtitles : [];

    // enc-dec.app runs the page's own WebAssembly, which QuickJS cannot.
    var payload = {};
    for (var key in data) {
        if (key === "subtitles") continue;
        if (Object.prototype.hasOwnProperty.call(data, key)) payload[key] = data[key];
    }

    var token = await postJson(ENCDEC_BASE + "/dec-flixcloud?type=token", { data: payload }, "flixcloud token");
    var streamResponse = await getJson(
        "https://flixcloud.cc/api/m3u8/" + token.token,
        FLIX_HEADERS,
        "flixcloud stream"
    );
    var stream = await postJson(
        ENCDEC_BASE + "/dec-flixcloud?type=stream",
        { data: { context: token.context, stream_response: streamResponse } },
        "flixcloud decrypt"
    );
    var master = await fetchPlainPlaylist(stream.stream, stream.context.w_payload);
    return { master: master, subtitles: subtitles, wPayload: stream.context.w_payload };
}

async function fetchPlainPlaylist(parseUrl, wPayload) {
    var url =
        ENCDEC_BASE +
        "/parse-flixcloud?url=" +
        encodeURIComponent(parseUrl) +
        "&w_payload=" +
        encodeURIComponent(wPayload);
    var text = await getText(url, { "User-Agent": UA }, "flixcloud manifest");
    if (text.indexOf("#EXTM3U") !== 0) throw new Error("flixcloud manifest is still obfuscated");
    return text;
}

function resolutionOf(streamInfLine) {
    var m = String(streamInfLine || "").match(/RESOLUTION=(\d+)x(\d+)/);
    return m ? { width: toInt(m[1], 0), height: toInt(m[2], 0) } : null;
}

// Letterboxed 1080p masters (1920x816, 1920x800) are 1080p-class; the frame
// itself is 816/800 rows because of the matte. Count the width too, exactly as
// Vidly does, or those episodes look like they have no 1080p variant at all.
function is1080pVariant(streamInfLine) {
    var res = resolutionOf(streamInfLine);
    if (!res) return false;
    var height = Math.max(res.height, Math.round((res.width * 9) / 16));
    return height >= 1080 && height < 1440;
}

function attribute(line, name) {
    var m = String(line || "").match(new RegExp(name + '="([^"]*)"'));
    return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Result building
// ---------------------------------------------------------------------------

// flixcloud lists several English tracks and the signs-and-songs one comes
// first. Nuvio auto-selects the first English track, so returning that order
// shows OP/ED typesetting with almost no dialogue — which reads as "the plugin
// never scraped subtitles". Keep English full-dialogue ASS/SSA only (falling
// back to a signs track when a page has nothing else), prefer the page's
// default track, and serve each file through the Worker so its position and
// size are fixed across releases.
var SUBTITLE_FORMAT = /\.(ass|ssa)(?:[?#]|$)/i;
var SUBTITLE_SIGN =
    /\b(sign|signs|song|songs|op|ed|opening|ending|karaoke|typeset|credit|credits|lyric|lyrics|honorifics?|forced)\b/i;

function subtitleEntry(row) {
    var url = String(row.url || "");
    if (!/^https?:\/\//i.test(url) || !SUBTITLE_FORMAT.test(url)) return null;
    var label = String(row.language || "").trim();
    if (!/^english\b/i.test(label)) return null;
    var ext = /\.ssa(?:[?#]|$)/i.test(url) ? ".ssa" : ".ass";
    return {
        source: url,
        url: WORKER_BASE + "/sub/" + encodeURIComponent(url) + ext,
        name: label,
        full: !SUBTITLE_SIGN.test(label),
        isDefault: row.default === true
    };
}

function subtitleList(raw) {
    var full = [];
    var signs = [];
    var seen = {};
    for (var i = 0; i < raw.length && i < 200; i++) {
        var entry = subtitleEntry(raw[i] || {});
        if (!entry || seen[entry.url]) continue;
        seen[entry.url] = true;
        (entry.full ? full : signs).push(entry);
    }
    var chosen = full.length ? full : signs;
    if (chosen.length > MAX_SUBTITLES) chosen = chosen.slice(0, MAX_SUBTITLES);
    chosen.sort(function (a, b) {
        return (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0);
    });
    var out = [];
    for (var j = 0; j < chosen.length; j++) {
        out.push({
            id: chosen[j].url,
            url: chosen[j].url,
            language: "English",
            name: chosen[j].name || "English (Dialogue)"
        });
    }
    return out;
}

/**
 * Turn one flixcloud episode page into a single 1080p stream served through the
 * relay (WORKER_BASE). Returns null when the source has no 1080p variant.
 * If isDub is true, picks the English audio track and labels the stream as Dub.
 */
async function buildStream(link, serverName, showTitle, episodeLabel, isDub) {
    var source = await decryptMaster(link);
    var lines = source.master.split(/\r?\n/);

    var variantLine = -1;
    for (var i = 0; i < lines.length; i++) {
        if (lines[i].indexOf("#EXT-X-STREAM-INF") !== 0) continue;
        if (is1080pVariant(lines[i])) {
            variantLine = i;
            break;
        }
    }
    if (variantLine < 0) return null;

    var variantParseUrl = null;
    for (var j = variantLine + 1; j < lines.length; j++) {
        var row = lines[j].trim();
        if (!row || row.charAt(0) === "#") continue;
        variantParseUrl = row;
        break;
    }
    if (!variantParseUrl) return null;

    // Pick audio: Japanese for sub, English for dub.
    var audioLine = null;
    var wantLang = isDub ? "eng" : "jpn";
    for (var a = 0; a < lines.length; a++) {
        var candidate = lines[a];
        if (candidate.indexOf("#EXT-X-MEDIA") !== 0 || !/TYPE=AUDIO/.test(candidate)) continue;
        var lang = attribute(candidate, "LANGUAGE");
        if (lang && lang.toLowerCase() === wantLang) {
            audioLine = candidate;
            break;
        }
        if (!audioLine && (/DEFAULT=YES/.test(candidate) || !audioLine)) audioLine = candidate;
    }

    // Hand the chosen 1080p video + selected audio playlists to the relay.
    var url;
    if (audioLine && attribute(audioLine, "URI")) {
        url =
            WORKER_BASE +
            "/hls/master?m=" +
            encodeURIComponent(audioLine) +
            "&s=" +
            encodeURIComponent(lines[variantLine]) +
            "&v=" +
            encodeURIComponent(variantParseUrl);
    } else {
        url = WORKER_BASE + "/hls/pl?u=" + encodeURIComponent(variantParseUrl);
    }

    var label = isDub ? "Dub" : "Sub";
    var lang = isDub ? "English" : "Sub";

    return {
        name: "Reanime " + serverName + " (" + label + ")",
        title: showTitle + (episodeLabel ? " " + episodeLabel : ""),
        url: url,
        quality: "1080p",
        provider: "reanime",
        language: lang,
        type: "hls",
        headers: { Referer: "https://flixcloud.cc/", "User-Agent": UA },
        subtitles: subtitleList(source.subtitles)
    };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function episodeLinks(anilist, mal, episode, includeDub) {
    var url =
        REANIME_BASE +
        "/api/flix/" +
        encodeURIComponent(anilist || 0) +
        "/" +
        encodeURIComponent(episode);
    if (mal) url += "?mal=" + encodeURIComponent(mal);
    var body = await getJson(url, { Accept: "application/json", "User-Agent": UA, Referer: "https://reanime.cz/" }, "reanime flix");
    var servers = (body && body.servers) || [];
    var links = [];
    for (var i = 0; i < servers.length; i++) {
        var s = servers[i] || {};
        var dt = String(s.dataType || "").toLowerCase();
        if (!includeDub && dt !== "sub") continue;
        if (includeDub && dt !== "sub" && dt !== "dub") continue;
        if (!s.dataLink || links.some(function (x) { return x.link === s.dataLink && x.type === dt; })) continue;
        links.push({ link: s.dataLink, name: String(s.serverName || "HD"), type: dt });
    }
    return links;
}

async function getStreams(tmdbId, mediaType, season, episode) {
    var results = [];
    var isMovie = String(mediaType || "").toLowerCase() === "movie";
    try {
        var info = await resolveContent(tmdbId, mediaType);
        if (!info.titles.length) {
            console.error("[reanime] no searchable title for " + mediaType + " " + tmdbId);
            return results;
        }

        var entry = await findEntry(info, toInt(season, 1), toInt(episode, 1), isMovie);
        if (!entry) {
            console.log("[reanime] no reanime page for " + info.titles[0] + " S" + season + "E" + episode);
            return results;
        }

        // Chinese anime (donghua) get both sub and dub; Japanese anime get sub only.
        var isChinese = false;
        if (entry.tmdb && isPositiveInt(entry.tmdb)) {
            try {
                var tmdbInfo = await getJson(TMDB_BASE + "/tv/" + encodeURIComponent(entry.tmdb) + "?api_key=" + TMDB_API_KEY, { Accept: "application/json" }, "tmdb lang");
                isChinese = tmdbInfo && tmdbInfo.original_language === "zh";
            } catch (e) {}
        }

        var links = await episodeLinks(entry.anilist, entry.mal, entry.episode, isChinese);
        console.log(
            "[reanime] S" + toInt(season, 1) + "E" + toInt(episode, 1) +
            " slug=" + entry.slug + " ep=" + entry.episode + " servers=" + links.length + (isChinese ? " (zh: sub+dub)" : "")
        );

        var label = isMovie ? "" : "S" + toInt(season, 1) + "E" + toInt(episode, 1);
        var seenServer = {};
        for (var i = 0; i < links.length; i++) {
            var l = links[i];
            var key = l.name + "|" + l.type;
            if (seenServer[key]) continue;
            seenServer[key] = true;
            try {
                var stream = await buildStream(l.link, l.name, info.titles[0], label, l.type === "dub");
                if (stream) {
                    results.push(stream);
                }
            } catch (e) {
                console.error("[reanime] " + l.name + " failed: " + (e && e.message));
            }
        }
    } catch (e) {
        console.error("[reanime] getStreams error:", (e && e.message) || e, (e && e.stack) || "");
    }
    return results;
}

module.exports = { getStreams };