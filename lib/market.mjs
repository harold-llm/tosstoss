// 보유/관심 종목의 시세 상태를 관리하고 실시간으로 갱신한다.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const KR_MARKETS = new Set(['KOSPI', 'KOSDAQ', 'KR_ETC']);
const ALL_MARKETS = ['KOSPI', 'KOSDAQ', 'KR_ETC', 'NYSE', 'NASDAQ', 'AMEX', 'US_ETC'];
const MAX_STREAM = 100; // 웹소켓 연결당 구독 한도
const SYMBOL_RE = /^[A-Za-z0-9.\-]{1,20}$/;

const tzOf = (country) => (country === 'KR' ? 'Asia/Seoul' : 'America/New_York');
const ymdFmt = {};
export const ymd = (date, country) => {
  const tz = tzOf(country);
  ymdFmt[tz] ||= new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  return ymdFmt[tz].format(date);
};
// 뉴욕 시각 기준 날짜와 자정 이후 분(min)
const etFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' });
const etParts = (ts) => {
  const o = Object.fromEntries(etFmt.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  return { date: `${o.year}-${o.month}-${o.day}`, min: Number(o.hour) * 60 + Number(o.minute), weekend: o.weekday === 'Sat' || o.weekday === 'Sun' };
};
// 한국 시각(UTC+9, 서머타임 없음) 기준 날짜와 분
const kstParts = (ts) => {
  const d = new Date(ts + 9 * 3600_000);
  return { date: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes(), weekend: d.getUTCDay() === 0 || d.getUTCDay() === 6 };
};
const kstIso = (ms) => new Date(ms + 9 * 3600_000).toISOString().slice(0, 19) + '+09:00';
const num = (v) => (v == null || v === '' ? null : Number(v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cleanDiv = (t) => String(t ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 30);
const cleanTag = (t) => String(t ?? '').replace(/[\u0000-\u001f,#]/g, '').trim().slice(0, 20);

export class Market extends EventEmitter {
  constructor({ client, dataDir, log = console, defaultWatch = [] }) {
    super();
    this.client = client;
    this.log = log;
    this.dataDir = dataDir;
    this.masterFile = path.join(dataDir, 'master.json');
    this.quotes = new Map();
    this.holdings = { items: [], summary: null, updatedAt: null };
    this.accountSeq = null;
    this.streamStatus = 'connecting';
    this.lastError = null;
    this.master = [];
    this.candleCache = new Map();
    this.sessions = [];
    this.guestAssets = false; // 게스트에게 자산 탭 공개 (server.mjs 에서 설정)
    this.extraSymbols = () => []; // 자동매매 규칙의 종목 (관심·보유에서 빠져도 시세를 계속 받는다)
    this.profiles = new Map([
      ['owner', new Profile(this, 'owner', dataDir, defaultWatch)],
      ['guest', new Profile(this, 'guest', path.join(dataDir, 'guest'), [])],
    ]);
  }

  #loadJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }

  #setError(where, err) {
    const msg = err?.message || String(err);
    if (this.lastError?.message !== msg) this.log.warn?.(`[market] ${where}:`, msg);
    this.lastError = { where, message: msg, code: err?.code, at: Date.now() };
    this.emit('meta');
  }

  #clearError(where) {
    if (this.lastError?.where === where) { this.lastError = null; this.emit('meta'); }
  }

  // ts 가 속한 '토스 영업일'. 미국은 데이마켓(KST 오전)부터 다음날 애프터마켓까지가 하루라
  // 뉴욕 날짜와 다를 수 있음 → 장 운영 캘린더 기준. 캘린더가 없으면 근사값 사용.
  tradeDay(country, ts) {
    let best = null;
    for (const x of this.sessions) if (x.country === country && x.start <= ts && (!best || x.start > best.start)) best = x;
    if (best) return best.day;
    return country === 'US' ? ymd(new Date(ts - 10 * 3600_000), 'KR') : ymd(new Date(ts), 'KR');
  }

  allSymbols() {
    return [...new Set([...this.holdings.items.map((h) => h.symbol), ...this.extraSymbols(), ...[...this.profiles.values()].flatMap((p) => p.watchlist)])];
  }

  #quote(symbol) {
    let q = this.quotes.get(symbol);
    if (!q) {
      q = { symbol, name: symbol, market: null, country: null, currency: null, price: null, regPrice: null, ext: null, prevClose: null, change: null, changePct: null, ts: null, daily: null, dailyAt: 0, spark: [], sparkDate: null };
      this.quotes.set(symbol, q);
    }
    return q;
  }

  // 정규장 기준으로 가격·등락률을 보여주고, 장 밖 체결은 ext 로 따로 둔다.
  // 미국: 데이/프리/애프터마켓. 한국: 넥스트(NXT) 프리·애프터마켓.
  #recalc(q) {
    q.regPrice = q.price;
    q.ext = null;
    if (q.country === 'US' && q.price != null && q.ts && q.daily?.length) this.#usRegular(q);
    if (q.country === 'KR' && q.price != null && q.ts && q.daily?.length) this.#krRegular(q);
    if (q.ext && q.ext.price === q.regPrice) q.ext = null; // 장 밖 체결이 종가와 같으면(시간외 종가매매, 넥스트 미상장 종목 등) 표시 안 함
    if (q.regPrice != null && q.prevClose) {
      q.change = q.regPrice - q.prevClose;
      q.changePct = (q.regPrice / q.prevClose - 1) * 100;
    }
  }

  #usRegular(q) {
    const ts = q.ts, et = etParts(ts);
    const us = this.sessions.filter((x) => x.country === 'US');
    const cur = us.find((x) => x.start <= ts && ts <= x.end);
    const regular = cur ? cur.name === '정규장' : !et.weekend && et.min >= 570 && et.min < 960;
    if (regular) {
      const base = q.daily.find((c) => c.date < et.date);
      if (base) { q.prevClose = base.close; q.prevDate = base.date; }
      return;
    }
    // 장 밖: 가장 최근에 끝난 정규장 종가가 메인 가격
    const i = q.daily.findIndex((c) => c.date < et.date || (c.date === et.date && et.min >= 960));
    const ref = q.daily[i], base = q.daily[i + 1];
    if (!ref || !base) return;
    q.regPrice = ref.close;
    q.prevClose = base.close;
    q.prevDate = base.date;
    q.ext = { price: q.price, change: q.price - ref.close, pct: (q.price / ref.close - 1) * 100, session: cur?.name || (et.min >= 960 && et.min < 1200 ? '애프터마켓' : et.min >= 240 && et.min < 570 ? '프리마켓' : '데이마켓') };
    // 정규장이 끝나기 전에 받은 일봉이면 종가가 아직 확정 전 → 다시 받기
    const reg = us.find((x) => x.name === '정규장' && x.day === ref.date);
    if (reg && q.dailyAt < reg.end + 60_000 && Date.now() > reg.end + 60_000 && Date.now() - (q.dailyRetry || 0) > 60_000) {
      q.dailyRetry = Date.now();
      this.#refreshDaily(q.symbol).catch(() => {});
    }
  }

  // 한국 일봉 종가는 넥스트 마감(20:00) 가격이라, 정규장(KRX) 종가는 분봉에서 따로 구한다.
  #krRegular(q) {
    const ts = q.ts, k = kstParts(ts);
    const regOf = (date) => this.sessions.find((x) => x.country === 'KR' && x.name === '정규장' && x.day === date);
    const today = regOf(k.date);
    const regStart = today?.start ?? Date.parse(`${k.date}T09:00:00+09:00`);
    const regEnd = today?.end ?? Date.parse(`${k.date}T15:30:00+09:00`);
    // 15:30 종가 단일가 체결이 몇 초 늦게 찍힐 수 있어 5분 여유 (넥스트 애프터는 15:40 까지 체결 없음)
    if (!k.weekend && ts >= regStart && ts < regEnd + 5 * 60_000) {
      const base = q.daily.find((c) => c.date < k.date);
      const bc = base && this.#krxClose(q, base.date);
      if (bc != null) { q.prevClose = bc; q.prevDate = base.date; }
      return;
    }
    const i = q.daily.findIndex((c) => c.date < k.date || (c.date === k.date && ts >= regEnd));
    const ref = q.daily[i], base = q.daily[i + 1];
    if (!ref || !base) return;
    const rc = this.#krxClose(q, ref.date), bc = this.#krxClose(q, base.date);
    if (rc == null || bc == null) return; // 받아오는 동안은 기존 방식(일봉 종가)으로 표시
    q.regPrice = rc;
    q.prevClose = bc;
    q.prevDate = base.date;
    q.ext = { price: q.price, change: q.price - rc, pct: (q.price / rc - 1) * 100, session: ts < regStart ? '프리마켓' : '애프터마켓' };
  }

  #krxClose(q, date) {
    q.krx ||= {};
    if (q.krx[date] != null) return q.krx[date];
    q.krxTry ||= {};
    if (Date.now() - (q.krxTry[date] || 0) > 60_000) {
      q.krxTry[date] = Date.now();
      this.#fetchKrxClose(q, date).catch((e) => this.log.warn?.(`[market] 정규장 종가 ${q.symbol} ${date}:`, e.message));
    }
    return null;
  }

  // 정규장 마감 직후 분봉(15:31)에 종가 단일가 체결이 한 번에 찍힌다
  async #fetchKrxClose(q, date) {
    const reg = this.sessions.find((x) => x.country === 'KR' && x.name === '정규장' && x.day === date);
    const end = reg?.end ?? Date.parse(`${date}T15:30:00+09:00`);
    if (Date.now() < end) return;
    const { candles } = await this.client.candles(q.symbol, '1m', 5, kstIso(end + 60_000));
    const list = (candles || []).filter((c) => Date.parse(c.timestamp) <= end + 60_000 && c.timestamp.slice(0, 10) === date);
    const auction = list.find((c) => Date.parse(c.timestamp) === end + 60_000 && num(c.volume) > 0);
    const pick = auction || (Date.now() > end + 15 * 60_000 ? list[0] : null);
    if (!pick) return; // 아직 체결 반영 전 → 다음에 다시
    q.krx[date] = num(pick.closePrice);
    this.#recalc(q);
    this.emit('tick', q);
  }

  async start() {
    this.stream = this.client.openStream({
      onTrade: (symbol, d) => this.#onTrade(symbol, d),
      onStatus: (s) => { this.streamStatus = s; this.emit('meta'); },
    });
    try { await this.#refreshCalendar(); } catch (e) { this.log.warn?.('[market] 장 운영 정보:', e.message); }
    try { await this.#refreshHoldings(); } catch (e) { this.#setError('accounts+holdings', e); }
    try { await this.onSymbolsChanged(); } catch (e) { this.#setError('init', e); }
    this.#loop('accounts+holdings', 15_000, () => this.#refreshHoldings(), null, 15_000);
    this.#loop('prices', 5_000, () => this.#repair().then(() => this.#refreshPrices()), () => (this.streamStatus === 'live' ? 20_000 : 5_000), 5_000);
    this.#loop('daily', 10 * 60_000, () => this.#refreshDailyAll(), null, 10 * 60_000);
    this.#loop('calendar', 10 * 60_000, () => this.#refreshCalendar(), null, 10 * 60_000);
    this.#loadMaster().catch((e) => this.log.warn?.('[market] 종목 마스터 로드 실패:', e.message));
  }

  #loop(name, every, fn, dynamic, delay = 0) {
    const run = async () => {
      try { await fn(); this.#clearError(name); } catch (e) { this.#setError(name, e); }
      setTimeout(run, dynamic ? dynamic() : every);
    };
    setTimeout(run, delay);
  }

  refreshHoldings() { return this.#refreshHoldings(); }

  async #refreshHoldings() {
    if (this.accountSeq == null) {
      const accounts = await this.client.accounts();
      const acc = accounts.find((a) => a.accountType === 'BROKERAGE') || accounts[0];
      if (!acc) throw new Error('조회 가능한 계좌가 없습니다');
      this.accountSeq = acc.accountSeq;
    }
    const h = await this.client.holdings(this.accountSeq);
    const before = this.allSymbols().join(',');
    this.holdings = {
      updatedAt: Date.now(),
      summary: {
        purchase: h.totalPurchaseAmount,
        value: h.marketValue?.amount,
        profit: h.profitLoss?.amount,
        daily: h.dailyProfitLoss?.amount,
      },
      items: h.items.map((i) => ({
        symbol: i.symbol,
        quantity: num(i.quantity),
        avgPrice: num(i.averagePurchasePrice),
        value: num(i.marketValue?.amount),
        profit: num(i.profitLoss?.amount),
        profitRate: num(i.profitLoss?.rate),
        currency: i.currency,
      })),
    };
    for (const i of h.items) {
      const q = this.#quote(i.symbol);
      q.name = i.name || q.name;
      q.country = i.marketCountry || q.country;
      q.currency = i.currency || q.currency;
      if (q.price == null) q.price = num(i.lastPrice);
    }
    this.emit('holdings');
    if (before !== this.allSymbols().join(',')) await this.onSymbolsChanged();
  }

  async onSymbolsChanged() {
    await this.#fillStockInfo();
    this.updateStream();
    this.emit('symbols');
    const fresh = this.allSymbols().filter((s) => !this.quotes.get(s)?.prevClose);
    if (fresh.length) {
      await this.#refreshPrices();
      for (const s of fresh) await this.#refreshDaily(s).catch(() => {});
    }
  }

  // 시작 시 API 오류 등으로 비어 있는 정보를 주기적으로 다시 채운다
  async #repair() {
    const syms = this.allSymbols();
    if (syms.some((s) => !this.quotes.get(s)?.market && !this.quotes.get(s)?.country)) {
      await this.#fillStockInfo();
      this.updateStream();
    }
    for (const s of syms.filter((s) => this.quotes.get(s)?.prevClose == null).slice(0, 5)) await this.#refreshDaily(s);
  }

  async #fillStockInfo() {
    const missing = this.allSymbols().filter((s) => !this.quotes.get(s)?.market);
    for (let i = 0; i < missing.length; i += 200) {
      const info = await this.client.stocks(missing.slice(i, i + 200));
      for (const st of info) {
        const q = this.#quote(st.symbol);
        q.name = st.name || q.name;
        q.englishName = st.englishName;
        q.market = st.market;
        q.country = KR_MARKETS.has(st.market) ? 'KR' : 'US';
        q.currency = st.currency || q.currency;
      }
    }
  }

  updateStream() {
    const syms = this.allSymbols().slice(0, MAX_STREAM);
    const kr = [], us = [];
    for (const s of syms) {
      const c = this.quotes.get(s)?.country;
      if (c === 'KR') kr.push(s); else if (c === 'US') us.push(s);
    }
    this.stream.setCodes({ kr, us });
  }

  async #refreshPrices() {
    const syms = this.allSymbols();
    for (let i = 0; i < syms.length; i += 200) {
      const list = await this.client.prices(syms.slice(i, i + 200));
      for (const p of list) {
        const q = this.#quote(p.symbol);
        const ts = p.timestamp ? Date.parse(p.timestamp) : null;
        if (ts && q.ts && ts < q.ts) continue; // 웹소켓으로 받은 더 최신 값 유지
        q.price = num(p.lastPrice);
        q.currency = p.currency || q.currency;
        if (ts) q.ts = ts;
        this.#recalc(q);
        this.emit('tick', q);
      }
    }
  }

  #onTrade(symbol, d) {
    const q = this.quotes.get(symbol);
    if (!q) return;
    const ts = Date.parse(d.timestamp) || Date.now();
    const vol = num(d.volume) || 0;
    // 순서가 뒤바뀐 과거 체결은 가격엔 반영하지 않되 거래량은 차트 누적용으로 전달
    if (!(q.ts && ts < q.ts)) {
      q.price = num(d.price);
      q.ts = ts;
      this.#recalc(q);
    }
    this.emit('tick', q, vol);
  }

  // 전일 종가: 일봉(최신순)에서 오늘 봉이 있으면 그 이전 봉, 아직 없으면 가장 최근 봉
  async #refreshDaily(symbol) {
    const q = this.#quote(symbol);
    if (!q.country) return;
    const { candles } = await this.client.candles(symbol, '1d', 4);
    if (!candles?.length) return;
    q.daily = candles.map((c) => ({ date: c.timestamp.slice(0, 10), close: num(c.closePrice) }));
    q.dailyAt = Date.now();
    const d0 = candles[0].timestamp.slice(0, 10);
    const lastTradeDay = q.ts ? this.tradeDay(q.country, q.ts) : null;
    const prev = lastTradeDay && lastTradeDay > d0 ? candles[0] : candles[1] || candles[0];
    q.prevClose = num(prev.closePrice);
    q.prevDate = prev.timestamp.slice(0, 10);
    this.#recalc(q);
    this.emit('tick', q);
  }

  async #refreshDailyAll() {
    for (const s of this.allSymbols()) {
      try { await this.#refreshDaily(s); } catch (e) { this.log.warn?.(`[market] 일봉 ${s}:`, e.message); }
    }
  }

  // 국내/미국 장 운영 시간 (휴장일 반영). 전일·당일·익일 영업일의 세션을 평탄화해 보관
  async #refreshCalendar() {
    const NAMES = { dayMarket: '데이마켓', preMarket: '프리마켓', regularMarket: '정규장', afterMarket: '애프터마켓' };
    const out = [];
    for (const country of ['KR', 'US']) {
      const cal = await this.client.marketCalendar(country);
      for (const day of [cal.previousBusinessDay, cal.today, cal.nextBusinessDay]) {
        const src = country === 'KR' ? day?.integrated : day;
        for (const key of Object.keys(NAMES)) {
          const ss = src?.[key];
          if (ss?.startTime && ss?.endTime) out.push({ country, day: day.date, name: NAMES[key], start: Date.parse(ss.startTime), end: Date.parse(ss.endTime) });
        }
      }
    }
    this.sessions = out.sort((a, b) => a.start - b.start);
    this.emit('meta');
  }

  async #loadMaster() {
    try {
      const st = fs.statSync(this.masterFile);
      if (Date.now() - st.mtimeMs < 24 * 3600_000) {
        this.master = JSON.parse(fs.readFileSync(this.masterFile, 'utf8'));
        return;
      }
    } catch {}
    const out = [];
    for (const m of ALL_MARKETS) {
      try {
        const list = await this.client.stocksAll(m);
        for (const s of list) out.push([s.symbol, s.name, s.englishName || '', s.market || m]);
      } catch (e) {
        this.log.warn?.(`[market] 종목 마스터 ${m}:`, e.message);
      }
    }
    if (out.length) {
      this.master = out;
      fs.writeFileSync(this.masterFile, JSON.stringify(out));
    }
  }

  search(qs) {
    const q = String(qs || '').trim().toLowerCase();
    if (!q) return [];
    const scored = [];
    for (const [symbol, name, en, market] of this.master) {
      const s = symbol.toLowerCase(), n = name.toLowerCase(), e = en.toLowerCase();
      let score = 0;
      if (s === q || n === q) score = 100;
      else if (s.startsWith(q)) score = 80;
      else if (n.startsWith(q)) score = 70;
      else if (n.includes(q)) score = 50;
      else if (e.startsWith(q)) score = 40;
      else if (e.includes(q)) score = 20;
      if (score) scored.push({ symbol, name, market, score: score - name.length / 100 });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, 20);
  }

  profile(id) {
    const p = this.profiles.get(id);
    if (!p) throw new Error('unknown profile');
    return p;
  }

  // 게스트 화면: 주인의 관심종목·태그(보기만) + 게스트가 직접 추가한 종목(mine).
  // 자산 공개(guestAssets)가 꺼져 있으면 보유만 하는 종목과 그 태그는 내보내지 않는다
  guestView() {
    const o = this.profile('owner'), g = this.profile('guest'), base = new Set(o.watchlist);
    const mine = g.watchlist.filter((s) => !base.has(s));
    const pick = (p, list) => list.filter((s) => p.tags[s]?.length).map((s) => [s, p.tags[s]]);
    const tags = Object.fromEntries([...pick(o, this.guestAssets ? Object.keys(o.tags).filter((s) => !mine.includes(s)) : o.watchlist), ...pick(g, mine)]);
    const used = new Set(Object.values(tags).flat());
    return {
      mine, tags, watchlist: [...o.watchlist, ...mine], tagOrder: o.tagOrder.filter((t) => used.has(t) || t === 'US'),
      layout: [...o.layout, ...(mine.length ? [{ div: 'mine', name: '직접 추가한 종목' }, ...mine] : [])],
    };
  }

  // 사용자별로 보여줄 종목. 게스트에게 보유 종목은 자산 공개를 켰을 때만 포함
  symbolsFor(id) {
    const p = this.profile(id);
    return id === 'owner' ? [...new Set([...this.holdings.items.map((h) => h.symbol), ...this.extraSymbols(), ...p.watchlist])] : [...new Set([...(this.guestAssets ? this.holdings.items.map((h) => h.symbol) : []), ...this.guestView().watchlist])];
  }


  // 상세 화면 캔들 차트. iv: 1m·3m·15m(1분봉 집계) / 1d / 1w·1M(일봉 집계)
  // points: [{ k, t, d, o, h, l, c, v }]  k = 봉 식별키(실시간 갱신용), d = 토스 영업일
  async chart(symbol, iv) {
    if (!SYMBOL_RE.test(symbol)) throw new Error('잘못된 종목 코드');
    const SPEC = {
      '1m': { src: '1m', mins: 1, need: 150 }, '3m': { src: '1m', mins: 3, need: 450 }, '15m': { src: '1m', mins: 15, need: 1800 },
      '1d': { src: '1d', need: 150 }, '1w': { src: '1d', need: 650 }, '1M': { src: '1d', need: 1300 },
    };
    const spec = SPEC[iv];
    if (!spec) throw new Error('지원하지 않는 봉 단위');
    const key = `${symbol}:${iv}`;
    const hit = this.candleCache.get(key);
    if (hit && Date.now() - hit.at < (spec.src === '1m' ? 5_000 : 60_000)) return hit.data; // 분봉은 재동기화가 최신을 받도록 짧게
    const q = this.quotes.get(symbol);
    const country = q?.country || (/^\d/.test(symbol) ? 'KR' : 'US');

    // 원본 봉을 필요한 만큼 페이지네이션 (최신순으로 옴)
    let raw = [], before;
    while (raw.length < spec.need) {
      const r = await this.client.candles(symbol, spec.src, Math.min(200, spec.need - raw.length), before);
      raw = raw.concat(r?.candles || []);
      if (!r?.nextBefore || !r?.candles?.length) break;
      before = r.nextBefore;
    }
    raw.reverse();

    const points = [];
    const push = (k, t, d, c) => {
      const o = num(c.openPrice), h = num(c.highPrice), l = num(c.lowPrice), cl = num(c.closePrice), v = num(c.volume) || 0;
      const last = points.at(-1);
      if (last && last.k === k) { last.h = Math.max(last.h, h); last.l = Math.min(last.l, l); last.c = cl; last.v += v; last.d = d; }
      else points.push({ k, t, d, o, h, l, c: cl, v });
    };
    if (spec.src === '1m') {
      const ms = spec.mins * 60_000;
      for (const c of raw) {
        const ts = Date.parse(c.timestamp) - 1; // 1분봉 timestamp 는 봉 종료 시각
        const start = Math.floor(ts / ms) * ms;
        push(start, new Date(start).toISOString(), this.tradeDay(country, ts), c);
      }
    } else {
      const monday = (d) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return x.toISOString().slice(0, 10); };
      for (const c of raw) {
        const d = c.timestamp.slice(0, 10);
        const k = iv === '1w' ? monday(d) : iv === '1M' ? d.slice(0, 7) : d;
        push(k, iv === '1M' ? k : d, d, c);
      }
      if (iv === '1w') for (const p of points) p.t = p.k; // 주봉 라벨 = 그 주 월요일
    }
    const data = { iv, country, bucketMs: spec.mins ? spec.mins * 60_000 : null, points: points.slice(-150) };
    this.candleCache.set(key, { at: Date.now(), data });
    if (this.candleCache.size > 200) this.candleCache.delete(this.candleCache.keys().next().value);
    return data;
  }

  publicQuote(q) {
    const { symbol, name, englishName, market, country, currency, price, regPrice, ext, prevClose, prevDate, change, changePct, ts } = q;
    return { symbol, name, englishName, market, country, currency, price, regPrice, ext, prevClose, prevDate, change, changePct, ts };
  }

  snapshot(id = 'owner') {
    const p = this.profile(id), v = id === 'owner' ? p : this.guestView();
    return {
      me: { role: id, mine: v.mine, assets: id === 'owner' || this.guestAssets },
      quotes: this.symbolsFor(id).map((s) => this.publicQuote(this.#quote(s))),
      holdings: id === 'owner' || this.guestAssets ? this.holdings : { items: [], summary: null, updatedAt: null },
      watchlist: v.watchlist,
      layout: v.layout,
      tags: v.tags,
      tagOrder: v.tagOrder,
      cash: id === 'owner' ? p.cash : null,
      meta: this.meta(),
    };
  }

  meta() {
    return { stream: this.streamStatus, error: this.lastError, masterSize: this.master.length, sessions: this.sessions, now: Date.now() };
  }
}

// 사용자별 관심종목·태그 (owner = 기존 data/ 파일, guest = data/guest/)
class Profile {
  constructor(market, id, dir, defaultWatch = []) {
    fs.mkdirSync(dir, { recursive: true });
    this.m = market;
    this.id = id;
    this.watchFile = path.join(dir, 'watchlist.json');
    this.tagsFile = path.join(dir, 'tags.json');
    this.tagOrderFile = path.join(dir, 'tagorder.json');
    this.starsFile = path.join(dir, 'stars.json');
    this.readsFile = path.join(dir, 'reads.json');
    this.hiddenFile = path.join(dir, 'hidden.json');
    this.cashFile = path.join(dir, 'cash.json');
    const load = (f, fb) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fb; } };
    // layout: 종목코드(string)와 구분선({ div, name })이 섞인 표시 순서
    const raw = load(this.watchFile, defaultWatch);
    this.layout = (Array.isArray(raw) ? raw : []).filter((x) => typeof x === 'string' || (x && typeof x.div === 'string'));
    this.tags = load(this.tagsFile, {});
    this.tagOrder = load(this.tagOrderFile, []);
    const st = load(this.starsFile, []);
    this.stars = Array.isArray(st) ? st.filter((x) => typeof x === 'string') : []; // 별표한 시황 요약 id
    const rd = load(this.readsFile, null);
    this.reads = Array.isArray(rd) ? rd.filter((x) => typeof x === 'string') : null; // 읽은 요약 id (null = 아직 기록 시작 전)
    const hd = load(this.hiddenFile, []);
    const cs = load(this.cashFile, null);
    this.cash = cs && Number.isFinite(cs.krw) ? { krw: cs.krw, updatedAt: cs.updatedAt || null } : null; // 직접 입력한 은행 잔액 (원)
    this.hidden = Array.isArray(hd) ? hd.filter((x) => typeof x === 'string') : []; // 시황에서 지운 요약 id (원본 파일은 그대로)
  }

  // 시황 요약 읽음 표시. 최근 3000개만 기억
  markRead(ids) {
    if (!Array.isArray(ids)) throw new Error('잘못된 요약 id');
    ids = ids.map(String).filter((x) => /^[\w-]{8,32}$/.test(x));
    const had = new Set(this.reads || []);
    if (this.reads && ids.every((x) => had.has(x))) return;
    this.reads = [...new Set([...ids, ...(this.reads || [])])].slice(0, 3000);
    fs.writeFileSync(this.readsFile, JSON.stringify(this.reads));
    this.m.emit('reads', this.id);
  }

  // 시황 요약 별표 (다시 볼 글 모아두기)
  setStar(id, on) {
    if (!/^[\w-]{8,32}$/.test(id)) throw new Error('잘못된 요약 id');
    this.stars = this.stars.filter((x) => x !== id);
    if (on) this.stars.unshift(id);
    this.stars = this.stars.slice(0, 1000);
    fs.writeFileSync(this.starsFile, JSON.stringify(this.stars));
    this.m.emit('stars', this.id);
  }

  // 시황에서 요약 지우기: 이 계정의 목록에서만 숨기고 요약 파일은 건드리지 않는다
  setHidden(ids, on) {
    if (!Array.isArray(ids)) ids = [ids];
    ids = ids.map(String);
    if (!ids.length || !ids.every((x) => /^[\w-]{8,32}$/.test(x))) throw new Error('잘못된 요약 id');
    this.hidden = this.hidden.filter((x) => !ids.includes(x));
    if (on) this.hidden.unshift(...ids);
    this.hidden = this.hidden.slice(0, 5000);
    fs.writeFileSync(this.hiddenFile, JSON.stringify(this.hidden));
    this.m.emit('hidden', this.id);
  }

  // 자산 비중용 은행 잔액 (토스뱅크 등은 API가 없어 직접 입력). null 이면 지움
  setCash(krw) {
    if (krw == null || krw === '') this.cash = null;
    else {
      const v = Math.round(Number(krw));
      if (!Number.isFinite(v) || v < 0 || v > 1e13) throw new Error('잔액은 0 이상의 숫자로 입력해 주세요');
      this.cash = { krw: v, updatedAt: Date.now() };
    }
    fs.writeFileSync(this.cashFile, JSON.stringify(this.cash));
    this.m.emit('cash', this.id);
  }

  get watchlist() { return this.layout.filter((x) => typeof x === 'string'); }

  async addWatch(symbol) {
    if (!SYMBOL_RE.test(symbol)) throw new Error('잘못된 종목 코드');
    symbol = /^[a-z.\-]+$/i.test(symbol) && !/\d/.test(symbol) ? symbol.toUpperCase() : symbol;
    if (this.layout.includes(symbol)) return;
    const info = await this.m.client.stocks([symbol]);
    if (!info.length) throw new Error('종목을 찾을 수 없습니다');
    this.layout.push(symbol);
    this.saveWatch();
    await this.m.onSymbolsChanged();
  }

  async removeWatch(symbol) {
    this.layout = this.layout.filter((s) => s !== symbol);
    this.saveWatch();
    this.m.updateStream();
    this.m.emit('symbols', this.id);
  }

  // 드래그로 바꾼 전체 순서 (종목코드 + 'div:<id>'). 현재 구성과 정확히 같을 때만 반영
  setWatchOrder(order) {
    const key = (x) => (typeof x === 'string' ? x : 'div:' + x.div);
    const byKey = new Map(this.layout.map((x) => [key(x), x]));
    if (order.length !== byKey.size || new Set(order).size !== order.length || !order.every((k) => byKey.has(k))) {
      throw new Error('관심종목 목록이 바뀌었어요. 새로고침 후 다시 시도하세요.');
    }
    this.layout = order.map((k) => byKey.get(k));
    this.saveWatch();
    this.m.emit('symbols', this.id);
  }

  moveWatch(symbol, dir) {
    const i = this.layout.indexOf(symbol), j = i + dir;
    if (i < 0 || j < 0 || j >= this.layout.length) return;
    [this.layout[i], this.layout[j]] = [this.layout[j], this.layout[i]];
    this.saveWatch();
    this.m.emit('symbols', this.id);
  }

  // 구분선: 목록 맨 위에 추가 → 드래그로 위치 지정
  addDivider(name) {
    name = cleanDiv(name);
    if (!name) throw new Error('구분선 이름을 입력하세요');
    if (this.layout.filter((x) => typeof x !== 'string').length >= 50) throw new Error('구분선은 50개까지예요');
    this.layout.unshift({ div: crypto.randomBytes(4).toString('hex'), name });
    this.saveWatch();
    this.m.emit('symbols', this.id);
  }

  renameDivider(id, name) {
    name = cleanDiv(name);
    const d = this.layout.find((x) => typeof x !== 'string' && x.div === id);
    if (!d) throw new Error('구분선을 찾을 수 없어요');
    if (!name) throw new Error('구분선 이름을 입력하세요');
    d.name = name;
    this.saveWatch();
    this.m.emit('symbols', this.id);
  }

  deleteDivider(id) {
    this.layout = this.layout.filter((x) => typeof x === 'string' || x.div !== id);
    this.saveWatch();
    this.m.emit('symbols', this.id);
  }

  // 종목별 태그: 1~20자, 종목당 최대 3개
  setTags(symbol, tags) {
    if (!SYMBOL_RE.test(symbol)) throw new Error('잘못된 종목 코드');
    if (!Array.isArray(tags)) throw new Error('잘못된 태그');
    const clean = [];
    for (const t of tags) {
      const v = cleanTag(t);
      if (v && !clean.includes(v)) clean.push(v);
    }
    if (clean.length > this.tagRoom(symbol, clean)) {
      const prev = this.tags[symbol] || [];
      // 이미 초과된 상태에서 줄이는 건 허용, 늘리는 건 거부
      if (clean.length >= prev.length) throw new Error('태그는 종목당 3개까지예요 (미국 종목은 자동 #US 포함)');
    }
    if (clean.length) this.tags[symbol] = clean; else delete this.tags[symbol];
    this.saveTags();
  }

  // 태그 표시 순위 (앞일수록 먼저 표시)
  setTagOrder(order) {
    if (!Array.isArray(order)) throw new Error('잘못된 순서');
    this.tagOrder = [...new Set(order.map(cleanTag).filter(Boolean))].slice(0, 500);
    this.saveTags();
  }

  // 이름 변경. 이미 있는 태그 이름이면 합쳐진다 (종목당 3개 초과분은 버림)
  renameTag(from, to) {
    from = cleanTag(from); to = cleanTag(to);
    if (!from || !to) throw new Error('태그 이름을 확인하세요');
    if (from === to) return;
    for (const [s, list] of Object.entries(this.tags)) {
      if (!list.includes(from)) continue;
      const next = [...new Set(list.map((t) => (t === from ? to : t)))];
      this.tags[s] = next.slice(0, this.tagRoom(s, next));
    }
    this.tagOrder = [...new Set(this.tagOrder.map((t) => (t === from ? to : t)))];
    this.saveTags();
  }

  deleteTag(name) {
    name = cleanTag(name);
    for (const [s, list] of Object.entries(this.tags)) {
      const next = list.filter((t) => t !== name);
      if (next.length) this.tags[s] = next; else delete this.tags[s];
    }
    this.tagOrder = this.tagOrder.filter((t) => t !== name);
    this.saveTags();
  }

  // 직접 붙일 수 있는 태그 수: 미국 종목은 자동 #US가 한 자리를 차지
  tagRoom(symbol, list) {
    const q = this.m.quotes.get(symbol);
    const us = (q?.country === 'US' || q?.currency === 'USD') && !list.some((t) => t.toUpperCase() === 'US');
    return us ? 2 : 3;
  }

  saveTags() {
    fs.writeFileSync(this.tagsFile, JSON.stringify(this.tags));
    fs.writeFileSync(this.tagOrderFile, JSON.stringify(this.tagOrder));
    this.m.emit('tags', this.id);
  }

  saveWatch() { fs.writeFileSync(this.watchFile, JSON.stringify(this.layout)); }
}
