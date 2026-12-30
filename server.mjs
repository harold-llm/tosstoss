// 토스증권 시세 대시보드 서버 — node server.mjs
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TossClient } from './lib/toss.mjs';
import { MockClient } from './lib/mock.mjs';
import { Market } from './lib/market.mjs';
import { News } from './lib/news.mjs';
import { Trader } from './lib/trader.mjs';
import { Assets } from './lib/assets.mjs';
import { Macro } from './lib/report.mjs';
import { execFile } from 'node:child_process';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(ROOT, process.env.MOCK === '1' ? 'data-mock' : 'data');
const PUBLIC = path.join(ROOT, 'public');
fs.mkdirSync(DATA, { recursive: true });

// ---- .env 로드 (외부 패키지 없이) ----
try {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch {}

const env = process.env;
const PORT = Number(env.PORT || 8742);
const HOST = env.HOST || '0.0.0.0';
const MOCK = env.MOCK === '1';
const PASSWORD = env.APP_PASSWORD || '';
// 게스트: 보기 전용 (보유·자산 비공개). 종목 추가, 직접 추가한 종목의 태그·삭제만 가능. GUEST_PASSWORD 를 설정해야 켜짐
const GUEST_PASSWORD = env.GUEST_PASSWORD || '';
// 게스트에게 자산 탭도 보여줄지 (보기만). 1 을 직접 넣어야만 켜짐
const GUEST_ASSETS = env.GUEST_ASSETS === '1';
const ASSET_ROLE = GUEST_ASSETS ? undefined : 'owner'; // undefined = 모두에게
const TLS = env.TLS_CERT && env.TLS_KEY;
const log = { info: (...a) => console.log(new Date().toISOString(), ...a), warn: (...a) => console.warn(new Date().toISOString(), ...a) };

if (PASSWORD.length < 8) {
  console.error('APP_PASSWORD(8자 이상)를 .env 에 설정하세요. 외부에서 접속 가능한 서버라 비밀번호 없이는 시작하지 않습니다.');
  process.exit(1);
}
const GUEST_ON = GUEST_PASSWORD.length >= 8 && GUEST_PASSWORD !== PASSWORD;
if (GUEST_PASSWORD && !GUEST_ON) console.warn('GUEST_PASSWORD 는 8자 이상이고 APP_PASSWORD 와 달라야 해요. 게스트 로그인을 끕니다.');
if (!MOCK && (!env.TOSS_CLIENT_ID || !env.TOSS_CLIENT_SECRET)) {
  console.error('TOSS_CLIENT_ID / TOSS_CLIENT_SECRET 을 .env 에 설정하세요. (화면만 미리 보려면 MOCK=1)');
  process.exit(1);
}

// ---- 세션 (HMAC 서명 쿠키) ----
const secretFile = path.join(DATA, 'session-secret');
let SECRET;
try { SECRET = fs.readFileSync(secretFile, 'utf8'); } catch {
  SECRET = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(secretFile, SECRET, { mode: 0o600 });
}
// 비밀번호가 바뀌면 해당 역할의 기존 세션 모두 무효화
const KEYS = {
  owner: crypto.createHmac('sha256', SECRET).update(PASSWORD).digest(),
  guest: crypto.createHmac('sha256', SECRET).update('guest:' + GUEST_PASSWORD).digest(),
};
const SESSION_DAYS = 30;
const sign = (role, v) => crypto.createHmac('sha256', KEYS[role]).update(role + ':' + v).digest('base64url');
const signOwnerLegacy = (v) => crypto.createHmac('sha256', KEYS.owner).update(v).digest('base64url');
// 쿠키: "owner.<exp>.<sig>" / "guest.<exp>.<sig>" (예전 "<exp>.<sig>" 는 owner)
const makeSession = (role) => { const exp = Date.now() + SESSION_DAYS * 86400_000; return `${role}.${exp}.${sign(role, String(exp))}`; };
const safeEq = (x, y) => { const a = Buffer.from(x), b = Buffer.from(y); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const sessionRole = (c) => {
  if (!c) return null;
  const parts = c.split('.');
  if (parts.length === 2) {
    const [exp, sig] = parts;
    return Number(exp) > Date.now() && safeEq(sig, signOwnerLegacy(exp)) ? 'owner' : null;
  }
  const [role, exp, sig] = parts;
  if (!(role in KEYS) || (role === 'guest' && !GUEST_ON) || !exp || !sig || Number(exp) < Date.now()) return null;
  return safeEq(sig, sign(role, exp)) ? role : null;
};
const pwEq = (input, pw) => {
  const a = crypto.createHash('sha256').update(String(input)).digest();
  const b = crypto.createHash('sha256').update(pw).digest();
  return crypto.timingSafeEqual(a, b);
};
const loginRole = (input) => (pwEq(input, PASSWORD) ? 'owner' : GUEST_ON && pwEq(input, GUEST_PASSWORD) ? 'guest' : null);
const cookies = (req) => {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
};

// 로그인 실패 제한: IP당 15분에 5회
const fails = new Map();
const clientIp = (req) => req.socket.remoteAddress || '';
const locked = (ip) => { const f = fails.get(ip); return f && f.count >= 5 && Date.now() - f.first < 15 * 60_000; };
const recordFail = (ip) => {
  const f = fails.get(ip);
  if (!f || Date.now() - f.first > 15 * 60_000) fails.set(ip, { count: 1, first: Date.now() });
  else f.count++;
};

// ---- 시세 ----
const client = MOCK ? new MockClient() : new TossClient({ clientId: env.TOSS_CLIENT_ID, clientSecret: env.TOSS_CLIENT_SECRET, dataDir: DATA, log });
// 시황: 유튜브 요약 Markdown 폴더 (선택)
const news = new News(env.YT_SUMMARIES_DIR, env.YT_CHANNELS, env.YT_CHIPS);
if (env.YT_SUMMARIES_DIR && !news.enabled) console.warn('YT_SUMMARIES_DIR 폴더가 없어요. 시황 기능을 끕니다:', env.YT_SUMMARIES_DIR);
else if (news.enabled) { try { log.info(`[news] 시황 요약 ${news.all().length}개`); } catch (e) { log.warn('[news] 요약 폴더를 읽지 못했어요', e.code || e.message); } }
const market = new Market({ client, dataDir: DATA, log, defaultWatch: MOCK ? ['035420', '035720', 'TSLA', 'MSFT', 'QQQ', '069500'] : [] });

// 자동매매 (주인 전용). 실전 모드는 .env 에 TRADE_LIVE=1 을 직접 넣어야만 켤 수 있다
const trader = new Trader({ market, client, dataDir: DATA, log, liveAllowed: !MOCK && env.TRADE_LIVE === '1' });
// 전체 금융 자산 (주인 전용): 토스 + 직접 입력한 다른 증권사·금
const assets = new Assets({ market, client, dataDir: DATA, log, macro: new Macro({ log, ...(MOCK ? { load: (s) => client.macro(s) } : {}) }) });
market.guestAssets = GUEST_ASSETS;
market.extraSymbols = () => [...trader.symbols(), ...assets.symbols()];

// ---- SSE 브로드캐스트 (틱은 250ms 단위로 묶어서 전송) ----
// 클라이언트별 역할을 기억해서, 게스트에게는 자기 관심종목 시세만 보낸다
const sseClients = new Map(); // res -> role
// 화면 파일이 바뀌면 열려 있는 페이지가 스스로 새로고침하도록, 시작 시점의 화면 버전을 알려준다
const BUILD = String(Math.max(...fs.readdirSync(PUBLIC).map((f) => fs.statSync(path.join(PUBLIC, f)).mtimeMs)) | 0);
const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const broadcast = (event, data, role) => { for (const [res, r] of sseClients) if (!role || r === role) send(res, event, data); };
let pendingTicks = new Map();
// tv = 직전 전송 이후 체결 수량 합 (웹소켓 체결분만, REST 갱신은 0) → 브라우저가 캔들 거래량에 누적
market.on('tick', (q, vol = 0) => {
  const prev = pendingTicks.get(q.symbol);
  pendingTicks.set(q.symbol, { ...market.publicQuote(q), tv: (prev?.tv || 0) + vol });
});
setInterval(() => {
  if (!pendingTicks.size) return;
  const all = [...pendingTicks.values()];
  for (const role of new Set(sseClients.values())) {
    const allowed = new Set(market.symbolsFor(role));
    const mine = all.filter((q) => allowed.has(q.symbol));
    if (mine.length) broadcast('ticks', mine, role);
  }
  pendingTicks = new Map();
}, 250);
assets.on('change', (v) => broadcast('assets', v, ASSET_ROLE));
trader.on('change', () => broadcast('trade', trader.state(), ASSET_ROLE));
trader.on('notify', (n) => {
  broadcast('trade-notify', n, 'owner');
  // 실제 주문·멈춤은 맥 알림으로도 보낸다
  if (n.important && !MOCK && process.platform === 'darwin') execFile('/usr/bin/osascript', ['-e', 'on run a', '-e', 'display notification (item 1 of a) with title "Cash flow matters 자동매매"', '-e', 'end run', n.msg], () => {});
});
market.on('holdings', () => broadcast('holdings', market.holdings, ASSET_ROLE));
market.on('meta', () => broadcast('meta', market.meta()));
market.on('tags', (role = 'owner') => {
  const g = market.guestView();
  broadcast('tags', { tags: g.tags, order: g.tagOrder }, 'guest');
  if (role === 'owner') { const p = market.profile(role); broadcast('tags', { tags: p.tags, order: p.tagOrder }, role); }
});
market.on('reads', (role = 'owner') => broadcast('reads', market.profile(role).reads, role));
market.on('cash', (role = 'owner') => { if (role === 'owner') broadcast('cash', market.profile(role).cash, role); });
market.on('hidden', () => broadcast('hidden', market.profile('owner').hidden, 'owner'));
market.on('stars', (role = 'owner') => broadcast('stars', market.profile(role).stars, role));
market.on('symbols', () => { for (const role of new Set(sseClients.values())) broadcast('snapshot', market.snapshot(role), role); });

// 시황: 요약 폴더에 새 파일이 생기거나 바뀌면 열려 있는 화면에 바로 알려준다
// fs.watch 로 즉시 감지하고, 놓치는 경우를 대비해 30초마다도 확인
let newsSig = '';
let newsTimer = null;
const checkNews = () => {
  clearTimeout(newsTimer);
  newsTimer = setTimeout(() => {
    let list;
    try { list = news.list(); } catch (e) { return log.warn('[news] 목록 실패', e.code || e.message); }
    const sig = list.items.map((x) => x.id + ':' + x.published + ':' + x.title + ':' + x.oneLine.length).join('|');
    if (sig === newsSig) return;
    const first = !newsSig;
    newsSig = sig;
    if (!first) { log.info(`[news] 시황 갱신 ${list.items.length}개`); broadcast('news', list, 'owner'); }
  }, 800); // 요약기가 파일을 쓰는 중일 수 있어 잠깐 기다렸다가 읽기
};
if (news.enabled) {
  checkNews();
  try { fs.watch(news.dir, () => checkNews()).on('error', (e) => log.warn('[news] 폴더 감시 중단', e.code || e.message)); }
  catch (e) { log.warn('[news] 폴더 감시 실패, 30초마다 확인해요', e.code || e.message); }
  setInterval(checkNews, 30_000).unref();
}
setInterval(() => broadcast('ping', Date.now()), 25_000);

// ---- HTTP ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://i.ytimg.com; connect-src 'self'; frame-ancestors 'none'",
  ...(TLS ? { 'Strict-Transport-Security': 'max-age=15552000' } : {}),
};

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS });
  res.end(JSON.stringify(body));
};
const readBody = (req) => new Promise((resolve, reject) => {
  let s = '';
  req.on('data', (c) => { s += c; if (s.length > 10_000) { reject(new Error('too large')); req.destroy(); } });
  req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error('bad json')); } });
});
const serveFile = (res, file, extraHeaders = {}) => {
  fs.readFile(file, (err, buf) => {
    if (err) {
      log.warn('[http] 파일 읽기 실패', path.basename(file), err.code);
      res.writeHead(err.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8', ...SEC_HEADERS });
      return res.end(err.code === 'ENOENT' ? 'Not found' : '서버 오류: 파일을 읽지 못했어요. 서버를 재시작해 주세요.');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...SEC_HEADERS, ...extraHeaders });
    res.end(buf);
  });
};

