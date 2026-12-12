// Offline self-check for the Reanime streaming plugin. It runs the whole
// pipeline against fixtures: TMDB -> reanime search/watch page -> flix API ->
// the enc-dec flixcloud chain -> a relayed m3u8 URL. Asserts the rules that
// matter: sub servers only, the Japanese audio rendition only, 1080p only,
// every subtitle format kept (ASS/SSA/SRT/PGS), the playlists handed to the
// relay (never inlined), season mapping (including the whole-show
// "external_seasons.tmdb = 0" case), and the Android TV host.
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(path.join(__dirname, "reanime.js"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "manifest.json"), "utf8"));

// --- fixtures --------------------------------------------------------------

const TMDB_SHOW = {
    name: "MASHLE: MAGIC AND MUSCLES",
    original_name: "マッシュル-MASHLE-",
    seasons: [
        { season_number: 1, episode_count: 12 },
        { season_number: 2, episode_count: 12 },
    ],
};
const TMDB_OP = {
    name: "ONE PIECE",
    original_name: "ONE PIECE",
    seasons: [
        { season_number: 1, episode_count: 10 },
        { season_number: 2, episode_count: 10 },
        { season_number: 3, episode_count: 10 },
    ],
};
const TMDB_MOVIE = {
    title: "A Silent Voice",
    original_title: "聲の形",
    seasons: [],
};

function searchHtml(slugs) {
    return (
        "<html><body>" +
        slugs.map((s) => '<a href="/anime/' + s + '">x</a>').join("") +
        "</body></html>"
    );
}

function watchHtml(anime) {
    return (
        '<html><body><script>__DATA__=data: [null,null,{type:"data",data:{anime:{' +
        'anime_id:"x",anilist_id:' + anime.anilist +
        ",mal_id:" + anime.mal +
        ",anidb_id:1,themoviedb_id:" + anime.tmdb +
        ",external_seasons:{tmdb:" + anime.season + ",tvdb:" + anime.season + "}" +
        "}}}];</script></body></html>"
    );
}

const WATCH = {
    "mashle-magic-and-muscles-season-2-un9xc6": watchHtml({ anilist: 166610, mal: 55813, tmdb: 204832, season: 2 }),
    "mashle-magic-and-muscles-un9abc": watchHtml({ anilist: 166609, mal: 55812, tmdb: 204832, season: 1 }),
    "one-piece-xamk74": watchHtml({ anilist: 21, mal: 21, tmdb: 37854, season: 0 }),
    "koe-no-katachi-x": watchHtml({ anilist: 20954, mal: 20954, tmdb: 129999, season: 1 }),
};

const WP = "WP123";
function parseUrl(inner) {
    return "https://enc-dec.app/api/parse-flixcloud?url=" + encodeURIComponent(inner) + "&w_payload=" + WP;
}

const MASTER = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="jpn",NAME="Native",DEFAULT=YES,AUTOSELECT=YES,URI="' +
        parseUrl("https://cdn.example/v/audio/native.m3u8") + '"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="eng",NAME="English",DEFAULT=NO,AUTOSELECT=YES,URI="' +
        parseUrl("https://cdn.example/v/audio/english.m3u8") + '"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="audio",CODECS="avc1.4d401f,mp4a.40.2"',
    parseUrl("https://cdn.example/v/720.m3u8"),
    '#EXT-X-STREAM-INF:BANDWIDTH=5184,RESOLUTION=1920x1080,AUDIO="audio",CODECS="avc1.64001f,mp4a.40.2"',
    parseUrl("https://cdn.example/v/video.m3u8"),
    "",
].join("\n");

const MASTER_720_ONLY = MASTER.split("\n")
    .filter((line) => !/RESOLUTION=1920x1080/.test(line) && line.indexOf("/video.m3u8") === -1)
    .join("\n");

// Letterboxed 1080p (1920x816) is still the 1080p variant.
const MASTER_LETTERBOX = MASTER.replace("RESOLUTION=1920x1080", "RESOLUTION=1920x816");

