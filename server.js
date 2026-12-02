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
const empty = () => ({ categories: [], channels: [], lines: [], nextId: 1 });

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

function findLine(db, u, p) { return db.lines.find(l => l.username === u && l.password === p); }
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
  for (const c of db.channels.filter(c => c.enabled !== false)) {
    const cat = db.categories.find(x => x.id === c.category_id);
    out += `#EXTINF:-1 tvg-id="${c.epg_id || ''}" tvg-name="${c.name}" tvg-logo="${c.logo || ''}" group-title="${cat ? cat.name : ''}",${c.name}\n${base}/live/${l.username}/${l.password}/${c.id}.ts\n`;
  }
  return out;
}

async function handler(req, res) {
  if (req.method === 'OPTIONS') return send(res, 204, '');
  const url = new URL(req.url, 'http://x'), path = url.pathname, q = url.searchParams;
  try {
    if (path === '/' ) return send(res, 200, 'Xtream-compatible panel. Admin at /admin', 'text/plain');
    if (path === '/admin') return send(res, 200, ADMIN_HTML, 'text/html');
    const db = await load();
    const rem = await syncRemote(); if (rem) { db.categories = rem.categories; db.channels = rem.channels; }
    // ---- Xtream player API ----
    if (path === '/player_api.php' || path === '/get.php' || path === '/panel_api.php') {
      const l = findLine(db, q.get('username'), q.get('password'));
      if (!l) return send(res, 200, { user_info: { auth: 0 } });
      if (path === '/get.php') return lineActive(l) ? send(res, 200, m3u(db, origin(req), l), 'audio/x-mpegurl') : send(res, 403, 'Expired', 'text/plain');
      const a = q.get('action');
      if (!a) return send(res, 200, userInfo(l, req));
      if (!lineActive(l)) return send(res, 200, []);
      const live = db.channels.filter(c => c.enabled !== false);
      if (a === 'get_live_categories') return send(res, 200, db.categories.map(c => ({ category_id: String(c.id), category_name: c.name, parent_id: 0 })));
      if (a === 'get_live_streams') { const cid = q.get('category_id'); return send(res, 200, live.filter(c => !cid || String(c.category_id) === cid).map((c, i) => liveStream(c, i))); }
      if (a === 'get_short_epg' || a === 'get_simple_data_table') return send(res, 200, { epg_listings: [] });
      return send(res, 200, []); // vod / series not supported (empty lists)
    }
    let m = path.match(/^\/(?:live\/)?([^/]+)\/([^/]+)\/(\d+)(?:\.\w+)?$/);
    if (m && (path.startsWith('/live/') || !path.startsWith('/api/'))) {
      const l = findLine(db, m[1], m[2]); const c = db.channels.find(c => String(c.id) === m[3]);
      if (!l || !lineActive(l) || !c || c.enabled === false) return send(res, 403, 'Forbidden', 'text/plain');
      res.writeHead(302, { Location: c.url }); return res.end();
    }
    // ---- Admin API ----
    if (path.startsWith('/api/')) {
      if (req.headers['x-admin-password'] !== ADMIN_PASSWORD) return send(res, 401, { error: 'unauthorized' });
      const body = req.method === 'GET' ? {} : await readBody(req);
      const [, , kind, id] = path.split('/');
      if (req.method === 'GET' && kind === 'all') return send(res, 200, Object.assign({}, db, { managed: !!rem }));
      const coll = { categories: db.categories, channels: db.channels, lines: db.lines }[kind];
      if (!coll) return send(res, 404, { error: 'unknown' });
      if (rem && kind !== 'lines' && req.method !== 'GET') return send(res, 400, { error: 'channels are managed by the shared list (CHANNELS_URL)' });
      if (req.method === 'POST') {
        if (kind === 'channels') { if (!body.name || !okUrl(body.url)) return send(res, 400, { error: 'name and http(s) url required' }); coll.push({ id: db.nextId++, name: body.name, url: body.url, logo: body.logo || '', category_id: body.category_id || null, epg_id: body.epg_id || '', enabled: true }); }
        else if (kind === 'categories') { if (!body.name) return send(res, 400, { error: 'name required' }); coll.push({ id: db.nextId++, name: body.name }); }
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
<div id="login" class="card"><b>كلمة سر اللوحة</b><input id="pw" type="password" autocomplete="current-password"><button onclick="enter()">دخول</button><div id="err" style="color:#f87171"></div></div>
<div id="app" style="display:none"></div>
<script>
var DB,PW=sessionStorage.getItem('pw')||'',BASE=location.origin,PORT=location.port||(location.protocol=='https:'?'443':'80');
function $(s){return document.querySelector(s)}
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function api(m,p,b){return fetch('/api/'+p,{method:m,headers:{'x-admin-password':PW,'Content-Type':'application/json'},body:b?JSON.stringify(b):undefined}).then(function(r){return r.json()})}
function enter(){PW=$('#pw').value;load()}
function load(){api('GET','all').then(function(d){if(d.error){$('#err').textContent='كلمة السر غلط';sessionStorage.removeItem('pw');return}sessionStorage.setItem('pw',PW);DB=d;$('#login').style.display='none';$('#app').style.display='block';render()})}
function cp(t,b){navigator.clipboard.writeText(t).then(function(){var o=b.textContent;b.textContent='تم';setTimeout(function(){b.textContent=o},900)})}
function field(k,v){return '<div class="row"><span class="k">'+k+'</span><span class="v">'+esc(v)+'</span><button class="g" data-c="'+esc(v)+'" onclick="cp(this.dataset.c,this)">نسخ</button></div>'}
function fmt(l){if(!l.expires)return 'بدون انتهاء';var d=new Date(l.expires*1000);return d.toLocaleDateString('en-GB')}
function active(l){return l.enabled!==false&&(!l.expires||l.expires*1000>Date.now())}
function render(){
var h='<h2>الاشتراكات (Lines)</h2><div class="card"><div class="row"><input id="lu" placeholder="اسم المستخدم (تلقائي)" style="flex:1"><input id="lp" placeholder="كلمة السر (تلقائي)" style="flex:1"></div><div class="row"><input id="ld" type="number" placeholder="عدد الأيام (فاضي = بدون انتهاء)" style="flex:1"><input id="ln" placeholder="ملاحظة (اسم الشخص)" style="flex:1"></div><button onclick="addLine()">إضافة اشتراك</button></div>';
DB.lines.forEach(function(l){
h+='<div class="card'+(active(l)?'':' off')+'"><div class="row"><b>'+esc(l.note||l.username)+'</b><span class="tag '+(active(l)?'ok':'bad')+'">'+(l.enabled===false?'موقوف':(active(l)?'شغال':'منتهي'))+'</span><small>ينتهي: '+fmt(l)+'</small></div>'
+field('Server URL',BASE)+field('Port',PORT)+field('Username',l.username)+field('Password',l.password)
+field('M3U',BASE+'/get.php?username='+l.username+'&password='+l.password+'&type=m3u_plus&output=ts')
+'<div class="row"><button class="g" onclick="toggleLine('+l.id+','+(l.enabled===false)+')">'+(l.enabled===false?'تشغيل':'إيقاف')+'</button><button class="g" onclick="extend('+l.id+',30)">+30 يوم</button><button class="r" onclick="del(\\'lines\\','+l.id+')">حذف</button></div></div>'});
var managed=!!DB.managed;
h+='<h2>القنوات (روابط رسمية فقط)</h2>';
if(managed)h+='<div class="card"><small>القنوات بتيجي من القائمة المشتركة (CHANNELS_URL). عدّل ملف channels.json في GitHub.</small></div>';
else h+='<div class="card"><input id="chn" placeholder="اسم القناة"><input id="chu" placeholder="رابط البث الرسمي (http/https .m3u8)" style="direction:ltr"><input id="chl" placeholder="رابط اللوجو (اختياري)" style="direction:ltr"><select id="chc"><option value="">بدون قسم</option>'+DB.categories.map(function(c){return '<option value="'+c.id+'">'+esc(c.name)+'</option>'}).join('')+'</select><button onclick="addCh()">إضافة قناة</button></div>';
DB.channels.forEach(function(c){h+='<div class="card'+(c.enabled===false?' off':'')+'"><div class="row"><b>'+esc(c.name)+'</b><small>#'+c.id+'</small></div><div class="v">'+esc(c.url)+'</div>'+(managed?'':'<div class="row"><button class="g" onclick="toggleCh('+c.id+','+(c.enabled===false)+')">'+(c.enabled===false?'تشغيل':'إيقاف')+'</button><button class="r" onclick="del(\\'channels\\','+c.id+')">حذف</button></div>')+'</div>'});
if(!managed){h+='<h2>الأقسام</h2><div class="card"><div class="row"><input id="cn" placeholder="اسم القسم" style="flex:1"><button onclick="addCat()">إضافة</button></div>'+DB.categories.map(function(c){return '<div class="row"><span class="v">'+esc(c.name)+'</span><button class="r" onclick="del(\\'categories\\','+c.id+')">حذف</button></div>'}).join('')+'</div>'}
h+='<p><button class="g" onclick="sessionStorage.removeItem(\\'pw\\');location.reload()">خروج</button></p>';
$('#app').innerHTML=h}
function done(r){if(r&&r.error)alert(r.error);load()}
function addLine(){api('POST','lines',{username:$('#lu').value,password:$('#lp').value,days:$('#ld').value,note:$('#ln').value}).then(done)}
function addCh(){api('POST','channels',{name:$('#chn').value,url:$('#chu').value,logo:$('#chl').value,category_id:+$('#chc').value||null}).then(done)}
function addCat(){api('POST','categories',{name:$('#cn').value}).then(done)}
function del(k,id){if(confirm('تأكيد الحذف؟'))api('DELETE',k+'/'+id).then(done)}
function toggleLine(id,on){api('PUT','lines/'+id,{enabled:on}).then(done)}
function toggleCh(id,on){api('PUT','channels/'+id,{enabled:on}).then(done)}
function extend(id,d){var l=DB.lines.filter(function(x){return x.id==id})[0];var base=Math.max(l.expires||0,Math.floor(Date.now()/1000));api('PUT','lines/'+id,{expires:base+d*86400}).then(done)}
if(PW)load();
</script></html>
`;

module.exports = handler;
if (require.main === module) http.createServer(handler).listen(process.env.PORT || 8080, () => console.log('listening'));
