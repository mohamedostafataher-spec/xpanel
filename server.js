// Original Xtream-API-compatible panel. No restreaming: players are redirected to the official source URLs.
const http = require('http'), fs = require('fs'), crypto = require('crypto');
const _c = (() => { try { return JSON.parse(fs.readFileSync(__dirname + '/config.json', 'utf8')); } catch { return {}; } })();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || _c.admin_password || 'change-me';
const DATA_FILE = process.env.DATA_FILE || __dirname + '/data.json';
const SB_URL = process.env.SUPABASE_URL || _c.supabase_url, SB_KEY = process.env.SUPABASE_KEY || _c.supabase_key; // optional: table xpanel_kv(k text primary key, v jsonb)
let CFG = {}; try { CFG = JSON.parse(fs.readFileSync(__dirname + '/config.json', 'utf8')); } catch {}
const CHANNELS_URL = process.env.CHANNELS_URL || CFG.channels_url || '';
let remote = { at: 0, data: null };
async function syncRemote() { // shared channel list: {categories:[{id,name}],channels:[{id,name,url,logo,category_id,epg_id}]}
  if (!CHANNELS_URL) return null;
  if (remote.data && Date.now() - remote.at < 300000) return remote.data;
  try { const j = await (await fetch(CHANNELS_URL, { signal: AbortSignal.timeout(8000) })).json();
    j.channels = (j.channels || []).filter(c => c.name && okUrl(c.url)); j.categories = j.categories || [];
    remote = { at: Date.now(), data: j }; } catch (e) { /* keep last good list */ }
  return remote.data;
}
const empty = () => ({ categories: [], channels: [], lines: [], sources: [], nextId: 1 });

let cache = { at: 0, db: null };
async function load() {
  if (cache.db && Date.now() - cache.at < 20000) return JSON.parse(JSON.stringify(cache.db));
  const d = await load0(); cache = { at: Date.now(), db: d }; return JSON.parse(JSON.stringify(d));
}
async function load0() {
  if (SB_URL) {
    const r = await fetch(`${SB_URL}/rest/v1/xpanel_kv?k=eq.db&select=v`, { headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY } });
    const j = await r.json(); return (j[0] && j[0].v) || empty();
  }
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return empty(); }
}
async function save(db) {
  cache = { at: Date.now(), db: JSON.parse(JSON.stringify(db)) };
  if (SB_URL) {
    await fetch(`${SB_URL}/rest/v1/xpanel_kv`, { method: 'POST', headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify({ k: 'db', v: db }) });
  } else fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 1));
}
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Access-Control-Allow-Origin': '*' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
const readBody = req => new Promise(r => { let d = ''; req.on('data', c => d += c); req.on('end', () => { try { r(JSON.parse(d || '{}')); } catch { r({}); } }); });
const rnd = n => crypto.randomBytes(n).toString('hex').slice(0, n);
const okUrl = u => /^https?:\/\//i.test(u);


// ---------- importer: any URL, auto-detect ----------
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; Xpanel)' };
async function getText(u, n = 600000) { const r = await fetch(u, { headers: UA, signal: AbortSignal.timeout(12000), redirect: 'follow' }); const t = await r.text(); return { status: r.status, text: t.slice(0, n), url: r.url, type: r.headers.get('content-type') || '' }; }
// ---------- source policy: official / free only ----------
const PIRATE_RX = /yalla|koo?ra|koralive|bein-?match|hesgoal|totalsportek|footybite|yacine|match-?online|socolive|fawa-?news|kora-?star|live-?koora|as-?kora|shoof|koragoal|kora-extra|365kora|yallakora-live/i;
const PAID_RX = /bein|espn|dazn|sky-?sport|skysports|canal\+|canalplus|supersport|astro|viaplay|ziggo|eurosport|arena-?sport|elevensports|polsat|setanta|nba-?tv|nfl|tnt-?sport|movistar|star-?sports|sony-?liv|shahid|osn\+|peacock|paramount/i;
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } }
function policyRefusal(host) {
  if (PIRATE_RX.test(host)) return 'الموقع ده بث مقرصن لقنوات مدفوعة، مش هينفع يتضاف. هات مصدر رسمي أو مجاني.';
  if (PAID_RX.test(host)) return 'ده موقع قناة مدفوعة، اللوحة للمصادر الرسمية المجانية بس.';
  return '';
}
function dropPaid(items) { return items.filter(it => !PAID_RX.test(hostOf(it.url)) && !PAID_RX.test(it.name || '')); }

// ---------- JS-rendered pages: real-browser capture ----------
let chromiumMod = null, puppeteerMod = null;
async function renderCapture(pageUrl) {
  if (!chromiumMod) { chromiumMod = require('@sparticuz/chromium'); puppeteerMod = require('puppeteer-core'); }
  const chromium = chromiumMod.default || chromiumMod;
  if (chromium.setGraphicsMode !== undefined) chromium.setGraphicsMode = false;
  const browser = await puppeteerMod.launch({
    args: chromium.args.concat(['--autoplay-policy=no-user-gesture-required', '--mute-audio']),
    executablePath: await chromium.executablePath(),
    headless: chromium.headless !== undefined ? chromium.headless : 'shell',
  });
  const streams = new Map();
  try {
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
    page.on('response', res => {
      try {
        const ru = res.url(); const ct = (res.headers()['content-type'] || '').toLowerCase();
        if (/\.(m3u8|mpd)(\?|$)/i.test(ru) || /mpegurl|dash\+xml/.test(ct)) {
          if (!/doubleclick|googlesyndication|imasdk|\/ads?[\/_.-]/i.test(ru)) streams.set(ru.split('?')[0], ru);
        }
      } catch {}
    });
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    await new Promise(r => setTimeout(r, 3500));
    for (const sel of ['video', '.vjs-big-play-button', '.jw-icon-display', '[class*="play" i]']) {
      try { const el = await page.$(sel); if (el) await el.click().catch(() => {}); } catch {}
    }
    await new Promise(r => setTimeout(r, 12000));
  } finally { await browser.close().catch(() => {}); }
  return [...streams.values()];
}
function parseM3U(t, base) {
  const out = []; let name = '', logo = '', grp = '', cc = '', lang = '';
  for (let l of t.split(/\r?\n/)) { l = l.trim();
    if (l.startsWith('#EXTINF')) { name = (l.split(',').slice(1).join(',') || '').trim(); logo = (l.match(/tvg-logo="([^"]*)"/) || [])[1] || ''; grp = (l.match(/group-title="([^"]*)"/) || [])[1] || ''; cc = (l.match(/tvg-country="([^"]*)"/) || [])[1] || ''; lang = (l.match(/tvg-language="([^"]*)"/) || [])[1] || '';
      if (!cc) { const idm = l.match(/tvg-id="[^"]*\.([A-Za-z]{2})@/); if (idm) cc = idm[1].toUpperCase(); } }
    else if (l && !l.startsWith('#') && name) { let u = l; try { u = new URL(l, base).href } catch {} if (okUrl(u)) out.push({ name, url: u, logo, group: grp, country: cc, lang }); name = ''; } }
  return out;
}