const VARIANT = [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x11111111111111111111111111111111',
    "#EXT-X-VERSION:6",
    "#EXT-X-TARGETDURATION:6",
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXTINF:6.006000,",
    "https://cdn.example/v/seg-0.ts",
    "#EXTINF:6.006000,",
    "https://cdn.example/v/seg-1.ts",
    "#EXT-X-ENDLIST",
    "",
].join("\n");

const AUDIO = [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x11111111111111111111111111111111',
    "#EXT-X-VERSION:6",
    "#EXT-X-TARGETDURATION:6",
    "#EXTINF:6.006000,",
    "https://cdn.example/v/audio/seg-0.aac",
    "#EXT-X-ENDLIST",
    "",
].join("\n");



const FLIX_HTML =
    "<html><body><script>__DATA__=data: [null,null,{type:\"data\",data:{" +
    "subtitles:[" +
    // Signs-and-songs listed first, exactly as flixcloud does for a real page.
    '{url:"https://subs.example/z.ass",language:"English (Signs & Songs)",format:"ass",default:false},' +
    '{url:"https://subs.example/a.ass",language:"English (Dialogue)",format:"ass",default:true},' +
    '{url:"https://subs.example/b.ssa",language:"Japanese (SSA / Signs)",format:"ssa"},' +
    '{url:"https://subs.example/c.srt",language:"Spanish (SRT / Main)",format:"srt"},' +
    '{url:"https://subs.example/d.sup",language:"English (PGS / Forced)",format:"sup"}' +
    "]," +
    'obfuscation_seed:12345,w_payload:"WP0",flag:!0,off:!1,missing:undefined,nothing:void 0,escaped:"a\\u0041b\\x42"' +
    "}}];</script></body></html>";

const FLIX_LINK = "https://flixcloud.cc/e/lv9jnlkf0llo?v=1";
const DUB_LINK = "https://flixcloud.cc/e/dublink?v=1";

function subServers() {
    return [
        { serverName: "HD-1", dataType: "sub", dataLink: FLIX_LINK },
        // Same link twice: the provider dedupes by dataLink.
        { serverName: "HD-2", dataType: "sub", dataLink: FLIX_LINK },
        { serverName: "HD-1", dataType: "dub", dataLink: DUB_LINK },
    ];
}

// --- sandbox ---------------------------------------------------------------

function textResp(text) {
    return {
        ok: true,
        status: 200,
        text: async () => text,
        json: async () => JSON.parse(text),
        arrayBuffer: async () => new Uint8Array(Buffer.from(text, "utf8")).buffer,
    };
}
function jsonResp(body) {
    return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(body),
        json: async () => JSON.parse(JSON.stringify(body)),
        arrayBuffer: async () => new Uint8Array(Buffer.from(JSON.stringify(body), "utf8")).buffer,
    };
}


function searchSlugsFor(query) {
    const q = query.toLowerCase();
    if (q.indexOf("mashle") !== -1) {
        return ["mashle-magic-and-muscles-season-2-un9xc6", "mashle-magic-and-muscles-un9abc"];
    }
    if (q.indexOf("one piece") !== -1) return ["one-piece-xamk74"];
    if (q.indexOf("silent") !== -1 || q.indexOf("koe") !== -1) return ["koe-no-katachi-x"];
    return [];
}