const PUBLIC_FILES = new Set(['/login.html', '/login.js', '/theme.js', '/style.css', '/icon.svg', '/manifest.webmanifest']);

const GUEST_WRITES = new Set(['POST /api/watchlist', 'DELETE /api/watchlist', 'POST /api/tags']);

async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    if (locked(ip)) return json(res, 429, { error: '로그인 시도가 너무 많아요. 15분 후 다시 시도하세요.' });
    const body = await readBody(req).catch(() => ({}));
    const role = loginRole(body.password || '');
    if (!role) { recordFail(ip); log.warn('[auth] 로그인 실패', ip); return json(res, 401, { error: '비밀번호가 틀렸어요.' }); }
    fails.delete(ip);
    if (role === 'guest') log.info('[auth] 게스트 로그인', ip);
    res.setHeader('Set-Cookie', `sid=${makeSession(role)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${TLS ? '; Secure' : ''}`);
    return json(res, 200, { ok: true });
  }
  // 로그인된 채로 로그인 화면을 열면 앱으로 보낸다 (뒤로가기로 로그아웃된 것처럼 보이지 않게)
  if (p === '/login.html' && sessionRole(cookies(req).sid)) { res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store', ...SEC_HEADERS }); return res.end(); }
  if (PUBLIC_FILES.has(p)) return serveFile(res, path.join(PUBLIC, p));

  const role = sessionRole(cookies(req).sid);
  if (!role) {
    if (p.startsWith('/api/')) return json(res, 401, { error: 'unauthorized' });
    res.writeHead(302, { Location: '/login.html', ...SEC_HEADERS });
    return res.end();
  }

  if (p === '/api/session') return json(res, 200, { ok: true, role });
  if (p === '/api/logout' && req.method === 'POST') {
    res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
    return json(res, 200, { ok: true });
  }
  const prof = market.profile(role);
  // 게스트가 바꿀 수 있는 것은 여기 적힌 것뿐이다. 새 기능을 만들어도 기본은 막힘
  if (role === 'guest' && req.method !== 'GET' && !GUEST_WRITES.has(`${req.method} ${p}`)) return json(res, 403, { error: '보기 전용이에요.' });
  if (p === '/api/state') return json(res, 200, market.snapshot(role));
  if (p === '/api/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...SEC_HEADERS });
    res.write('retry: 3000\n\n');
    send(res, 'build', BUILD);
    send(res, 'snapshot', market.snapshot(role));
    if (role === 'owner' || GUEST_ASSETS) { send(res, 'trade', trader.state()); send(res, 'assets', assets.view()); }
    sseClients.set(res, role);
    req.on('close', () => sseClients.delete(res));
    return;
  }
  // 시황은 주인만 본다. 게스트 화면에는 꺼진 것으로 알려 버튼이 나오지 않게 한다
  if (role !== 'owner' && p === '/api/news') return json(res, 200, { enabled: false, items: [] });
  if (role !== 'owner' && p.startsWith('/api/news/')) return json(res, 403, { error: '권한이 없어요.' });
  if (p === '/api/news') {
    try { return json(res, 200, { ...news.list(), stars: prof.stars, reads: prof.reads, hidden: market.profile('owner').hidden }); }
    catch (e) { log.warn('[news] 목록 실패', e.code || e.message); return json(res, 500, { error: '요약 폴더를 읽지 못했어요.' }); }
  }
  if (p === '/api/news/read' && req.method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    try { prof.markRead(body.ids); return json(res, 200, { ok: true }); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/news/star' && req.method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    try { prof.setStar(String(body.id || ''), !!body.on); return json(res, 200, { ok: true }); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p.startsWith('/api/assets/')) {
    if (p === '/api/assets/history' && req.method === 'GET' && (role === 'owner' || GUEST_ASSETS)) return json(res, 200, assets.history);
    if (role !== 'owner') return json(res, 403, { error: '권한이 없어요.' });
    if (req.method !== 'POST') return json(res, 405, { error: '잘못된 요청이에요.' });
    try {
      const body = await readBody(req);
      if (p === '/api/assets/save') await assets.save(body);
      else if (p === '/api/assets/delete') assets.remove(String(body.id));
      else if (p === '/api/assets/plan') assets.savePlan(body);
      else if (p === '/api/assets/plan-delete') assets.removePlan(String(body.id));
      else if (p === '/api/assets/reserve') assets.setReserve(body.krw);
      else if (p === '/api/assets/move') assets.move(String(body.id));
      else return json(res, 404, { error: '없는 기능이에요.' });
      return json(res, 200, assets.view());
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p.startsWith('/api/trade/')) {
    if (role !== 'owner') return json(res, 403, { error: '권한이 없어요.' });
    if (req.method !== 'POST') return json(res, 405, { error: '잘못된 요청이에요.' });
    try {
      const body = await readBody(req);
      if (p === '/api/trade/mode') {
        // 로그인된 기기를 누가 만지더라도 실전을 켤 수 없게 비밀번호를 다시 확인 (실패 횟수 제한은 로그인과 공유)
        if (body.mode === 'live') {
          const ip = clientIp(req);
          if (locked(ip)) return json(res, 429, { error: '시도가 너무 많아요. 15분 후 다시 시도하세요.' });
          if (!pwEq(body.password || '', PASSWORD)) { recordFail(ip); return json(res, 403, { error: '비밀번호가 틀렸어요.' }); }
        }
        trader.setMode(body.mode);
      } else if (p === '/api/trade/limits') trader.setLimits(body);
      else if (p === '/api/trade/rule') await trader.saveRule(body);
      else if (p === '/api/trade/toggle') trader.toggleRule(String(body.id), body.on === true);
      else if (p === '/api/trade/delete') trader.removeRule(String(body.id));
      else if (p === '/api/trade/reset-paper') trader.resetPaper();
      else return json(res, 404, { error: '없는 기능이에요.' });
      return json(res, 200, trader.state());
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/cash' && req.method === 'POST') {
    if (role !== 'owner') return json(res, 403, { error: '권한이 없어요.' });
    const body = await readBody(req).catch(() => ({}));
    try { prof.setCash(body.krw); assets.tick(); return json(res, 200, { ok: true }); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/news/hide' && req.method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    try { prof.setHidden(body.ids ?? String(body.id || ''), body.on !== false); return json(res, 200, { ok: true }); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/news/search') {
    try { return json(res, 200, news.search(String(url.searchParams.get('q') || '').slice(0, 100), new Set(market.profile('owner').hidden))); }
    catch (e) { log.warn('[news] 검색 실패', e.code || e.message); return json(res, 500, { error: '검색하지 못했어요.' }); }
  }
  if (p === '/api/news/item') {
    const it = news.get(String(url.searchParams.get('id') || ''));
    return it ? json(res, 200, it) : json(res, 404, { error: '요약을 찾지 못했어요.' });
  }
  if (p === '/api/search') return json(res, 200, market.search(url.searchParams.get('q')));
  if (p === '/api/chart') {
    try { return json(res, 200, await market.chart(url.searchParams.get('symbol'), url.searchParams.get('iv'))); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/watchlist' && req.method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    try {
      if (role === 'guest') {
        if (body.order || body.move) return json(res, 403, { error: '보기 전용이에요.' });
        if (market.guestView().watchlist.includes(String(body.symbol || '').trim().toUpperCase())) return json(res, 400, { error: '이미 목록에 있는 종목이에요.' });
      }
      if (Array.isArray(body.order)) prof.setWatchOrder(body.order.map(String));
      else if (body.move) prof.moveWatch(String(body.symbol), body.move > 0 ? 1 : -1);
      else await prof.addWatch(String(body.symbol || '').trim());
      return json(res, 200, { ok: true });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/divider' && req.method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    try {
      if (body.id) prof.renameDivider(String(body.id), body.name);
      else prof.addDivider(body.name);
      return json(res, 200, { ok: true });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/divider' && req.method === 'DELETE') {
    prof.deleteDivider(String(url.searchParams.get('id')));
    return json(res, 200, { ok: true });
  }
  if (p === '/api/tag-order' && req.method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    try { prof.setTagOrder(body.order); return json(res, 200, { ok: true }); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/tag-rename' && req.method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    try { prof.renameTag(body.from, body.to); return json(res, 200, { ok: true }); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/tag' && req.method === 'DELETE') {
    try { prof.deleteTag(url.searchParams.get('name')); return json(res, 200, { ok: true }); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/tags' && req.method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    if (role === 'guest' && !market.guestView().mine.includes(String(body.symbol))) return json(res, 403, { error: '직접 추가한 종목에만 태그를 붙일 수 있어요.' });
    try { prof.setTags(String(body.symbol || ''), body.tags); return json(res, 200, { ok: true }); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/watchlist' && req.method === 'DELETE') {
    const sym = String(url.searchParams.get('symbol'));
    if (role === 'guest') {
      if (!market.guestView().mine.includes(sym)) return json(res, 403, { error: '직접 추가한 종목만 지울 수 있어요.' });
      if (prof.tags[sym]) prof.setTags(sym, []);
    }
    await prof.removeWatch(sym);
    return json(res, 200, { ok: true });
  }
  if (p === '/' || p === '/index.html') return serveFile(res, path.join(PUBLIC, 'index.html'));
  if (p === '/app.js' || p === '/trade.js' || p === '/assets.js' || p === '/report.js') return serveFile(res, path.join(PUBLIC, p));
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SEC_HEADERS });
  res.end('Not found');
}

const wrapped = (req, res) => handler(req, res).catch((e) => { log.warn('[http]', e); if (!res.headersSent) json(res, 500, { error: 'server error' }); });
const server = TLS
  ? https.createServer({ cert: fs.readFileSync(env.TLS_CERT), key: fs.readFileSync(env.TLS_KEY) }, wrapped)
  : http.createServer(wrapped);
server.requestTimeout = 0; // SSE 장기 연결 허용
server.listen(PORT, HOST, () => {
  log.info(`대시보드 실행: ${TLS ? 'https' : 'http'}://localhost:${PORT}  (${MOCK ? '목업 데이터' : '토스증권 실시간'})`);
  market.start().catch((e) => log.warn('[market] 시작 실패', e));
  trader.start();
  assets.start();
});

const shutdown = () => { log.info('종료'); server.close(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Homebrew 등이 node를 업데이트하면 실행 중인 바이너리가 지워져 파일 읽기가 깨질 수 있어요.
// 그럴 땐 스스로 종료해서 launchd가 새 node로 다시 띄우게 해요.
const NODE_BIN = process.execPath;
setInterval(() => {
  if (!fs.existsSync(NODE_BIN)) { log.warn('[sys] node 바이너리가 바뀌어 재시작해요', NODE_BIN); shutdown(); }
}, 60_000).unref();