// ---------- auto-sort: "CC || TYPE" categories ----------
const KIND_KEYS = [
  ['QURAN', /quran|قر[اآ]ن|مصحف|القرا[اآ]ن/i],
  ['ISLAMIC', /islam|ديني|دينية|makkah|mecca|مكة|madina|المدينة|azkar|اذكار|hadith|حديث/i],
  ['NEWS', /news|أخبار|اخبار|إخبارية|اخبارية|jazeera|alarabiya|العربية|info|france ?24|sky news|cnn|bbc|dw|euronews|cgtn|ntv|الحدث/i],
  ['SPORTS', /sport|رياضة|رياضي|كورة|koora|fifa|red bull|desporto|deportes|football|match|مباريات|stadium/i],
  ['KIDS', /kids|أطفال|اطفال|cartoon|كرتون|kinder|baby|junior|\bjr\b|spacetoon|سبيس تون|طيور|toyor/i],
  ['MUSIC', /music|موسيقى|اغاني|أغاني|طرب|muziek|musique|musica|mazzika|stingray|qello|concert|djazz|jazz|clip|كليب/i],
  ['DOCS', /doc|وثائقي|وثائقية|documentary|nature|geographic|curiosity|planet|history channel|تاريخي/i],
  ['CINEMA', /cinema|movie|film|أفلام|افلام|سينما|aflam|theater/i],
  ['RADIO', /radio|إذاعة|اذاعة|\bfm\b/i]
];
const CC_KEYS = [
  ['EG', /\bEG\b|egypt|مصر|مصرية|النيل|nile|masr|cairo/i],
  ['SA', /\bSA\b|saudi|السعودية|saudia|ksa|ثقافية|thaqafiya|sbc/i],
  ['AE', /\bAE\b|emirates|الإمارات|الامارات|dubai|أبوظبي|abu dhabi|sharjah|الشارقة/i],
  ['QA', /\bQA\b|qatar|قطر|alkass|الكأس/i],
  ['JO', /\bJO\b|jordan|الأردن|الاردن/i],
  ['OM', /\bOM\b|oman|عمان|سلطنة/i],
  ['BH', /\bBH\b|bahrain|البحرين/i],
  ['KW', /\bKW\b|kuwait|الكويت/i],
  ['IQ', /\bIQ\b|iraq|العراق|بغداد/i],
  ['LY', /\bLY\b|libya|ليبيا/i],
  ['DZ', /\bDZ\b|algeria|الجزائر/i],
  ['MA', /\bMA\b|morocco|المغرب/i],
  ['TN', /\bTN\b|tunisia|تونس/i],
  ['SD', /\bSD\b|sudan|السودان/i],
  ['YE', /\bYE\b|yemen|اليمن/i],
  ['PS', /\bPS\b|palestine|فلسطين|alquds|القدس/i],
  ['SY', /\bSY\b|syria|سوريا/i],
  ['LB', /\bLB\b|lebanon|لبنان/i],
  ['FR', /\bFR\b|france|french|français|francais/i],
  ['DE', /\bDE\b|german|deutsch|aleman/i],
  ['NL', /\bNL\b|dutch|nederland|holland/i],
  ['PT', /\bPT\b|portug|bras/i],
  ['ES', /\bES\b|spain|espan|tdt/i],
  ['IT', /\bIT\b|ital|إيطالي/i],
  ['TR', /\bTR\b|turk|تركي/i],
  ['UK', /\bUK\b|british|bbc/i],
  ['US', /\bUS\b|\bUSA\b|america|abc|cbs|nbc|pbs/i]
];
const KIND_NAME = { NEWS: 'NEWS', SPORTS: 'SPORTS', KIDS: 'KIDS', MUSIC: 'MUSIC', DOCS: 'DOCS', CINEMA: 'CINEMA', ISLAMIC: 'ISLAMIC TV', QURAN: 'QURAN KARIM', RADIO: 'RADIO', GENERAL: 'GENERAL' };
const KIND_LABEL = {
  NEWS: { AR: 'ARABIC NEWS', EG: 'EGYPT NEWS', FR: 'FRANCE INFO', EN: 'WORLD NEWS' },
  SPORTS: { AR: 'ARABIC SPORTS', EG: 'EGYPT SPORTS', PT: 'DESPORTO', ES: 'DEPORTES' },
  KIDS: { AR: 'ARABIC KIDS', EG: 'EGYPT KIDS', DE: 'KINDER' },
  MUSIC: { AR: 'ARABIC MUSIC', NL: 'MUZIEK' },
  DOCS: { AR: 'ARABIC DOCS', FR: 'FRANCE DOCS' },
  CINEMA: { AR: 'ARABIC CINEMA', EG: 'EGYPT CINEMA' }
};
const CC_REGION = { EG: 'EG', SA: 'AR', AE: 'AR', QA: 'AR', JO: 'AR', OM: 'AR', BH: 'AR', KW: 'AR', IQ: 'AR', LY: 'AR', DZ: 'AR', MA: 'AR', TN: 'AR', SD: 'AR', YE: 'AR', PS: 'AR', SY: 'AR', LB: 'AR', FR: 'FR', DE: 'DE', NL: 'NL', PT: 'PT', ES: 'ES', IT: 'IT', TR: 'TR', UK: 'EN', US: 'EN', AR: 'AR' };
function classify(it, type) {
  const s = [it.name, it.group, it.series].filter(Boolean).join(' ');
  const hasAr = /[\u0600-\u06FF]/.test(s);
  let kind = 'GENERAL';
  for (const [k, rx] of KIND_KEYS) { if (rx.test(s)) { kind = k; break; } }
  let cc = '';
  const rawcc = (it.country || '').split(';')[0].trim().toUpperCase();
  if (rawcc && CC_REGION[rawcc]) cc = rawcc;
  if (!cc) for (const [c, rx] of CC_KEYS) { if (rx.test(s)) { cc = c; break; } }
  if (!cc && /arab/i.test(it.lang || '')) cc = 'AR';
  if (!cc && hasAr) cc = 'AR';
  if (!cc && /fre|fra/i.test(it.lang || '')) cc = 'FR';
  const region = cc ? (CC_REGION[cc] || 'EN') : '';
  if (kind === 'RADIO') return 'RADIO';
  if (kind === 'QURAN') return 'AR || QURAN KARIM';
  if (kind === 'ISLAMIC') return 'AR || ISLAMIC TV';
  if (type === 'movie') {
    if (region === 'EG') return 'EG || EGYPT CINEMA';
    if (region === 'AR') return 'AR || ARABIC MOVIES';
    if (kind === 'KIDS') return 'EN || KIDS MOVIES';
    if (kind === 'DOCS') return 'EN || DOCUMENTARY MOVIES';
    if (!region && kind === 'GENERAL') return 'UnCategories';
    return 'EN || MOVIES';
  }
  if (type === 'series') {
    if (region === 'EG') return 'EG || EGYPT SERIES';
    if (region === 'AR') return 'AR || ARABIC SERIES';
    if (kind === 'KIDS') return 'EN || KIDS SERIES';
    if (!region && kind === 'GENERAL') return 'UnCategories';
    return 'EN || SERIES';
  }
  // live
  if (!region) { if (kind === 'GENERAL') return 'UnCategories'; return 'EN || ' + KIND_NAME[kind]; }
  if (kind === 'GENERAL') {
    if (region === 'AR') return 'AR || ARABIC GENERAL';
    if (region === 'EN') return cc === 'US' ? 'US || AMERICA TV' : 'EN || ENGLISH TV';
    return region + ' || ' + ({ FR: 'FRANCE TV', DE: 'DEUTSCH TV', NL: 'NEDERLAND TV', PT: 'PORTUGAL TV', ES: 'TDT ESPANA', IT: 'ITALIA TV', TR: 'TURK TV', EG: 'EGYPT GENERAL' }[region] || 'GENERAL');
  }
  const label = (KIND_LABEL[kind] && KIND_LABEL[kind][region]) || KIND_NAME[kind];
  return region + ' || ' + label;
}
function ensureCat(db, name, type) {
  let c = db.categories.find(x => x.name === name && (x.type || 'live') === type);
  if (!c) { c = { id: db.nextId++, name, type }; db.categories.push(c); }
  return c.id;
}
async function detect(url) {
  const found = []; const note = [];
  let u; try { u = new URL(url); } catch { return { items: [], note: 'الرابط مش صحيح' }; }
  const host = u.hostname.replace(/^www\./, '');
  const refused = policyRefusal(host);
  if (refused) return { items: [], note: refused };
  if (/(^|\.)(youtube\.com|youtu\.be)$/.test(host)) return { items: [], note: 'روابط يوتيوب مش بتشتغل جوه برامج IPTV (مفيش رابط بث مباشر). استخدم رابط M3U/m3u8 رسمي من نفس الجهة أو قناتها على موقعها.' };
  if (host === 'iptv-org.github.io') { // فهرس iptv-org العالمي +11 ألف قناة: تقيل على اللوحة، فبنستورد قايمة القنوات العربية بدله
    const big = /\/iptv\/index\.m3u$/i.test(u.pathname);
    const target = big ? 'https://iptv-org.github.io/iptv/languages/ara.m3u' : url;
    const rr = await getText(target, 4000000);
    if (rr.status >= 400) return { items: [], note: 'iptv-org رجّع خطأ ' + rr.status };
    const items = dropPaid(parseM3U(rr.text, rr.url));
    return { items, note: big ? 'فهرس iptv-org العالمي فيه أكتر من 11 ألف قناة (تقيل على اللوحة)، فاستوردت قايمة القنوات العربية languages/ara.m3u بدله: ' + items.length + ' قناة. عايز مصر بس؟ استخدم countries/eg.m3u، أو أي دولة/قسم من نفس الموقع.' : (items.length ? '' : 'القايمة فاضية') };
  }
  if (host === 'archive.org') {
    const id = (u.pathname.match(/^\/(?:details|download)\/([^/?#]+)/) || [])[1];
    if (!id) return { items: [], note: 'رابط Internet Archive لازم يبقى /details/اسم' };
    const meta = await (await fetch('https://archive.org/metadata/' + id, { headers: UA, signal: AbortSignal.timeout(12000) })).json();
    const ids = [];
    if (meta.metadata && meta.metadata.mediatype === 'collection') {
      const q = encodeURIComponent('collection:' + id + ' AND mediatype:movies');
      const r = await (await fetch('https://archive.org/advancedsearch.php?q=' + q + '&fl[]=identifier&fl[]=title&sort[]=downloads+desc&rows=25&output=json', { headers: UA, signal: AbortSignal.timeout(12000) })).json();
      for (const d of r.response.docs) ids.push([d.identifier, d.title]);
    } else ids.push([id, meta.metadata && meta.metadata.title]);
    await Promise.all(ids.map(async ([i, title]) => { try {
      const m = i === id ? meta : await (await fetch('https://archive.org/metadata/' + i, { headers: UA, signal: AbortSignal.timeout(12000) })).json();
      const f = (m.files || []).filter(f => /\.mp4$/i.test(f.name) && f.source !== 'derivative' || /\.mp4$/i.test(f.name)).sort((a, b) => (+b.size || 0) - (+a.size || 0))[0];
      if (f) found.push({ name: String(title || i).slice(0, 120), url: 'https://archive.org/download/' + i + '/' + encodeURIComponent(f.name), logo: 'https://archive.org/services/img/' + i, type: 'movie' }); } catch {} }));
    return { items: found, note: found.length ? '' : 'مفيش ملفات فيديو في الصفحة دي' };
  }
  let r; try { r = await getText(url, 4000000); } catch (e) { return { items: [], note: 'الموقع مردّش: ' + e.message }; }
  if (r.status === 403) {
    // حماية ضد البوتات غالباً: جرّب بمتصفح حقيقي
    let cap = []; try { cap = await renderCapture(r.url); } catch {}
    const f = []; const seen = new Set(); let k = 0;
    for (const x of cap) { if (seen.has(x) || k >= 20) continue; seen.add(x); k++; f.push({ name: cap.length > 1 ? host + ' ' + k : host, url: x, logo: '' }); }
    const kept = dropPaid(f);
    return { items: kept, note: kept.length ? '' : 'الموقع رجّع خطأ 403 ومتلقاش بث حتى بمتصفح حقيقي.' };
  }
  if (r.status >= 400) return { items: [], note: 'الموقع رجّع خطأ ' + r.status };
  const t = r.text.trimStart();
  if (t.startsWith('#EXTM3U')) {
    if (/#EXT-X-(STREAM-INF|TARGETDURATION)/.test(t)) return { items: [{ name: u.pathname.split('/').filter(Boolean).slice(-2, -1)[0] || host, url: r.url, logo: '' }], note: '' };
    const items = parseM3U(t, r.url);
    if (items.length > 2000) return { items: [], note: 'القايمة دي فيها ' + items.length + ' قناة — كبيرة أوي على اللوحة. استخدم قايمة قسم أو دولة أصغر، مثال: https://iptv-org.github.io/iptv/countries/eg.m3u' };
    return { items, note: items.length ? '' : 'القايمة فاضية' };
  }
  const urls = new Set(); const rx = /https?:\\?\/\\?\/[^\s"'<>\\)]+?\.(?:m3u8|m3u|mp4)(?:\?[^\s"'<>\\)]*)?/gi; let m;
  while ((m = rx.exec(r.text))) urls.add(m[0].replace(/\\\//g, '/'));
  const title = (r.text.match(/<title[^>]*>([^<]{1,100})/i) || [])[1] || host;
  let i = 0; for (const x of urls) { if (i >= 30) break; i++;
    if (/\.m3u(\?|$)/i.test(x)) { try { const p = await getText(x); parseM3U(p.text, x).slice(0, 200).forEach(e => found.push(e)); } catch {} }
    else found.push({ name: urls.size > 1 ? title.trim() + ' ' + i : title.trim(), url: x, logo: '', type: /\.mp4/i.test(x) ? 'movie' : 'live' }); }
  if (!found.length) {
    // الصفحة بتبني البث بجافاسكربت: افتحها بمتصفح حقيقي والتقط رابط البث من الشبكة
    let cap = [];
    try { cap = await renderCapture(r.url); } catch (e) { note.push('تشغيل المتصفح: ' + String(e && e.message || e).slice(0, 80)); }
    const seen = new Set(); let k = 0;
    for (const x of cap) { if (seen.has(x) || k >= 20) continue; seen.add(x); k++;
      found.push({ name: (cap.length > 1 ? title.trim() + ' ' + k : title.trim()), url: x, logo: '' }); }
  }
  const kept = dropPaid(found);
  return { items: kept, note: kept.length ? '' : (found.length ? 'اللينكات اللي اتلاقت لقنوات مدفوعة، مش هتتضاف. اللوحة للمصادر الرسمية المجانية بس.' : 'مفيش رابط بث اتلاقى حتى بعد فتح الصفحة بمتصفح حقيقي. اتأكد إن الصفحة فيها بث شغال، أو هات رابط m3u8 من الجهة الرسمية.') };
}
async function runImport(db, src) {
  const d = await detect(src.url);
  { const nz = x => String(x || '').replace(/\s+/g, ' ').trim().toLowerCase(); // فلاتر اختيارية على القايمة
    if (src.only) { try { const rx = new RegExp(src.only, 'i'); d.items = (d.items || []).filter(it => rx.test(it.name || '')); } catch (e) {} }
    if (src.groups && src.groups.length) { const g = new Set(src.groups.map(nz)); d.items = (d.items || []).filter(it => g.has(nz(it.group))); }
    if (src.skipGroups && src.skipGroups.length) { const g = new Set(src.skipGroups.map(nz)); d.items = (d.items || []).filter(it => !g.has(nz(it.group))); } }
  const old = db.channels.filter(c => c.src === src.id);
  if (!d.items.length) { src.last = Math.floor(Date.now() / 1000); src.error = d.note || 'مفيش حاجة'; return d; }
  db.channels = db.channels.filter(c => c.src !== src.id);
  const existing = new Set(db.channels.map(c => c.url));
  let n = 0;
  for (const it of d.items.slice(0, Math.min(src.limit || 2000, 2000))) { if (existing.has(it.url)) continue;
    const t = it.type || src.type || 'live';
    const gname = String(it.group || '').trim(); // لو القايمة نفسها بتستخدم "CC || NAME" نستخدمها زي ما هي
    const cid = src.category_id || ensureCat(db, /^[A-Z]{2,3}\s*\|\|/.test(gname) ? gname : classify(it, t), t);
    db.channels.push({ id: db.nextId++, name: it.name, url: it.url, logo: it.logo || '', category_id: cid, epg_id: '', enabled: true, type: t, src: src.id }); n++; }
  src.last = Math.floor(Date.now() / 1000); src.count = n; src.error = ''; return d;
}

// ---------- nightly health check + auto-heal ----------
const HEAL_SLICE = 80, HEAL_CONC = 6;
const UA_PLAYER = 'VLC/3.0.20 LibVLC/3.0.20';
async function probe(u) {
  try {
    const r = await fetch(u, { headers: { 'User-Agent': UA_PLAYER, Range: 'bytes=0-65535' }, redirect: 'follow', signal: AbortSignal.timeout(6000) });
    if (r.status === 401 || r.status === 403) return 'auth';
    if (r.status === 503 || r.status === 429) return 'throttle';
    if (r.status >= 400) return 'dead';
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    let b = new Uint8Array(0);
    try { const rd = r.body.getReader(); const x = await rd.read(); b = x.value || b; rd.cancel().catch(() => {}); } catch (e) {}
    if (b[0] === 0x47) return 'ok';                                  // MPEG-TS sync byte
    const head = new TextDecoder().decode(b.subarray(0, 200));
    if (head.indexOf('#EXT') >= 0) return 'ok';
    if (ct.startsWith('video/') || ct === 'application/octet-stream') return 'ok';
    return 'dead';
  } catch (e) { return 'dead'; }
}
const normName = s => String(s || '').toLowerCase().replace(/\[[^\]]*\]/g, ' ').replace(/\([^)]*\)/g, ' ')
  .replace(/\b(fhd|uhd|hd|sd|4k|8k|h265|hevc|720p|1080p)\b/g, ' ').replace(/[|•·]+/g, ' ').replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
let IPTV_IDX = null, IPTV_AT = 0;
async function iptvIndex() { // iptv-org streams, refreshed at most once a day per warm instance
  if (IPTV_IDX && Date.now() - IPTV_AT < 86400000) return IPTV_IDX;
  const r = await fetch('https://iptv-org.github.io/api/streams.json', { signal: AbortSignal.timeout(20000) });
  const j = await r.json(); const m = new Map();
  for (const x of j) { const k = normName(x.title); if (!k || !x.url) continue; if (!m.has(k)) m.set(k, []); m.get(k).push(x.url); }
  IPTV_IDX = m; IPTV_AT = Date.now(); return m;
}
async function findReplacement(c) {
  try { const m = await iptvIndex(); const k = normName(c.name); if (!k) return '';
    for (const cand of (m.get(k) || []).slice(0, 4)) { if (cand === c.url) continue; if (await probe(cand) === 'ok') return cand; }
  } catch (e) {}
  return '';
}
async function healSlice(db) {
  db.heal = db.heal || { cursor: 0, run: null, last: null };
  const all = db.channels || [];
  if (!db.heal.run) db.heal.run = { at: Date.now(), checked: 0, healthy: 0, dead: 0, swapped: 0, nofree: 0, auth: 0, throttle: 0 };
  const start = db.heal.cursor || 0; const slice = all.slice(start, start + HEAL_SLICE);
  const res = []; let i = 0;
  await Promise.all(Array.from({ length: HEAL_CONC }, async () => { while (i < slice.length) { const c = slice[i++]; res.push([c, await probe(c.url)]); } }));
  const now = Math.floor(Date.now() / 1000);
  for (const [c, st] of res) {
    c.hx = now; db.heal.run.checked++;
    if (st === 'ok') { c.hs = 'ok'; c.h = 0; db.heal.run.healthy++; continue; }
    if (st === 'throttle') { c.hs = 'throttle'; db.heal.run.throttle++; continue; }
    if (st === 'auth') { c.hs = 'auth'; c.h = (c.h || 0) + 1; db.heal.run.auth++; continue; }
    c.h = (c.h || 0) + 1;
    if (PAID_RX.test(c.name || '')) { c.hs = 'nofree'; db.heal.run.nofree++; continue; }   // قناة مدفوعة: مفيش بديل مجاني ومش بنلمسها
    const alt = await findReplacement(c);
    if (alt) { c.old = c.old || c.url; c.url = alt; c.hs = 'swapped'; c.sw = (c.sw || 0) + 1; db.heal.run.swapped++; }
    else { c.hs = 'dead'; db.heal.run.dead++; }
  }
  db.heal.cursor = start + slice.length;
  const done = db.heal.cursor >= all.length;
  if (done) { db.heal.last = db.heal.run; db.heal.run = null; db.heal.cursor = 0; }
  return { done, cursor: db.heal.cursor, total: all.length, ...(done ? db.heal.last : db.heal.run) };
}

function findLine(db, u, p) { return db.lines.find(l => l.username === u && l.password === p); }
function sessKey(req) { const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim(); return crypto.createHash('sha1').update(ip + '|' + (req.headers['user-agent'] || '')).digest('hex').slice(0, 10); }
// قفل ضد مشاركة الحساب: جلسة واحدة في نفس الوقت لكل خط
function checkShare(l, req) {
  const now = Math.floor(Date.now() / 1000);
  if (l.locked) return 'locked';
  const k = sessKey(req);
  const s = (l.sessions && typeof l.sessions === 'object') ? l.sessions : {};
  for (const key of Object.keys(s)) if (now - s[key] > 300) delete s[key];
  if (Object.keys(s).some(x => x !== k)) { l.locked = true; l.sessions = {}; return 'just-locked'; }
  const prev = s[k] || 0; s[k] = now; l.sessions = s;
  return (prev && now - prev < 60) ? 'ok-cached' : 'ok';
}
function lineActive(l) { return l.enabled !== false && (!l.expires || l.expires * 1000 > Date.now()); }
function origin(req) { const h = req.headers; return (h['x-forwarded-proto'] || 'http') + '://' + (h['x-forwarded-host'] || h.host); }

function userInfo(l, req) {
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(':');
  return {
    user_info: { username: l.username, password: l.password, message: '', auth: 1, status: lineActive(l) ? 'Active' : 'Expired', exp_date: l.expires ? String(l.expires) : null, is_trial: '0', active_cons: '0', created_at: String(l.created || 0), max_connections: String(l.max_connections || 1), allowed_output_formats: ['m3u8', 'ts'] },
    server_info: { url: host[0], port: host[1] || ((req.headers['x-forwarded-proto'] || 'http') === 'https' ? '443' : '80'), https_port: '443', server_protocol: req.headers['x-forwarded-proto'] || 'http', rtmp_port: '0', timezone: 'UTC', timestamp_now: Math.floor(Date.now() / 1000), time_now: new Date().toISOString().slice(0, 19).replace('T', ' ') }
  };
}
const liveStream = (c, i, base, l) => ({ num: i + 1, name: c.name, stream_type: 'live', stream_id: c.id, stream_icon: c.logo || '', epg_channel_id: c.epg_id || '', added: '0', category_id: String(c.category_id || ''), custom_sid: '', tv_archive: 0, direct_source: '', tv_archive_duration: 0 });

function m3u(db, base, l) {
  let out = '#EXTM3U\n';
  for (const c of db.channels.filter(c => c.enabled !== false && (c.type || 'live') === 'live')) {
    const cat = db.categories.find(x => x.id === c.category_id);
    out += `#EXTINF:-1 tvg-id="${c.epg_id || ''}" tvg-name="${c.name}" tvg-logo="${c.logo || ''}" group-title="${cat ? cat.name : ''}",${c.name}\n${base}/live/${l.username}/${l.password}/${c.id}.ts\n`;
  }
  return out;
}


async function sendMail(db, to, subject, text) {
  const st = db.settings || {};
  const smtp = st.mail_smtp || null;
  if (smtp && smtp.host && smtp.user && smtp.pass) {
    try {
      const nm = require('nodemailer');
      const port = Number(smtp.port || 465);
      const tr = nm.createTransport({ host: smtp.host, port, secure: port === 465, auth: { user: smtp.user, pass: smtp.pass }, connectionTimeout: 12000 });
      const info = await tr.sendMail({ from: smtp.from || smtp.user, to, subject, text });
      return { ok: true, id: info.messageId };
    } catch (e) { return { error: String(e) }; }
  }
  const url = st.mail_url || process.env.MAIL_URL;
  const secret = st.mail_secret || process.env.MAIL_SECRET;
  if (!url) return { error: 'mail_not_configured' };
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret, to, subject, text }), signal: AbortSignal.timeout(15000) });
    const txt = await r.text();
    return { ok: r.ok, status: r.status, body: txt.slice(0, 200) };
  } catch (e) { return { error: String(e) }; }
}

const RESET_HTML = `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>كلمة سر جديدة</title>
<style>body{font-family:system-ui,Tahoma,sans-serif;background:#0f172a;color:#e2e8f0;padding:16px;max-width:520px;margin:auto}
input,button{font:inherit;padding:12px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#e2e8f0;width:100%;margin:6px 0}
button{background:#2563eb;border:0;cursor:pointer}.card{background:#1e293b;border-radius:12px;padding:14px}#m{font-size:14px;color:#f87171;margin-top:8px}</style>
<div class="card"><h3>تعيين كلمة سر جديدة</h3>
<input id="p1" type="password" placeholder="كلمة السر الجديدة (8 حروف على الأقل)" autocomplete="new-password">
<input id="p2" type="password" placeholder="تأكيد كلمة السر" autocomplete="new-password">
<button id="b">حفظ</button><div id="m"></div></div>
<script>
var t=new URLSearchParams(location.search).get('t')||'';
document.getElementById('b').onclick=function(){
 var p1=document.getElementById('p1').value,p2=document.getElementById('p2').value,m=document.getElementById('m');
 m.style.color='#f87171';
 if(p1.length<8){m.textContent='كلمة السر لازم 8 حروف على الأقل';return}
 if(p1!==p2){m.textContent='الكلمتين مش زي بعض';return}
 m.textContent='بيحفظ...';
 fetch('/api/reset',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:t,password:p1})}).then(function(r){return r.json()}).then(function(d){
  if(d.error){m.textContent=d.error;return}
  m.style.color='#4ade80';m.textContent='تم. كلمة السر اتغيرت، تقدر تدخل بيها دلوقتي.';
  setTimeout(function(){location.href='/admin'},1500);
 }).catch(function(){m.textContent='حصلت مشكلة، جرب تاني'});
};
if(!t){document.getElementById('m').textContent='الرابط ناقص.'}
</script></html>
`;

async function handler(req, res) {
  if (req.method === 'OPTIONS') return send(res, 204, '');
  const url = new URL(req.url, 'http://x'), path = url.pathname, q = url.searchParams;
  try {
    if (path === '/' ) return send(res, 200, 'Xtream-compatible panel. Admin at /admin', 'text/plain');
    if (path === '/admin') return send(res, 200, ADMIN_HTML, 'text/html');
    if (path === '/reset' && req.method === 'GET') return send(res, 200, RESET_HTML, 'text/html');
    if (path === '/api/forgot' && req.method === 'POST') {
      const db = await load();
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      db.settings = db.settings || {};
      const adm = String(db.settings.admin_email || '').trim().toLowerCase();
      const now = Date.now();
      db.settings.reset_log = (db.settings.reset_log || []).filter(t => now - t < 864e5);
      const reply = { ok: true, note: 'لو الإيميل مطابق، رابط التعيين هيوصلك على إيميل اللوحة.' };
      if (!adm || email !== adm) { await new Promise(r => setTimeout(r, 700)); return send(res, 200, reply); }
      if (db.settings.reset_log.length >= 5 || (db.settings.reset_sent_at && now - db.settings.reset_sent_at < 60000)) { reply.slow = true; return send(res, 200, reply); }
      const token = crypto.randomBytes(24).toString('hex');
      db.settings.reset = { hash: crypto.createHash('sha256').update(token).digest('hex'), exp: now + 30 * 60000 };
      db.settings.reset_sent_at = now; db.settings.reset_log.push(now);
      await save(db);
      const link = origin(req) + '/reset?t=' + token;
      const mail = await sendMail(db, adm, 'كلمة سر لوحة xpanel', 'اطلب كلمة سر جديدة من الرابط ده (صالح 30 دقيقة):\n\n' + link + '\n\nلو مش إنت اللي طلبت، تجاهل الرسالة.');
      return send(res, 200, Object.assign(reply, { sent: !!mail.ok }));
    }
    if (path === '/api/reset' && req.method === 'POST') {
      const db = await load();
      const body = await readBody(req);
      const token = String(body.token || ''), pw = String(body.password || '');
      const st = db.settings || {}, r = st.reset;
      if (!r || !r.hash) return send(res, 400, { error: 'الرابط مش صالح أو اتستخدم قبل كده' });
      if (Date.now() > r.exp) return send(res, 400, { error: 'الرابط انتهى، اطلب واحد جديد' });
      if (pw.length < 8) return send(res, 400, { error: 'كلمة السر لازم 8 حروف على الأقل' });
      const h = crypto.createHash('sha256').update(token).digest('hex');
      const A = Buffer.from(h, 'hex'), B = Buffer.from(r.hash, 'hex');
      if (A.length !== B.length || !crypto.timingSafeEqual(A, B)) return send(res, 400, { error: 'الرابط مش صالح' });
      db.settings.admin_password = pw; delete db.settings.reset; delete db.settings.reset_sent_at;
      await save(db);
      return send(res, 200, { ok: true });
    }
    const db = await load();
    const rem = await syncRemote(); if (rem) { db.categories = rem.categories; db.channels = rem.channels; }
    if (path === '/cron') { const now = Math.floor(Date.now() / 1000); let n = 0; for (const src of db.sources || []) if (now - (src.last || 0) > 6 * 3600) { try { await runImport(db, src); n++; } catch (e) { src.error = String(e); } }
      let heal = null; try { heal = await healSlice(db); } catch (e) { heal = { error: String(e) }; }
      await save(db);
      if (heal && heal.done === false) { try { fetch(origin(req) + '/cron?heal=1', { headers: { 'x-heal': '1' } }).catch(() => {}); await new Promise(r => setTimeout(r, 400)); } catch (e) {} }
      return send(res, 200, { refreshed: n, heal }); }
    // ---- Xtream player API ----
    if (path === '/player_api.php' || path === '/get.php' || path === '/panel_api.php') {
      const l = findLine(db, q.get('username'), q.get('password'));
      if (!l) return send(res, 200, { user_info: { auth: 0 } });
      { const sh = checkShare(l, req);
        if (sh === 'just-locked') { await save(db); return send(res, 200, { user_info: { auth: 0, status: 'Locked', message: 'الحساب اتقفل لأنه اتفتح من جهاز تاني في نفس الوقت' } }); }
        if (sh === 'locked') return send(res, 200, { user_info: { auth: 0, status: 'Locked', message: 'الحساب مقفول' } });
        if (sh === 'ok') save(db).catch(() => {}); }
      if (path === '/get.php') return lineActive(l) ? send(res, 200, m3u(db, origin(req), l), 'audio/x-mpegurl') : send(res, 403, 'Expired', 'text/plain');
      const a = q.get('action');
      if (!a) return send(res, 200, userInfo(l, req));
      if (!lineActive(l)) return send(res, 200, []);
      const all = db.channels.filter(c => c.enabled !== false); const live = all.filter(c => (c.type || 'live') === 'live'); const movies = all.filter(c => c.type === 'movie'); const eps = all.filter(c => c.type === 'series');
      const catT = t => db.categories.filter(c => (c.type || 'live') === t);
      if (a === 'get_vod_categories') return send(res, 200, catT('movie').map(c => ({ category_id: String(c.id), category_name: c.name, parent_id: 0 })));
      if (a === 'get_vod_streams') { const cid = q.get('category_id'); return send(res, 200, movies.filter(c => !cid || String(c.category_id) === cid).map((c, i) => ({ num: i + 1, name: c.name, stream_type: 'movie', stream_id: c.id, stream_icon: c.logo || '', rating: '0', added: '0', category_id: String(c.category_id || ''), container_extension: 'mp4', custom_sid: '', direct_source: '' }))); }
      if (a === 'get_vod_info') { const c = movies.find(x => String(x.id) === q.get('vod_id')); if (!c) return send(res, 200, []); return send(res, 200, { info: { name: c.name, movie_image: c.logo || '', plot: c.plot || '', genre: '', releasedate: '', rating: '0', duration: '' }, movie_data: { stream_id: c.id, name: c.name, added: '0', category_id: String(c.category_id || ''), container_extension: 'mp4', custom_sid: '', direct_source: '' } }); }
      const groups = () => { const g = new Map(); for (const e of eps) { const k = (e.series || e.name) + '|' + (e.category_id || ''); if (!g.has(k)) g.set(k, { id: e.id, name: e.series || e.name, logo: e.logo, cat: e.category_id, list: [] }); g.get(k).list.push(e); } return [...g.values()]; };
      if (a === 'get_series_categories') return send(res, 200, catT('series').map(c => ({ category_id: String(c.id), category_name: c.name, parent_id: 0 })));
      if (a === 'get_series') { const cid = q.get('category_id'); return send(res, 200, groups().filter(g => !cid || String(g.cat) === cid).map((g, i) => ({ num: i + 1, name: g.name, series_id: g.id, cover: g.logo || '', plot: '', cast: '', director: '', genre: '', releaseDate: '', last_modified: '0', rating: '0', rating_5based: 0, backdrop_path: [], youtube_trailer: '', episode_run_time: '', category_id: String(g.cat || '') }))); }
      if (a === 'get_series_info') { const g = groups().find(x => String(x.id) === q.get('series_id')); if (!g) return send(res, 200, []); const seasons = {}; for (const e of g.list) (seasons[e.season || 1] = seasons[e.season || 1] || []).push(e); const episodes = {}; for (const k of Object.keys(seasons)) episodes[k] = seasons[k].sort((a, b) => (a.episode || 0) - (b.episode || 0)).map((e, i) => ({ id: String(e.id), episode_num: e.episode || i + 1, title: e.name, container_extension: 'mp4', info: { movie_image: e.logo || '' }, custom_sid: '', added: '0', season: +k, direct_source: '' })); return send(res, 200, { seasons: Object.keys(seasons).map(k => ({ season_number: +k, name: 'Season ' + k, episode_count: String(seasons[k].length), cover: g.logo || '' })), info: { name: g.name, cover: g.logo || '', plot: '', category_id: String(g.cat || '') }, episodes }); }
      if (a === 'get_live_categories') return send(res, 200, catT('live').map(c => ({ category_id: String(c.id), category_name: c.name, parent_id: 0 })));
      if (a === 'get_live_streams') { const cid = q.get('category_id'); return send(res, 200, live.filter(c => !cid || String(c.category_id) === cid).map((c, i) => liveStream(c, i))); }
      if (a === 'get_short_epg' || a === 'get_simple_data_table') return send(res, 200, { epg_listings: [] });
      return send(res, 200, []); // vod / series not supported (empty lists)
    }
    let m = path.match(/^\/(?:live\/|movie\/|series\/)?([^/]+)\/([^/]+)\/(\d+)(?:\.\w+)?$/);
    if (m && !path.startsWith('/api/')) {
      const l = findLine(db, m[1], m[2]); const c = db.channels.find(c => String(c.id) === m[3]);
      if (!l || !lineActive(l) || !c || c.enabled === false) return send(res, 403, 'Forbidden', 'text/plain');
      { const sh = checkShare(l, req);
        if (sh === 'just-locked') { await save(db); return send(res, 403, 'Locked: account opened on another device', 'text/plain'); }
        if (sh === 'locked') return send(res, 403, 'Locked', 'text/plain');
        if (sh === 'ok') save(db).catch(() => {}); }
      res.writeHead(302, { Location: c.url }); return res.end();
    }
    // ---- Admin API ----
    if (path.startsWith('/api/')) {
      const effPw = (db.settings && db.settings.admin_password) || ADMIN_PASSWORD;
      if (req.headers['x-admin-password'] !== effPw) return send(res, 401, { error: 'unauthorized' });
      const body = req.method === 'GET' ? {} : await readBody(req);
      const [, , kind, id] = path.split('/');
      if (req.method === 'GET' && kind === 'all') return send(res, 200, Object.assign({}, db, { managed: !!rem }));
      if (kind === 'change-password' && req.method === 'POST') {
        if (String(body.current || '') !== effPw) return send(res, 400, { error: 'كلمة السر الحالية غلط' });
        if (String(body.password || '').length < 8) return send(res, 400, { error: 'كلمة السر الجديدة لازم 8 حروف على الأقل' });
        db.settings = db.settings || {}; db.settings.admin_password = String(body.password);
        await save(db); return send(res, 200, { ok: true });
      }
      if (kind === 'mail-test' && req.method === 'POST') {
        const adm = String((db.settings || {}).admin_email || '');
        if (!adm) return send(res, 400, { error: 'مفيش إيميل محفوظ' });
        const r2 = await sendMail(db, adm, 'اختبار إرسال من لوحة xpanel', 'لو وصلتك الرسالة دي يبقى الإرسال شغال.');
        return send(res, r2.ok ? 200 : 500, r2);
      }
      if (kind === 'import' && req.method === 'POST') {
        if (rem) return send(res, 400, { error: 'managed by shared list' });
        if (!okUrl(body.url)) return send(res, 400, { error: 'ضع رابط http/https' });
        db.sources = db.sources || []; const src = { id: db.nextId++, url: body.url, category_id: body.category_id || null, type: body.type || '', only: body.only || '', groups: body.groups || null, skipGroups: body.skipGroups || null, last: 0 };
        let d; try { d = await runImport(db, src); } catch (e) { d = { items: [], note: String(e) }; src.error = d.note; }
        if (d.items.length) { db.sources.push(src); await save(db); }
        return send(res, 200, { imported: src.count || 0, found: d.items.length, note: d.note || '', source: d.items.length ? src.id : null });
      }
      if (kind === 'sources' && req.method === 'POST' && id) { const src = (db.sources || []).find(x => String(x.id) === id); if (!src) return send(res, 404, { error: 'not found' }); const d = await runImport(db, src); await save(db); return send(res, 200, { imported: src.count || 0, note: d.note || '' }); }
      if (kind === 'sources' && req.method === 'DELETE') { const src = (db.sources || []).find(x => String(x.id) === id); db.sources = (db.sources || []).filter(x => String(x.id) !== id); db.channels = db.channels.filter(c => String(c.src) !== id); await save(db); return send(res, 200, { ok: true }); }
      if (kind === 'heal') { if (req.method === 'GET') return send(res, 200, db.heal || {}); const r3 = await healSlice(db); await save(db); return send(res, 200, r3); }
      if (kind === 'wipe' && req.method === 'POST') { db.channels = []; db.sources = []; db.categories = []; await save(db); return send(res, 200, { ok: true }); }
      if (kind === 'bulk-delete' && req.method === 'POST') { const ids = new Set((body.ids || []).map(String)); if (body.kind === 'sources') { db.sources = (db.sources || []).filter(x => !ids.has(String(x.id))); db.channels = db.channels.filter(c => !ids.has(String(c.src))); } else { const cc = { categories: db.categories, channels: db.channels, lines: db.lines }[body.kind]; if (!cc) return send(res, 400, { error: 'unknown' }); for (let i = cc.length - 1; i >= 0; i--) if (ids.has(String(cc[i].id))) cc.splice(i, 1); } await save(db); return send(res, 200, { ok: true }); }
      const coll = { categories: db.categories, channels: db.channels, lines: db.lines }[kind];
      if (!coll) return send(res, 404, { error: 'unknown' });
      if (rem && kind !== 'lines' && kind !== 'import' && req.method !== 'GET') return send(res, 400, { error: 'channels are managed by the shared list (CHANNELS_URL)' });
      if (req.method === 'POST') {
        if (kind === 'channels') {
          const u0 = String(body.url || '').trim();
          if (!okUrl(u0)) return send(res, 400, { error: 'name and http(s) url required' });
          const isList = /\.m3u(\?|$)/i.test(u0), direct = /\.(m3u8|mp4|ts|mpd|m4v|mkv|webm)(\?|$)/i.test(u0);
          if (isList || !direct) { // لصق قايمة أو صفحة في خانة القناة: نحلها ونستوردها بدل ما نرفضها
            let d; try { d = await detect(u0); } catch (e) { d = { items: [], note: String(e) }; }
            const found = (d && d.items) || [];
            if (found.length === 1 && body.name) { const it = found[0]; const t = body.type || it.type || 'live';
              const cid = body.category_id || ensureCat(db, classify({ name: body.name, series: body.series, country: it.country, group: it.group, lang: it.lang }, t), t);
              coll.push({ id: db.nextId++, name: body.name, url: it.url, logo: body.logo || it.logo || '', category_id: cid, epg_id: '', enabled: true, type: t, series: body.series || '', season: +body.season || 0, episode: +body.episode || 0 });
              await save(db); return send(res, 200, coll[coll.length - 1]); }
            if (found.length > 1) { db.sources = db.sources || [];
              const src = { id: db.nextId++, url: u0, category_id: body.category_id || null, type: body.type || '', last: 0 };
              let r2; try { r2 = await runImport(db, src); } catch (e) { r2 = { items: [], note: String(e) }; src.error = r2.note; }
              if (r2.items.length) { db.sources.push(src); await save(db); }
              return send(res, 200, { imported: src.count || 0, found: r2.items.length, note: r2.note || '', source: r2.items.length ? src.id : null, playlist: true }); }
            return send(res, 400, { error: (d && d.note) || 'مفيش رابط بث اتلاقى في اللينك ده' });
          }
          if (!body.name) return send(res, 400, { error: 'اكتب اسم القناة الأول' });
          const t = body.type || 'live'; const cid = body.category_id || ensureCat(db, classify({ name: body.name, series: body.series }, t), t); coll.push({ id: db.nextId++, name: body.name, url: u0, logo: body.logo || '', category_id: cid, epg_id: body.epg_id || '', enabled: true, type: t, series: body.series || '', season: +body.season || 0, episode: +body.episode || 0 }); }
        else if (kind === 'categories') { if (!body.name) return send(res, 400, { error: 'name required' }); coll.push({ id: db.nextId++, name: body.name, type: body.type || 'live' }); }
        else { const days = Number(body.days); coll.push({ id: db.nextId++, username: body.username || 'u' + rnd(6), password: body.password || rnd(8), expires: days ? Math.floor(Date.now() / 1000) + days * 86400 : 0, created: Math.floor(Date.now() / 1000), max_connections: body.max_connections || 1, enabled: true, note: body.note || '' }); }
        await save(db); return send(res, 200, coll[coll.length - 1]);
      }
      if (req.method === 'PUT' || req.method === 'PATCH') { const it = coll.find(x => String(x.id) === id); if (!it) return send(res, 404, { error: 'not found' }); for (const k of Object.keys(body)) if (k !== 'id') it[k] = body[k]; await save(db); return send(res, 200, it); }
      if (req.method === 'DELETE') { const i = coll.findIndex(x => String(x.id) === id); if (i < 0) return send(res, 404, { error: 'not found' }); coll.splice(i, 1); await save(db); return send(res, 200, { ok: true }); }
    }
    return send(res, 404, 'Not found', 'text/plain');
  } catch (e) { return send(res, 500, { error: String(e) }); }
}

const ADMIN_HTML = `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>لوحة التحكم</title>
<style>
*{box-sizing:border-box}body{font-family:system-ui,Tahoma,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:12px;max-width:760px;margin:auto}
h2{margin:18px 0 8px;font-size:18px}input,select,button{font:inherit;padding:10px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#e2e8f0;margin:3px 0;max-width:100%}
input,select{width:100%}button{cursor:pointer;background:#2563eb;border:0;width:auto}button.g{background:#334155}button.r{background:#b91c1c}
.card{background:#1e293b;border-radius:12px;padding:12px;margin:8px 0}.row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.k{color:#94a3b8;font-size:12px;min-width:70px}.v{direction:ltr;text-align:left;word-break:break-all;flex:1;font-family:monospace;font-size:13px}
.off{opacity:.5}.tag{font-size:12px;padding:2px 8px;border-radius:99px;background:#334155}.ok{background:#166534}.bad{background:#991b1b}
small{color:#94a3b8}
</style>
<div id="login" class="card"><b>كلمة سر اللوحة</b><input id="pw" type="password" autocomplete="current-password"><button onclick="enter()">دخول</button><div id="err" style="color:#f87171"></div><button class="g" style="margin-top:8px" onclick="document.getElementById(\'forgot\').style.display=\'block\'">نسيت كلمة السر</button><div id="forgot" style="display:none;margin-top:8px"><input id="fgm" placeholder="اكتب إيميلك" style="direction:ltr"><button class="g" onclick="forgot()">ابعت رابط التعيين</button><div id="fgr" style="color:#94a3b8;font-size:13px"></div></div></div><div id="pwcard" class="card" style="display:none"><b>تغيير كلمة السر</b><input id="cp1" type="password" placeholder="كلمة السر الحالية" autocomplete="current-password"><input id="cp2" type="password" placeholder="كلمة السر الجديدة (8 حروف على الأقل)" autocomplete="new-password"><button onclick="chpw()">حفظ</button><div id="cpr" style="color:#f87171"></div></div>
<div id="app" style="display:none"></div>
<script>
var DB,PW=sessionStorage.getItem('pw')||'',BASE=location.origin,PORT=location.port||(location.protocol=='https:'?'443':'80');
function $(s){return document.querySelector(s)}
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function api(m,p,b){return fetch('/api/'+p,{method:m,headers:{'x-admin-password':PW,'Content-Type':'application/json'},body:b?JSON.stringify(b):undefined}).then(function(r){return r.json()})}
function enter(){PW=$('#pw').value;load()}
function forgot(){var e=document.getElementById('fgm').value,r=document.getElementById('fgr');r.textContent='بيبعت...';fetch('/api/forgot',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:e})}).then(function(x){return x.json()}).then(function(d){r.textContent=(d&&d.sent===false)?'الإرسال مش متظبط في اللوحة لسه.':(d.note||'تم')}).catch(function(){r.textContent='حصلت مشكلة، جرب تاني'})}
function chpw(){var a=document.getElementById('cp1').value,b=document.getElementById('cp2').value,o=document.getElementById('cpr');o.style.color='#f87171';fetch('/api/change-password',{method:'POST',headers:{'x-admin-password':PW,'Content-Type':'application/json'},body:JSON.stringify({current:a,password:b})}).then(function(x){return x.json()}).then(function(d){if(d.error){o.textContent=d.error;return}o.style.color='#4ade80';o.textContent='تم تغيير كلمة السر';sessionStorage.removeItem('pw');setTimeout(function(){location.reload()},1200)})}
function load(){api('GET','all').then(function(d){if(d.error){$('#err').textContent='كلمة السر غلط';sessionStorage.removeItem('pw');return}sessionStorage.setItem('pw',PW);DB=d;$('#login').style.display='none';$('#app').style.display='block';var pc=document.getElementById('pwcard');if(pc)pc.style.display='block';render()})}
function cp(t,b){navigator.clipboard.writeText(t).then(function(){var o=b.textContent;b.textContent='تم';setTimeout(function(){b.textContent=o},900)})}
function field(k,v){return '<div class="row"><span class="k">'+k+'</span><span class="v">'+esc(v)+'</span><button class="g" data-c="'+esc(v)+'" onclick="cp(this.dataset.c,this)">نسخ</button></div>'}
function fmt(l){if(!l.expires)return 'بدون انتهاء';var d=new Date(l.expires*1000);return d.toLocaleDateString('en-GB')}
function active(l){return l.enabled!==false&&(!l.expires||l.expires*1000>Date.now())}
function render(){
var h='<h2>الاشتراكات (Lines)</h2><div class="card"><div class="row"><input id="lu" placeholder="اسم المستخدم (تلقائي)" style="flex:1"><input id="lp" placeholder="كلمة السر (تلقائي)" style="flex:1"></div><div class="row"><input id="ld" type="number" placeholder="عدد الأيام (فاضي = بدون انتهاء)" style="flex:1"><input id="ln" placeholder="ملاحظة (اسم الشخص)" style="flex:1"></div><button onclick="addLine()">إضافة اشتراك</button></div>';
DB.lines.forEach(function(l){
h+='<div class="card'+(active(l)?'':' off')+'"><div class="row"><b>'+esc(l.note||l.username)+'</b><span class="tag '+(active(l)?'ok':'bad')+'">'+(l.enabled===false?'موقوف':(active(l)?'شغال':'منتهي'))+'</span>'+(l.locked?'<span class="tag bad">مقفول 🔒 (اتفتح من جهاز تاني)</span>':'')+'<small>ينتهي: '+fmt(l)+'</small></div>'
+field('Server URL',BASE)+field('Port',PORT)+field('Username',l.username)+field('Password',l.password)
+field('M3U',BASE+'/get.php?username='+l.username+'&password='+l.password+'&type=m3u_plus&output=ts')
+'<div class="row"><button class="g" onclick="toggleLine('+l.id+','+(l.enabled===false)+')">'+(l.enabled===false?'تشغيل':'إيقاف')+'</button><button class="g" onclick="extend('+l.id+',30)">+30 يوم</button>'+(l.locked?'<button class="g" onclick="unlock('+l.id+')">فك القفل</button>':'')+'<button class="r" onclick="del(\\'lines\\','+l.id+')">حذف</button></div></div>'});
var managed=!!DB.managed;
h+='<h2>القنوات (روابط رسمية فقط)</h2>';
if(managed)h+='<div class="card"><small>القنوات بتيجي من القائمة المشتركة (CHANNELS_URL). عدّل ملف channels.json في GitHub.</small></div>';
else h+='<div class="card"><input id="chn" placeholder="اسم القناة"><input id="chu" placeholder="رابط البث الرسمي (http/https .m3u8)" style="direction:ltr"><input id="chl" placeholder="رابط اللوجو (اختياري)" style="direction:ltr"><select id="chc"><option value="">بدون قسم</option>'+DB.categories.map(function(c){return '<option value="'+c.id+'">'+esc(c.name)+'</option>'}).join('')+'</select><button onclick="addCh()">إضافة قناة</button></div>';
if(!managed&&DB.channels.length)h+='<div class="row"><button class="g" onclick="selAll(\\'channels\\',true)">تحديد الكل</button><button class="g" onclick="selAll(\\'channels\\',false)">إلغاء التحديد</button><button class="r" onclick="bulkDel(\\'channels\\')">حذف المحدد</button></div>';
DB.channels.forEach(function(c){h+='<div class="card'+(c.enabled===false?' off':'')+'"><div class="row">'+(managed?'':'<input type="checkbox" data-sel="channels" value="'+c.id+'">')+'<b>'+esc(c.name)+'</b><small>#'+c.id+'</small></div><div class="v">'+esc(c.url)+'</div>'+(managed?'':'<div class="row"><button class="g" onclick="toggleCh('+c.id+','+(c.enabled===false)+')">'+(c.enabled===false?'تشغيل':'إيقاف')+'</button><button class="r" onclick="del(\\'channels\\','+c.id+')">حذف</button></div>')+'</div>'});
if(!managed){h+='<h2>الأقسام</h2><div class="card"><div class="row"><input id="cn" placeholder="اسم القسم" style="flex:1"><button onclick="addCat()">إضافة</button></div><div class="row"><button class="g" onclick="selAll(\\'categories\\',true)">تحديد الكل</button><button class="r" onclick="bulkDel(\\'categories\\')">حذف المحدد</button></div>'+DB.categories.map(function(c){return '<div class="row"><input type="checkbox" data-sel="categories" value="'+c.id+'"><span class="v">'+esc(c.name)+'</span><button class="r" onclick="del(\\'categories\\','+c.id+')">حذف</button></div>'}).join('')+'</div>'}
h+='<p><button class="r" onclick="wipeAll()">🗑 مسح كل المحتوى (قنوات + أقسام + مصادر)</button></p>';
h+='<p><button class="g" onclick="sessionStorage.removeItem(\\'pw\\');location.reload()">خروج</button></p>';
$('#app').innerHTML=h;extra()}
function done(r){if(r&&r.error)alert(r.error);load()}
function addLine(){api('POST','lines',{username:$('#lu').value,password:$('#lp').value,days:$('#ld').value,note:$('#ln').value}).then(done)}
function addCh(){var u=$('#chu').value.trim(),n=$('#chn').value.trim();if(u&&/\\.m3u(\\?|$)/i.test(u)&&!n){if(!confirm('الرابط ده قايمة قنوات كاملة (M3U) مش قناة واحدة. أستوردها كلها؟'))return;$('#im').textContent='بيستورد... ممكن ياخد شوية';api('POST','import',{url:u,category_id:+$('#chc').value||null}).then(function(r){if(r.error){alert(r.error);return}alert((r.imported||0)+' قناة اتضافت'+(r.note?'\\n'+r.note:''));load()});return}api('POST','channels',{name:n,url:u,logo:$('#chl').value,category_id:+$('#chc').value||null}).then(function(r){if(r&&r.imported){alert((r.imported||0)+' قناة اتضافت من القايمة'+(r.note?'\\n'+r.note:''));return load()}done(r)})}
function addCat(){api('POST','categories',{name:$('#cn').value}).then(done)}
function del(k,id){if(confirm('تأكيد الحذف؟'))api('DELETE',k+'/'+id).then(done)}
function toggleLine(id,on){api('PUT','lines/'+id,{enabled:on}).then(done)}
function toggleCh(id,on){api('PUT','channels/'+id,{enabled:on}).then(done)}
function unlock(id){api('PUT','lines/'+id,{locked:false,sessions:{}}).then(done)}
function selAll(k,on){document.querySelectorAll('input[data-sel="'+k+'"]').forEach(function(x){x.checked=on})}
function bulkDel(k){var ids=[];document.querySelectorAll('input[data-sel="'+k+'"]:checked').forEach(function(x){ids.push(+x.value)});if(!ids.length)return alert('حدد عناصر الأول');if(confirm('حذف '+ids.length+' عنصر؟'))api('POST','bulk-delete',{kind:k,ids:ids}).then(done)}
function wipeAll(){if(confirm('ده هيمسح كل القنوات والأقسام والمصادر نهائياً! متأكد؟')&&confirm('تأكيد أخير: مسح كل المحتوى؟ (الاشتراكات هتفضل)'))api('POST','wipe').then(done)}
function extend(id,d){var l=DB.lines.filter(function(x){return x.id==id})[0];var base=Math.max(l.expires||0,Math.floor(Date.now()/1000));api('PUT','lines/'+id,{expires:base+d*86400}).then(done)}

var TN={live:"بث مباشر",movie:"أفلام",series:"مسلسلات"};
function opts(t){return "<option value=\\"\\">بدون قسم</option>"+DB.categories.filter(function(c){return !t||(c.type||"live")==t}).map(function(c){return "<option value=\\""+c.id+"\\">"+esc(c.name)+"</option>"}).join("")}
function extra(){
var h="<h2>استيراد من رابط</h2><div class=\\"card\\"><div class=\\"v\\" style=\\"color:#fbbf24;font-family:inherit;direction:rtl\\">⚠️ مصادر رسمية وقانونية فقط (قنوات مجانية رسمية، Internet Archive، قوايم المصدر الرسمي). ممنوع أي بث مقرصن أو إعادة بث قنوات مدفوعة.</div>"
+"<input id=\\"iu\\" placeholder=\\"الصق أي رابط: M3U / m3u8 / صفحة موقع رسمي / Internet Archive\\" style=\\"direction:ltr\\"><select id=\\"ic\\">"+opts("")+"</select>"
+"<select id=\\"it\\"><option value=\\"\\">النوع تلقائي</option><option value=\\"live\\">بث مباشر</option><option value=\\"movie\\">أفلام</option><option value=\\"series\\">مسلسلات</option></select><button onclick=\\"doImport()\\">استيراد</button><div id=\\"im\\"></div><div class=\\"row\\" style=\\"margin-top:6px\\"><small>قوايم جاهزة (iptv-org):</small><button class=\\"g\\" onclick=\\"pickImp(0)\\">مصر</button><button class=\\"g\\" onclick=\\"pickImp(1)\\">عربي</button></div><small>الفهرس العالمي بيتبدل تلقائي بقايمة عربي لأنه +11 ألف قناة. بيتحدّث تلقائي كل يوم.</small></div>";
h+="<h2>المصادر المستوردة</h2>"+((DB.sources||[]).length?'<div class="row"><button class="g" onclick="selAll(\\'sources\\',true)">تحديد الكل</button><button class="r" onclick="bulkDel(\\'sources\\')">حذف المحدد</button></div>'+(DB.sources||[]).map(function(x){return "<div class=\\"card\\"><div class=\\"row\\"><input type='checkbox' data-sel='sources' value='"+x.id+"'></div><div class=\\"v\\">"+esc(x.url)+"</div><small>"+(x.count||0)+" عنصر"+(x.error?" - "+esc(x.error):"")+"</small><div class=\\"row\\"><button class=\\"g\\" onclick=\\"refSrc("+x.id+")\\">تحديث</button><button class=\\"r\\" onclick=\\"del(\\'sources\\',"+x.id+")\\">حذف</button></div></div>"}).join(""):"<div class=\\"card\\"><small>لسه مفيش</small></div>");
h+="<h2>إضافة يدوية (فيلم / حلقة مسلسل)</h2><div class=\\"card\\"><input id=\\"mn\\" placeholder=\\"الاسم\\"><input id=\\"mu\\" placeholder=\\"رابط mp4 / m3u8 رسمي\\" style=\\"direction:ltr\\"><select id=\\"mt\\" onchange=\\"document.getElementById(\\'ms\\').style.display=this.value==\\'series\\'?\\'block\\':\\'none\\'\\"><option value=\\"movie\\">فيلم</option><option value=\\"series\\">حلقة مسلسل</option><option value=\\"live\\">بث مباشر</option></select><select id=\\"mc\\">"+opts("")+"</select>"
+"<div id=\\"ms\\" style=\\"display:none\\"><input id=\\"msn\\" placeholder=\\"اسم المسلسل\\"><input id=\\"mse\\" type=\\"number\\" placeholder=\\"رقم الموسم\\"><input id=\\"mep\\" type=\\"number\\" placeholder=\\"رقم الحلقة\\"></div><button onclick=\\"addManual()\\">إضافة</button></div>";
h+="<h2>قسم جديد</h2><div class=\\"card\\"><input id=\\"xn\\" placeholder=\\"اسم القسم (مع إيموجي)\\"><select id=\\"xt\\"><option value=\\"live\\">بث مباشر</option><option value=\\"movie\\">أفلام</option><option value=\\"series\\">مسلسلات</option></select><button onclick=\\"addCat2()\\">إضافة قسم</button></div>";
h+="<h2>فحص القنوات (تلقائي كل ليلة)</h2><div class=\\"card\\"><div id=\\"hl\\">"+healText()+"</div><div class=\\"row\\"><button class=\\"g\\" onclick=\\"healNow()\\">افحص دفعة دلوقتي</button></div><div id=\\"hm\\" style=\\"color:#94a3b8;font-size:13px\\"></div></div>";
document.getElementById("app").insertAdjacentHTML("beforeend",h)}
function pickImp(i){var u=['https://iptv-org.github.io/iptv/countries/eg.m3u','https://iptv-org.github.io/iptv/languages/ara.m3u'][i];document.getElementById('iu').value=u}
function healText(){var x=(DB.heal&&DB.heal.last)||null;if(!x)return 'لسه مفيش فحص كامل للقنوات';var d=new Date(x.at);return 'آخر فحص: '+d.toLocaleString('en-GB')+'<br>اتفحص '+x.checked+' - شغال '+x.healthy+' - اتغير '+x.swapped+' - واقف '+x.dead+' - مفيش بديل مجاني '+x.nofree+' - مرفوض من المصدر '+x.auth}
function healNow(){var m=document.getElementById('hm');m.textContent='بيفحص... ممكن ياخد نص دقيقة';api('POST','heal').then(function(r){if(r.error){m.textContent=r.error;return}m.textContent='اتفحص '+(r.checked||0)+' - شغال '+(r.healthy||0)+' - اتغير '+(r.swapped||0)+' - واقف '+(r.dead||0)+(r.done?' (خلصت الليلة)':' (فاضل باقي القنوات)');load()})}
function doImport(){var m=document.getElementById("im");m.textContent="بيستورد... (ممكن ياخد دقيقة)";api("POST","import",{url:$("#iu").value,category_id:+$("#ic").value||null,type:$("#it").value}).then(function(r){if(r.error){m.textContent=r.error;return}if(!r.found){m.textContent=r.note||"مفيش حاجة تتستورد";return}load()})}
function refSrc(id){api("POST","sources/"+id).then(function(r){alert(r.note||("تم: "+r.imported));load()})}
function addManual(){api("POST","channels",{name:$("#mn").value,url:$("#mu").value,type:$("#mt").value,category_id:+$("#mc").value||null,series:$("#msn").value,season:$("#mse").value,episode:$("#mep").value}).then(done)}
function addCat2(){api("POST","categories",{name:$("#xn").value,type:$("#xt").value}).then(done)}
if(PW)load();
</script></html>
`;

module.exports = handler;
if (require.main === module) http.createServer(handler).listen(process.env.PORT || 8080, () => console.log('listening'));