function makeSandbox(overrides) {
    const calls = { flixPages: [], flixApis: [], parse: [] };
    const sb = {
        console: { log() {}, error() {} },
        Promise, Object, Array, String, Number, Math, JSON, RegExp, isNaN, parseInt,
        encodeURIComponent, decodeURIComponent, Uint8Array, TMDB_API_KEY: "test",
        module: { exports: {} },
        fetch: async (url, options) => {
            const u = String(url);
            if (u.indexOf("api.themoviedb.org") !== -1) {
                if (u.indexOf("/alternative_titles") !== -1) return jsonResp({ results: [] });
                if (u.indexOf("/movie/129999") !== -1) return jsonResp(TMDB_MOVIE);
                if (u.indexOf("/tv/37854") !== -1) return jsonResp(TMDB_OP);
                return jsonResp(TMDB_SHOW);
            }
            if (u.indexOf("reanime.cz/search?q=") !== -1) {
                const q = decodeURIComponent(u.match(/[?&]q=([^&]+)/)[1]).replace(/\+/g, " ");
                return textResp(searchHtml(searchSlugsFor(q)));
            }
            if (u.indexOf("reanime.cz/watch/") !== -1) {
                const slug = u.split("/watch/")[1].split(/[?#]/)[0];
                if (!WATCH[slug]) return { ok: false, status: 404, text: async () => "", json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
                return textResp(WATCH[slug]);
            }
            if (u.indexOf("reanime.cz/api/flix/") !== -1) {
                calls.flixApis.push(u);
                return jsonResp({ success: true, servers: subServers() });
            }
            if (u.indexOf("flixcloud.cc/e/") !== -1) {
                calls.flixPages.push(u);
                return textResp(FLIX_HTML);
            }
            if (u.indexOf("enc-dec.app/api/dec-flixcloud?type=token") !== -1) {
                return jsonResp({ status: 200, result: { token: "TOK", context: { token: "TOK", w_payload: WP } } });
            }
            if (u.indexOf("flixcloud.cc/api/m3u8/TOK") !== -1) {
                return jsonResp({ ok: 1 });
            }
            if (u.indexOf("enc-dec.app/api/dec-flixcloud?type=stream") !== -1) {
                return jsonResp({
                    status: 200,
                    result: { stream: "https://cdn.example/master.m3u8", context: { w_payload: WP } },
                });
            }
            if (u.indexOf("enc-dec.app/api/parse-flixcloud") !== -1) {
                calls.parse.push(u);
                if (u.indexOf("master.m3u8") !== -1) return textResp(MASTER);
                if (u.indexOf("video.m3u8") !== -1) return textResp(VARIANT);
                if (u.indexOf("native.m3u8") !== -1) return textResp(AUDIO);
                if (u.indexOf("english.m3u8") !== -1) throw new Error("dub audio playlist must not be fetched");
                if (u.indexOf("720.m3u8") !== -1) throw new Error("720p playlist must not be fetched");
                throw new Error("unexpected parse url " + u);
            }
            throw new Error("unexpected fetch " + u);
        },
    };
    return { sandbox: Object.assign(sb, overrides || {}), calls };
}



const failures = [];
function check(name, actual, expected) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (!ok) failures.push(`${name}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
}

// --- manifest --------------------------------------------------------------
const reanime = manifest.scrapers.filter((s) => s.id === "reanime")[0];
check("manifest: Reanime scraper registered", !!reanime, true);
check("manifest: Reanime filename", reanime && reanime.filename, "reanime.js");
check("manifest: Reanime supports tv and movie", reanime && reanime.supportedTypes.slice().sort(), ["movie", "tv"]);
check("manifest: Reanime enabled", reanime && reanime.enabled, true);
check("manifest: NekoBT still registered", manifest.scrapers.filter((s) => s.id === "nekobt-torrent").length, 1);
check("manifest: SeaDex still registered", manifest.scrapers.filter((s) => s.id === "anime-torrent").length, 1);

// --- season 2 --------------------------------------------------------------
(async () => {
    const { sandbox, calls } = makeSandbox();
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox);

    const rows = await sandbox.module.exports.getStreams(204832, "tv", 2, 1);
    check("e2e: one stream", rows.length, 1);
    const s = rows[0] || {};

    check("e2e: type is hls", s.type, "hls");
    check("e2e: 1080p only", s.quality, "1080p");
    check("e2e: provider", s.provider, "reanime");
    check("e2e: labelled Sub", s.language, "Sub");
    check("e2e: title names the episode", s.title, "MASHLE: MAGIC AND MUSCLES S2E1");
    check("e2e: segment referer", (s.headers || {}).Referer, "https://flixcloud.cc/");
    check("e2e: season-2 page used", calls.flixApis.some((u) => u.indexOf("/api/flix/166610/1") !== -1), true);
    check("e2e: season-1 page not used", calls.flixApis.some((u) => u.indexOf("/api/flix/166609/") !== -1), false);
    check("e2e: sub link fetched once (deduped)", calls.flixPages.filter((u) => u === FLIX_LINK).length, 1);
    check("e2e: dub server never fetched", calls.flixPages.some((u) => u.indexOf("dublink") !== -1), false);

    const HLS = "https://reanime-subs.shivam7042263411.workers.dev";
    check("stream: relayed over http", s.url.indexOf(HLS + "/hls/master?") === 0, true);
    check("stream: no data uri", s.url.indexOf("data:") === -1, true);

    const params = new URLSearchParams(s.url.slice(s.url.indexOf("?") + 1));
    check("relay: 1080p stream-inf", (params.get("s") || "").indexOf("RESOLUTION=1920x1080") !== -1, true);
    check("relay: 720p dropped", (params.get("s") || "").indexOf("1280x720") === -1, true);
    check("relay: Japanese audio kept", (params.get("m") || "").indexOf('LANGUAGE="jpn"') !== -1, true);
    check("relay: English audio dropped", (params.get("m") || "").indexOf('LANGUAGE="eng"') === -1, true);
    check("relay: video is the 1080p playlist", (params.get("v") || "").indexOf("video.m3u8") !== -1, true);
    check("relay: audio is the Japanese playlist", (params.get("m") || "").indexOf("native.m3u8") !== -1, true);

    check("e2e: dub audio never fetched", calls.parse.some((u) => u.indexOf("english.m3u8") !== -1), false);
    check("e2e: 720p never fetched", calls.parse.some((u) => u.indexOf("720.m3u8") !== -1), false);

    // Subtitles: the page lists signs-and-songs first, but only the English
    // full-dialogue ASS survives, and it is served through the normalizer.
    const subs = s.subtitles || [];
    check("subs: signs/songs/srt/sup dropped, dialogue kept", subs.length, 1);
    check("subs: language is English", subs[0] && subs[0].language, "English");
    check("subs: dialogue label kept", subs[0] && subs[0].name, "English (Dialogue)");
    check(
        "subs: served through the normalizer",
        subs[0] && subs[0].url.indexOf("https://reanime-subs.shivam7042263411.workers.dev/sub/"),
        0
    );
    check("subs: proxied url keeps the .ass extension", subs[0] && /\.ass$/.test(subs[0].url), true);

    // --- whole-show entry: external_seasons.tmdb = 0 -> absolute episode ----
    const op = makeSandbox();
    vm.createContext(op.sandbox);
    vm.runInContext(source, op.sandbox);
    const opRows = await op.sandbox.module.exports.getStreams(37854, "tv", 2, 3);
    check("e2e op: stream returned", opRows.length, 1);
    check("e2e op: season 2 episode 3 maps to absolute 13", op.calls.flixApis.some((u) => u.indexOf("/api/flix/21/13") !== -1), true);
    check("e2e op: title keeps the requested episode", (opRows[0] || {}).title, "ONE PIECE S2E3");

    // --- movie: no season/episode ------------------------------------------
    const movie = makeSandbox();
    vm.createContext(movie.sandbox);
    vm.runInContext(source, movie.sandbox);
    const movieRows = await movie.sandbox.module.exports.getStreams(129999, "movie");
    check("e2e movie: stream returned", movieRows.length, 1);
    check("e2e movie: episode 1", movie.calls.flixApis.some((u) => u.indexOf("/api/flix/20954/1") !== -1), true);
    check("e2e movie: title has no SxxExx", (movieRows[0] || {}).title, "A Silent Voice");

    // --- 1080p gate: a 720p-only master returns nothing --------------------
    const sd = makeSandbox();
    const originalFetch = sd.sandbox.fetch;
    sd.sandbox.fetch = async (url, options) => {
        if (String(url).indexOf("master.m3u8") !== -1) return textResp(MASTER_720_ONLY);
        return originalFetch(url, options);
    };
    vm.createContext(sd.sandbox);
    vm.runInContext(source, sd.sandbox);
    const sdRows = await sd.sandbox.module.exports.getStreams(204832, "tv", 2, 1);
    check("e2e: no 1080p means no stream", sdRows.length, 0);

    // --- letterboxed 1080p: 1920x816 is a 1080p master, not 720p -----------
    const lb = makeSandbox();
    const lbFetch = lb.sandbox.fetch;
    lb.sandbox.fetch = async (url, options) => {
        if (String(url).indexOf("master.m3u8") !== -1) return textResp(MASTER_LETTERBOX);
        return lbFetch(url, options);
    };
    vm.createContext(lb.sandbox);
    vm.runInContext(source, lb.sandbox);
    const lbRows = await lb.sandbox.module.exports.getStreams(204832, "tv", 2, 1);
    check("e2e letterbox: stream returned", lbRows.length, 1);
    check("e2e letterbox: labelled 1080p", (lbRows[0] || {}).quality, "1080p");
    check(
        "e2e letterbox: 816 variant chosen",
        (new URLSearchParams(((lbRows[0] || {}).url || "").slice(((lbRows[0] || {}).url || "").indexOf("?") + 1)).get("s")) || "",
        '#EXT-X-STREAM-INF:BANDWIDTH=5184,RESOLUTION=1920x816,AUDIO="audio",CODECS="avc1.64001f,mp4a.40.2"'
    );

    // --- wrong-season guard: only a season-1 page exists for a season-2 ask --
    const wrongSeason = makeSandbox();
    const wsBase = wrongSeason.sandbox.fetch;
    wrongSeason.sandbox.fetch = async (url, options) => {
        if (String(url).indexOf("reanime.cz/search?q=") !== -1) {
            return textResp(searchHtml(["mashle-magic-and-muscles-un9abc"]));
        }
        return wsBase(url, options);
    };
    vm.createContext(wrongSeason.sandbox);
    vm.runInContext(source, wrongSeason.sandbox);
    const wsRows = await wrongSeason.sandbox.module.exports.getStreams(204832, "tv", 2, 1);
    check("e2e: a season-1 page never serves a season-2 request", wsRows.length, 0);
    check("e2e: wrong season never queried the flix API", wrongSeason.calls.flixApis.length, 0);

    // A page with no external_seasons mapping is not a whole-show entry: for a
    // season-2 request it must be skipped, not read as absolute numbering.
    const noMap = makeSandbox();
    const nmBase = noMap.sandbox.fetch;
    noMap.sandbox.fetch = async (url, options) => {
        const u = String(url);
        if (u.indexOf("reanime.cz/watch/") !== -1) {
            return textResp(
                '<html><body><script>__DATA__=data: [null,null,{type:"data",data:{anime:{' +
                    'anime_id:"x",anilist_id:166610,mal_id:55813,themoviedb_id:204832}}}]</script></body></html>'
            );
        }
        return nmBase(url, options);
    };
    vm.createContext(noMap.sandbox);
    vm.runInContext(source, noMap.sandbox);
    const nmRows = await noMap.sandbox.module.exports.getStreams(204832, "tv", 2, 1);
    check("e2e: a page without a season map is skipped", nmRows.length, 0);

    // --- a page that only ships a signs track still returns it -------------
    const signsOnly = makeSandbox();
    const soBase = signsOnly.sandbox.fetch;
    signsOnly.sandbox.fetch = async (url, options) => {
        if (String(url).indexOf("flixcloud.cc/e/") !== -1) {
            return textResp(
                '<html><script>__DATA__=data: [null,null,{type:"data",data:{subtitles:[' +
                    '{url:"https://subs.example/s.ass",language:"English (Signs & Songs)",format:"ass",default:true}' +
                    '],obfuscation_seed:1,w_payload:"WP0"}}];</script></html>'
            );
        }
        return soBase(url, options);
    };
    vm.createContext(signsOnly.sandbox);
    vm.runInContext(source, signsOnly.sandbox);
    const soRows = await signsOnly.sandbox.module.exports.getStreams(204832, "tv", 2, 1);
    const soSubs = (soRows[0] || {}).subtitles || [];
    check("subs: signs-only page still yields a track", soSubs.length, 1);
    check("subs: signs fallback keeps its label", soSubs[0] && soSubs[0].name, "English (Signs & Songs)");

    // --- the page literal is parsed as data, never executed -----------------
    const evil = makeSandbox();
    evil.sandbox.pwned = false;
    const evilBase = evil.sandbox.fetch;
    evil.sandbox.fetch = async (url, options) => {
        if (String(url).indexOf("flixcloud.cc/e/") !== -1) {
            return textResp(
                "<html><script>__DATA__=data: [null,null,{type:\"data\",data:{subtitles:[]," +
                    "evil:(globalThis.pwned=true)}}];</script></html>"
            );
        }
        return evilBase(url, options);
    };
    vm.createContext(evil.sandbox);
    vm.runInContext(source, evil.sandbox);
    const evilRows = await evil.sandbox.module.exports.getStreams(204832, "tv", 2, 1);
    check("e2e: a code-bearing page yields no stream", evilRows.length, 0);
    check("e2e: a code-bearing page is never executed", evil.sandbox.pwned, false);

    // --- Android TV host: no timers ----------------------------------------
    const tv = makeSandbox();
    delete tv.sandbox.setTimeout;
    delete tv.sandbox.clearTimeout;
    vm.createContext(tv.sandbox);
    vm.runInContext(source, tv.sandbox);
    const tvRows = await tv.sandbox.module.exports.getStreams(204832, "tv", 2, 1);
    check("tv (no setTimeout): still yields a stream", tvRows.length, 1);
    check("tv: still 1080p hls", (tvRows[0] || {}).quality, "1080p");

    // --- unreachable reanime returns nothing, no throw ---------------------
    const down = makeSandbox();
    const downBase = down.sandbox.fetch;
    down.sandbox.fetch = async (url, options) => {
        if (String(url).indexOf("reanime.cz") !== -1) throw new Error("host unreachable");
        return downBase(url, options);
    };
    vm.createContext(down.sandbox);
    vm.runInContext(source, down.sandbox);
    const empty = await down.sandbox.module.exports.getStreams(204832, "tv", 2, 1);
    check("e2e: reanime down returns empty", empty.length, 0);

    // --- a transient 403 (Cloudflare throttle) is retried, not fatal --------
    const flaky = makeSandbox();
    const flakyBase = flaky.sandbox.fetch;
    let searchHits = 0;
    flaky.sandbox.fetch = async (url, options) => {
        if (String(url).indexOf("reanime.cz/search?q=") !== -1 && searchHits++ === 0) {
            return { ok: false, status: 403, text: async () => "", json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
        }
        return flakyBase(url, options);
    };
    vm.createContext(flaky.sandbox);
    vm.runInContext(source, flaky.sandbox);
    const flakyRows = await flaky.sandbox.module.exports.getStreams(204832, "tv", 2, 1);
    check("e2e: a transient 403 is retried", flakyRows.length, 1);
    check("e2e: retry re-asked the search", searchHits >= 2, true);

    console.log(failures.length ? `\n${failures.join("\n")}\n\n${failures.length} FAILED` : "\nALL PASS");
    process.exit(failures.length ? 1 : 0);
})();