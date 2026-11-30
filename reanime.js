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
//   * the player gets a self-contained m3u8 as a data: URI. Aes128 keys are
//     inlined, segment URLs are absolute, so no relative URL can resolve
//     against the data: base. Only 1080p is returned.
//
// Segments require `Referer: https://flixcloud.cc/`; that header rides on the
// stream result and is applied to every segment request by the player.
// =============================================================================

var REANIME_BASE = "https://reanime.cz";
var ENCDEC_BASE = "https://enc-dec.app/api";
var TMDB_BASE = "https://api.themoviedb.org/3";

var UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";

var REANIME_HEADERS = { "User-Agent": UA, Referer: "https://reanime.cz/" };
var FLIX_HEADERS = { "User-Agent": UA, Referer: "https://flixcloud.cc/" };

// The plugin bridge drops season/episode for anime ids, so a show's own pages
// are the source of truth. Cap the lookups to stay inside Nuvio's 60s budget.
var MAX_CANDIDATE_PAGES = 4;
var MAX_SEARCHES = 3;
var MAX_SUBTITLES = 40;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function toInt(value, fallback) {
    var n = parseInt(value, 10);
    return isNaN(n) ? fallback : n;
}

function absoluteUrl(value, base) {
    var v = String(value || "").trim();
    if (!v) return v;
    if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return v;
    if (v.charAt(0) === "/") {
        var m = String(base).match(/^([a-z][a-z0-9+.-]*:\/\/[^/]+)/i);
        return (m ? m[1] : "") + v;
    }
    return String(base).replace(/[?#].*$/, "").replace(/[^/]*$/, "") + v;
}

function innerUrl(parseUrl) {
    var m = String(parseUrl || "").match(/[?&]url=([^&]+)/);
    if (!m) return null;
    try {
        return decodeURIComponent(m[1]);
    } catch (e) {
        return null;
    }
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
            if (res.status >= 400 && res.status < 500) break;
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
// Base64 / data URI. btoa is latin1-only, so encode UTF-8 bytes explicitly.
// ---------------------------------------------------------------------------

var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function utf8Bytes(value) {
    var text = String(value);
    var out = [];
    for (var i = 0; i < text.length; i++) {
        var c = text.charCodeAt(i);
        if (c < 0x80) {
            out.push(c);
        } else if (c < 0x800) {
            out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
        } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
            var next = text.charCodeAt(++i);
            var cp = 0x10000 + ((c - 0xd800) << 10) + (next - 0xdc00);
            out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        } else {
            out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        }
    }
    return out;
}

function base64OfBytes(bytes) {
    var out = "";
    for (var i = 0; i < bytes.length; i += 3) {
        var a = bytes[i];
        var hasB = i + 1 < bytes.length;
        var hasC = i + 2 < bytes.length;
        var b = hasB ? bytes[i + 1] : 0;
        var c = hasC ? bytes[i + 2] : 0;
        out += B64.charAt(a >> 2);
        out += B64.charAt(((a & 3) << 4) | (b >> 4));
        out += hasB ? B64.charAt(((b & 15) << 2) | (c >> 6)) : "=";
        out += hasC ? B64.charAt(c & 63) : "=";
    }
    return out;
}

function dataUri(mime, text) {
    return dataUriBytes(mime, utf8Bytes(text));
}

function dataUriBytes(mime, bytes) {
    return "data:" + mime + ";base64," + base64OfBytes(bytes);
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

        if (isMovie) return { anilist: w.anilist, mal: w.mal, episode: 1, slug: w.slug };

        if (w.season === toInt(season, 1)) {
            return { anilist: w.anilist, mal: w.mal, episode: toInt(episode, 1), slug: w.slug };
        }
        // One entry can span the whole show (external_seasons.tmdb = 0, e.g.
        // One Piece); the site numbers its episodes continuously there.
        if (w.season === 0) {
            var absolute = absoluteEpisodeFrom(info.seasons, toInt(season, 1), toInt(episode, 1));
            return {
                anilist: w.anilist,
                mal: w.mal,
                episode: absolute || toInt(episode, 1),
                slug: w.slug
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

function attribute(line, name) {
    var m = String(line || "").match(new RegExp(name + '="([^"]*)"'));
    return m ? m[1] : null;
}

/**
 * Inline the AES key (16 bytes) so no relative URL resolves against data:,
 * and make any relative init-segment URL absolute against the original
 * playlist. (The current flixcloud playlists have neither relative segments
 * nor EXT-X-MAP, but a future one must not silently break.)
 */
function rewritePlaylist(playlist, keyUri, originalUrl) {
    var lines = playlist.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (line.indexOf("#EXT-X-KEY") === 0 && !/METHOD=NONE/.test(line) && line.indexOf('URI="data:') === -1) {
            if (keyUri) lines[i] = line.replace(/URI="[^"]*"/, 'URI="' + keyUri + '"');
        } else if (line.indexOf("#EXT-X-MAP") === 0 && originalUrl) {
            lines[i] = line.replace(/URI="([^"]*)"/, function (_, uri) {
                return 'URI="' + absoluteUrl(uri, originalUrl) + '"';
            });
        }
    }
    return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Result building
// ---------------------------------------------------------------------------

function subtitleList(raw) {
    var out = [];
    for (var i = 0; i < raw.length && out.length < MAX_SUBTITLES; i++) {
        var row = raw[i] || {};
        var url = String(row.url || "");
        if (!url || url.indexOf("http") !== 0) continue;
        var label = String(row.language || row.format || "Unknown").trim();
        out.push({
            id: url,
            url: url,
            // "English (ASS / Main)" -> language "English", name keeps the format.
            language: label.replace(/\s*\(.*$/, "").trim() || "Unknown",
            name: label || "Subtitle"
        });
    }
    return out;
}

/**
 * Turn one flixcloud episode page into a single 1080p stream whose playlists
 * are data: URIs. Returns null when the source has no 1080p variant.
 */
async function buildStream(link, serverName, showTitle, episodeLabel) {
    var source = await decryptMaster(link);
    var lines = source.master.split(/\r?\n/);

    var variantLine = -1;
    for (var i = 0; i < lines.length; i++) {
        if (lines[i].indexOf("#EXT-X-STREAM-INF") !== 0) continue;
        var res = resolutionOf(lines[i]);
        if (res && res.height === 1080) {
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

    var variantOriginal = innerUrl(variantParseUrl);
    var keyUrl = variantOriginal
        ? variantOriginal.replace(/[?#].*$/, "").replace(/[^/]*$/, "") + "key.bin"
        : null;

    // One 16-byte key per stream, shared by the video and audio playlists.
    var keyUri = keyUrl;
    if (keyUrl) {
        try {
            var keyResponse = await fetch(keyUrl, { headers: FLIX_HEADERS });
            if (keyResponse.ok) {
                var keyBytes = new Uint8Array(await keyResponse.arrayBuffer());
                if (keyBytes.length === 16) keyUri = dataUriBytes("application/octet-stream", keyBytes);
            }
        } catch (e) {
            console.error("[reanime] key unavailable, falling back to its URL: " + (e && e.message));
        }
    }

    var variantPlaylist = await fetchPlainPlaylist(variantParseUrl, source.wPayload);
    variantPlaylist = rewritePlaylist(variantPlaylist, keyUri, variantOriginal);
    var variantData = dataUri("application/vnd.apple.mpegurl", variantPlaylist);

    // The sub experience is the Japanese audio rendition; drop the dub.
    var audioLine = null;
    for (var a = 0; a < lines.length; a++) {
        var candidate = lines[a];
        if (candidate.indexOf("#EXT-X-MEDIA") !== 0 || !/TYPE=AUDIO/.test(candidate)) continue;
        if (/DEFAULT=YES/.test(candidate) || !audioLine) audioLine = candidate;
        if (/DEFAULT=YES/.test(candidate)) break;
    }

    var audioData = null;
    if (audioLine) {
        var audioUri = attribute(audioLine, "URI");
        if (audioUri) {
            var audio = await fetchPlainPlaylist(audioUri, source.wPayload);
            audio = rewritePlaylist(audio, keyUri, innerUrl(audioUri));
            audioData = dataUri("application/vnd.apple.mpegurl", audio);
        }
    }

    var out = [];
    var keepVariant = false;
    for (var k = 0; k < lines.length; k++) {
        var line = lines[k];
        if (line.indexOf("#EXT-X-MEDIA") === 0) {
            if (line !== audioLine) continue;
            out.push(audioData ? line.replace(/URI="[^"]*"/, 'URI="' + audioData + '"') : line);
            continue;
        }
        if (line.indexOf("#EXT-X-STREAM-INF") === 0) {
            var r = resolutionOf(line);
            keepVariant = !!r && r.height === 1080;
            if (keepVariant) out.push(line);
            continue;
        }
        if (line && line.charAt(0) !== "#") {
            if (keepVariant) {
                out.push(variantData);
                keepVariant = false;
            }
            continue;
        }
        out.push(line);
    }

    var masterData = dataUri("application/vnd.apple.mpegurl", out.join("\n"));
    return {
        name: "Reanime " + serverName + " (Sub)",
        title: showTitle + (episodeLabel ? " " + episodeLabel : ""),
        url: masterData,
        quality: "1080p",
        provider: "reanime",
        language: "Sub",
        type: "hls",
        headers: { Referer: "https://flixcloud.cc/", "User-Agent": UA },
        subtitles: subtitleList(source.subtitles)
    };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function episodeLinks(anilist, mal, episode) {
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
        if (String(s.dataType || "").toLowerCase() !== "sub") continue;
        if (!s.dataLink || links.some(function (x) { return x.link === s.dataLink; })) continue;
        links.push({ link: s.dataLink, name: String(s.serverName || "HD") });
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

        var links = await episodeLinks(entry.anilist, entry.mal, entry.episode);
        console.log(
            "[reanime] S" + toInt(season, 1) + "E" + toInt(episode, 1) +
            " slug=" + entry.slug + " ep=" + entry.episode + " servers=" + links.length
        );

        var label = isMovie ? "" : "S" + toInt(season, 1) + "E" + toInt(episode, 1);
        for (var i = 0; i < links.length; i++) {
            try {
                var stream = await buildStream(links[i].link, links[i].name, info.titles[0], label);
                if (stream) {
                    results.push(stream);
                    break; // HD-1 and HD-2 serve the same episode
                }
            } catch (e) {
                console.error("[reanime] " + links[i].name + " failed: " + (e && e.message));
            }
        }
    } catch (e) {
        console.error("[reanime] getStreams error:", (e && e.message) || e, (e && e.stack) || "");
    }
    return results;
}

module.exports = { getStreams };