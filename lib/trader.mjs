// 자동매매: 내가 정한 규칙(조건)을 계속 확인하다가, 맞으면 매수·매도한다. 주인(owner) 계정 전용.
//  - off   : 멈춤
//  - paper : 연습. 실제 시세로 판단하지만 주문은 보내지 않고 기록만 남긴다 (기본값)
//  - live  : 실전. 토스증권에 실제 주문을 보낸다. .env 의 TRADE_LIVE=1 이 있어야 켤 수 있다
// 원칙: 확실하지 않으면 주문하지 않는다. 값을 모르는 조건은 '맞지 않음'으로 보고,
//       주문 결과를 알 수 없으면 다시 보내지 않고 전체를 멈춘다.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_LIMITS = { maxOrder: 500_000, maxDaily: 1_000_000, maxCount: 10 };
const STALE_MS = 5 * 60_000;      // 이보다 오래된 시세로는 주문하지 않는다
const LIMIT_TTL = 10 * 60_000;    // 지정가 주문이 이 시간 안에 체결되지 않으면 취소
const RETRY_MS = 60_000;          // 한도·잔고 등으로 막혔을 때 다시 확인하는 간격
const MAX_SLIP = 0.01;            // 주문 직전 다시 확인한 가격이 1% 넘게 다르면 보류
const KR_AUCTION = 10 * 60_000;   // 국내 장 마감 동시호가 (15:20~15:30)
const DONE = new Set(['filled', 'canceled', 'rejected', 'unknown']);
const SYMBOL_RE = /^[A-Za-z0-9.\-]{1,20}$/;

const kst = (ts) => new Date(ts + 9 * 3600_000);
export const kstDay = (ts) => kst(ts).toISOString().slice(0, 10);
const kstMin = (ts) => kst(ts).getUTCHours() * 60 + kst(ts).getUTCMinutes();
const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const pct = (a, b) => (a / b - 1) * 100;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// ---------------- 지표 (closes: 오래된 것부터) ----------------
export function sma(closes, n) { return closes.length >= n ? avg(closes.slice(-n)) : null; }
export function rsi(closes, n) {
  if (closes.length < n + 1) return null;
  let up = 0, dn = 0;
  for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) up += d; else dn -= d; }
  up /= n; dn /= n;
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    up = (up * (n - 1) + Math.max(d, 0)) / n;
    dn = (dn * (n - 1) + Math.max(-d, 0)) / n;
  }
  return dn === 0 ? (up === 0 ? 50 : 100) : 100 - 100 / (1 + up / dn);
}
// 연속 상승(+)·하락(−) 일수
export function streak(closes) {
  let s = 0;
  for (let i = closes.length - 1; i > 0; i--) {
    const d = Math.sign(closes[i] - closes[i - 1]);
    if (!d || (s && Math.sign(s) !== d)) break;
    s += d;
  }
  return s;
}

// ---------------- 조건 ----------------
// 비교 조건은 현재 값을 숫자로 돌려주고(모르면 null), op·value 로 비교한다
export const CONDS = {
  price:   { get: (c) => c.price },
  dayPct:  { get: (c) => c.dayPct },
  maPct:   { n: [2, 120], daily: true, get: (c, x) => { const m = c.closes && sma([...c.closes, c.price], x.n); return m ? pct(c.price, m) : null; } },
  rsi:     { n: [2, 60], daily: true, get: (c, x) => c.closes && rsi([...c.closes, c.price], x.n) },
  streak:  { daily: true, get: (c) => (c.closes?.length > 1 ? streak(c.closes) : null) },
  highPct: { n: [2, 120], daily: true, get: (c, x) => (c.highs?.length >= x.n ? pct(c.price, Math.max(...c.highs.slice(-x.n))) : null) },
  lowPct:  { n: [2, 120], daily: true, get: (c, x) => (c.lows?.length >= x.n ? pct(c.price, Math.min(...c.lows.slice(-x.n))) : null) },
  volX:    { daily: true, get: (c) => (c.vols?.length >= 20 && c.vol != null ? c.vol / avg(c.vols.slice(-20)) : null) },
  profit:  { get: (c) => (c.held > 0 && c.avgPrice ? pct(c.price, c.avgPrice) : null) },
  basePct: { get: (c) => (c.base ? pct(c.price, c.base) : null) },
  peakPct: { get: (c) => (c.peak ? pct(c.price, c.peak) : null) },
  cashPct: { get: (c) => c.cashPct },
  stockPct:{ get: (c) => (c.cashPct == null ? null : 100 - c.cashPct) },
  frgn:    { flow: true, get: (c) => c.flow?.foreigner ?? null },
  inst:    { flow: true, get: (c) => c.flow?.institution ?? null },
  kospi:   { index: 'KOSPI', get: (c) => c.index?.KOSPI ?? null },
  kosdaq:  { index: 'KOSDAQ', get: (c) => c.index?.KOSDAQ ?? null },
  fx:      { get: (c) => c.fx },
  time:    {},
  days:    {},
};
export function evalCond(x, c) {
  if (x.type === 'time') { const m = kstMin(c.now); return { v: m, ok: x.from <= x.to ? m >= x.from && m < x.to : m >= x.from || m < x.to }; }
  if (x.type === 'days') { const d = kst(c.now).getUTCDay(); return { v: d, ok: x.days.includes(d) }; }
  const v = CONDS[x.type].get(c, x);
  if (!isNum(v)) return { v: null, ok: null };
  return { v, ok: x.op === '>=' ? v >= x.value : v <= x.value };
}
export function evalRule(rule, c) {
  const conds = rule.conds.map((x) => evalCond(x, c));
  const ok = rule.match === 'any' ? conds.some((r) => r.ok === true) : conds.every((r) => r.ok === true);
  return { ok, conds };
}

// ---------------- 입력 검사 ----------------
const reqNum = (v, lo, hi, what) => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (!isNum(n) || n < lo || n > hi) throw new Error(`${what} 값을 확인해 주세요 (${lo.toLocaleString('ko-KR')}~${hi.toLocaleString('ko-KR')})`);
  return n;
};
const reqInt = (v, lo, hi, what) => { const n = reqNum(v, lo, hi, what); if (!Number.isInteger(n)) throw new Error(`${what}은(는) 정수로 입력해 주세요`); return n; };
export function cleanRule(b) {
  if (!b || typeof b !== 'object') throw new Error('잘못된 규칙이에요');
  const symbol = String(b.symbol || '');
  if (!SYMBOL_RE.test(symbol)) throw new Error('종목을 골라 주세요');
  if (!['buy', 'sell'].includes(b.side)) throw new Error('매수·매도를 골라 주세요');
  if (!Array.isArray(b.conds) || !b.conds.length) throw new Error('조건을 하나 이상 넣어 주세요');
  if (b.conds.length > 8) throw new Error('조건은 8개까지 넣을 수 있어요');
  const conds = b.conds.map((x) => {
    const spec = Object.hasOwn(CONDS, x?.type) && CONDS[x.type];
    if (!spec) throw new Error('모르는 조건이에요');
    if (x.type === 'time') {
      const from = reqInt(x.from, 0, 1439, '시작 시각'), to = reqInt(x.to, 0, 1439, '끝 시각');
      if (from === to) throw new Error('시작 시각과 끝 시각이 같아요');
      return { type: 'time', from, to };
    }
    if (x.type === 'days') {
      const days = [...new Set((Array.isArray(x.days) ? x.days : []).map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
      if (!days.length) throw new Error('요일을 하나 이상 골라 주세요');
      return { type: 'days', days };
    }
    if (!['>=', '<='].includes(x.op)) throw new Error('이상·이하를 골라 주세요');
    const o = { type: x.type, op: x.op, value: reqNum(x.value, -1e12, 1e12, '조건') };
    if (spec.n) o.n = reqInt(x.n, spec.n[0], spec.n[1], '기간(일)');
    if (spec.flow && !/^\d/.test(symbol)) throw new Error('외국인·기관 조건은 국내 종목에만 쓸 수 있어요');
    return o;
  });
  // 시간·요일만으로는 시세와 상관없이 주문이 나가므로 막는다
  if (!conds.some((x) => x.type !== 'time' && x.type !== 'days')) throw new Error('시간·요일 말고 시세나 계좌 조건을 하나 이상 넣어 주세요');
  if (b.match === 'any' && conds.some((x) => x.type === 'time' || x.type === 'days')) throw new Error('"하나라도 맞으면"에는 시간·요일 조건을 넣을 수 없어요. 그 시간이 되면 바로 주문되기 때문이에요');
  const kind = b.size?.kind;
  if (!(b.side === 'buy' ? ['amount', 'qty'] : ['pct', 'qty']).includes(kind)) throw new Error('주문 수량을 정해 주세요');
  const value = kind === 'qty' ? reqInt(b.size.value, 1, 1e6, '수량') : kind === 'pct' ? reqNum(b.size.value, 1, 100, '비율(%)') : reqNum(b.size.value, 1, 1e9, '금액');
  return {
    name: String(b.name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40),
    symbol, side: b.side, match: b.match === 'any' ? 'any' : 'all', conds,
    size: { kind, value }, type: b.type === 'limit' ? 'limit' : 'market',
    maxRuns: reqInt(b.maxRuns ?? 1, 1, 100, '최대 실행 횟수'), coolMin: reqInt(b.coolMin ?? 60, 1, 43200, '다시 실행 간격(분)'),
  };
}

export class Trader extends EventEmitter {
  constructor({ market, client, dataDir, log = console, liveAllowed = false, now = Date.now }) {
    super();
    Object.assign(this, { market, client, log, liveAllowed, now });
    this.file = path.join(dataDir, 'trader.json');
    this.status = new Map(); // 규칙 id -> 최근 판단 결과 (저장하지 않음)
    this.cache = new Map();
    this.fx = null;
    this.busy = false;
    let d = null;
    if (fs.existsSync(this.file)) {
      // 기록이 깨졌는데 새로 시작하면 오늘 주문 한도가 초기화되므로 멈춘 채로 시작한다
      try { d = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
      catch { fs.copyFileSync(this.file, this.file + '.broken'); d = { mode: 'off', halt: '자동매매 기록 파일을 읽지 못해 멈췄어요. 규칙을 다시 확인해 주세요.' }; }
    }
    this.mode = ['off', 'paper', 'live'].includes(d?.mode) ? d.mode : 'paper';
    this.halt = d?.halt || null;
    this.limits = { ...DEFAULT_LIMITS, ...d?.limits };
    this.rules = d?.rules || [];
    this.orders = d?.orders || []; // 최신순
    this.paper = d?.paper || { book: {}, cash: 0 };
    // 주문을 보내는 도중에 꺼졌다면 접수됐는지 알 수 없다
    const lost = this.orders.filter((o) => o.status === 'sending');
    for (const o of lost) { o.status = 'unknown'; o.note = '주문을 보내는 중에 서버가 꺼졌어요'; o.doneAt = this.now(); }
    if (lost.length) this.#stop('주문을 보내는 중에 서버가 꺼져 결과를 알 수 없어요. 토스증권 앱에서 주문 내역을 확인해 주세요.');
    if (this.mode === 'live' && !liveAllowed) this.#stop('.env 의 TRADE_LIVE=1 이 없어 실전 매매를 멈췄어요.');
  }

  start(every = 2000) {
    const run = async () => {
      try { await this.tick(); } catch (e) { this.log.warn?.('[trade]', e.message); }
      setTimeout(run, every).unref?.();
    };
    setTimeout(run, every).unref?.();
  }

  #save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ mode: this.mode, halt: this.halt, limits: this.limits, rules: this.rules, orders: this.orders, paper: this.paper }), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  #changed() { this.#save(); this.emit('change'); }
  #notify(msg, important) { this.log.info?.('[trade]', msg); this.emit('notify', { msg, important: !!important }); }
  #stop(reason) { this.mode = 'off'; this.halt = reason; this.#save(); this.#notify('자동매매를 멈췄어요. ' + reason, true); }

  symbols() { return this.rules.map((r) => r.symbol); }

  state() {
    return {
      mode: this.mode, halt: this.halt, liveAllowed: this.liveAllowed, limits: this.limits, fx: this.fx,
      today: this.today(), orders: this.orders.slice(0, 50),
      rules: this.rules.map((r) => ({ ...r, st: this.status.get(r.id) || null })),
    };
  }
  // 오늘(한국 날짜) 쓴 한도. 연습과 실전은 따로 센다
  today(mode = this.mode) {
    const day = kstDay(this.now());
    const list = this.orders.filter((o) => o.mode === mode && kstDay(o.at) === day && o.status !== 'rejected');
    return { count: list.length, buy: list.filter((o) => o.side === 'buy').reduce((a, o) => a + o.krw, 0) };
  }

  // ---------------- 설정·규칙 ----------------
  setMode(mode) {
    if (!['off', 'paper', 'live'].includes(mode)) throw new Error('잘못된 모드예요');
    if (mode === 'live' && !this.liveAllowed) throw new Error('실전 매매는 서버의 .env 에 TRADE_LIVE=1 을 넣고 재시작해야 켤 수 있어요');
    if (mode === this.mode) return;
    const was = this.mode;
    // 연습하던 규칙이 그대로 실제 주문을 내지 않도록, 실전으로 바꾸거나 빠져나올 때는 모두 끈다
    if (mode === 'live' || (was === 'live' && mode === 'paper')) for (const r of this.rules) r.on = false;
    this.mode = mode;
    this.halt = null;
    this.#changed();
    this.#notify({ off: '자동매매를 멈췄어요', paper: '연습 모드로 바꿨어요', live: '실전 모드를 켰어요. 규칙을 하나씩 켜 주세요' }[mode], mode === 'live' || was === 'live');
    if (was === 'live') this.cancelOpen().catch((e) => this.log.warn?.('[trade] 주문 취소', e.message));
  }
  setLimits(b) {
    this.limits = {
      maxOrder: reqInt(b.maxOrder, 1000, 99_000_000, '한 번 최대 매수 금액'), // 1억 원 이상은 토스가 별도 확인을 요구한다
      maxDaily: reqInt(b.maxDaily, 1000, 1_000_000_000, '하루 최대 매수 금액'),
      maxCount: reqInt(b.maxCount, 1, 50, '하루 최대 주문 횟수'),
    };
    this.#changed();
  }
  #rule(id) { const r = this.rules.find((x) => x.id === id); if (!r) throw new Error('규칙을 찾지 못했어요'); return r; }
  async saveRule(b) {
    const clean = cleanRule(b);
    const fresh = { runs: 0, lastRunAt: null, base: null, peak: null, on: false, note: null, retryAt: 0 };
    let r;
    if (b.id) { r = this.#rule(b.id); Object.assign(r, clean, fresh); this.status.delete(r.id); } // 고친 규칙은 다시 켜야 작동
    else {
      if (this.rules.length >= 50) throw new Error('규칙은 50개까지 만들 수 있어요');
      r = { id: crypto.randomUUID().slice(0, 8), ...clean, ...fresh, createdAt: this.now() };
      this.rules.push(r);
    }
    this.#changed();
    await this.market.onSymbolsChanged?.();
    return r.id;
  }
  removeRule(id) { this.#rule(id); this.rules = this.rules.filter((x) => x.id !== id); this.status.delete(id); this.#changed(); }
  toggleRule(id, on) {
    const r = this.#rule(id);
    if (on) {
      const price = this.market.quotes.get(r.symbol)?.price;
      if (!price) throw new Error('아직 이 종목의 시세를 받지 못했어요. 잠시 후 다시 켜 주세요');
      Object.assign(r, { runs: 0, lastRunAt: null, base: price, peak: price, note: null, retryAt: 0 });
    }
    r.on = !!on;
    this.#changed();
  }
  resetPaper() { this.paper = { book: {}, cash: 0 }; this.orders = this.orders.filter((o) => o.mode !== 'paper'); this.#changed(); }

  // ---------------- 판단에 쓰는 값 ----------------
  // 자주 바뀌지 않는 값은 1분간 재사용. 실패하면 null (= 조건이 맞지 않은 것으로 처리)
  async #cached(key, fn, ttl = 60_000) {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < ttl) return hit.v;
    let v = null;
    try { v = await fn(); } catch (e) { this.log.warn?.(`[trade] ${key}:`, e.message); }
    this.cache.set(key, { at: this.now(), v });
    return v;
  }
  holding(symbol) {
    if (this.mode === 'paper' && this.paper.book[symbol]) return this.paper.book[symbol];
    const h = this.market.holdings.items.find((x) => x.symbol === symbol);
    return h ? { qty: h.quantity, avg: h.avgPrice } : { qty: 0, avg: 0 };
  }
  #cashPct() {
    const cash = this.market.profile('owner').cash?.krw;
    if (cash == null || !this.market.holdings.updatedAt) return null;
    const syms = new Set(this.market.holdings.items.map((h) => h.symbol));
    if (this.mode === 'paper') for (const s of Object.keys(this.paper.book)) syms.add(s);
    let stock = 0;
    for (const s of syms) {
      const q = this.market.quotes.get(s), { qty } = this.holding(s);
      if (!qty) continue;
      if (!q?.price || (q.currency === 'USD' && !this.fx)) return null;
      stock += q.price * qty * (q.currency === 'USD' ? this.fx : 1);
    }
    const c = Math.max(0, cash + (this.mode === 'paper' ? this.paper.cash : 0));
    return stock + c > 0 ? (c / (stock + c)) * 100 : null;
  }
  async #context(rule) {
    const q = this.market.quotes.get(rule.symbol);
    if (!q?.price || !q.country) return null;
    const now = this.now(), h = this.holding(rule.symbol);
    const c = { now, q, price: q.price, dayPct: q.changePct ?? null, held: h.qty, avgPrice: h.avg, base: rule.base, peak: rule.peak, fx: this.fx, cashPct: this.#cashPct() };
    const specs = rule.conds.map((x) => CONDS[x.type]);
    if (specs.some((s) => s.daily)) {
      const pts = (await this.#cached('daily:' + rule.symbol, () => this.market.chart(rule.symbol, '1d')))?.points;
      if (pts) {
        const today = this.market.tradeDay(q.country, now), past = pts.filter((p) => p.d < today);
        Object.assign(c, { closes: past.map((p) => p.c), highs: past.map((p) => p.h), lows: past.map((p) => p.l), vols: past.map((p) => p.v), vol: pts.find((p) => p.d === today)?.v });
      }
    }
    if (specs.some((s) => s.flow)) c.flow = await this.#cached('flow:' + rule.symbol, async () => {
      const rec = (await this.client.investorTrading(rule.symbol))?.records?.[0];
      if (!rec || rec.date !== kstDay(now)) return null; // 오늘 잠정치가 아직 없음
      const n = (o) => (o?.netBuyVolume == null ? null : Number(o.netBuyVolume));
      return { foreigner: n(rec.foreigner), institution: n(rec.institution) };
    });
    for (const s of specs) if (s.index) (c.index ||= {})[s.index] = await this.#cached('index:' + s.index, async () => {
      const [px, cd] = await Promise.all([this.client.indicatorPrice(s.index), this.client.indicatorCandles(s.index)]);
      const prev = (cd?.candles || []).find((k) => k.timestamp.slice(0, 10) < kstDay(now));
      return px?.[0]?.lastPrice && prev ? pct(Number(px[0].lastPrice), Number(prev.closePrice)) : null;
    }, 20_000);
    return c;
  }
  // 정규장에만 주문한다. 국내 마감 동시호가는 체결가를 알 수 없어 뺀다
  inSession(country) {
    const now = this.now();
    return this.market.sessions.some((s) => s.country === country && s.name === '정규장' && now >= s.start && now < s.end - (country === 'KR' ? KR_AUCTION : 0));
  }

  // ---------------- 한 바퀴 ----------------
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const needFx = [...this.symbols(), ...this.market.holdings.items.map((h) => h.symbol)].some((s) => this.market.quotes.get(s)?.currency === 'USD') || this.rules.some((r) => r.conds.some((x) => x.type === 'fx'));
      if (needFx) this.fx = await this.#cached('fx', async () => { const v = Number((await this.client.exchangeRate())?.midRate); return v > 0 ? v : null; });
      await this.#pollOrders();
      const before = JSON.stringify([...this.status]);
      let peakMoved = false;
      for (const r of [...this.rules]) try {
        const c = await this.#context(r);
        if (!this.rules.includes(r)) continue; // 확인하는 사이에 지워짐
        if (!c) { this.status.set(r.id, { wait: '시세를 기다리는 중' }); continue; }
        const open = this.inSession(c.q.country), stale = !c.q.ts || this.now() - c.q.ts > STALE_MS;
        if (r.on && this.mode !== 'off' && open && !stale && c.price > (r.peak || 0)) { r.peak = c.peak = c.price; peakMoved = true; }
        const res = evalRule(r, c);
        const wait = !open ? '정규장이 아니에요' : stale ? '시세가 오래됐어요' : null;
        this.status.set(r.id, { ok: res.ok, conds: res.conds.map((x) => ({ ok: x.ok, v: x.v == null ? null : Math.round(x.v * 100) / 100 })), wait });
        if (r.on && this.mode !== 'off' && res.ok && !wait) await this.#fire(r, c);
      } catch (e) { this.#block(r, '확인 중 오류가 났어요: ' + e.message); } // 한 규칙의 오류가 다른 규칙(손절 등)을 막지 않게
      if (peakMoved) this.#save();
      if (before !== JSON.stringify([...this.status])) this.emit('change');
    } finally { this.busy = false; }
  }

  #block(r, why) {
    r.retryAt = this.now() + RETRY_MS;
    if (r.note !== why) { r.note = why; this.#notify(`${this.#label(r)}: 조건은 맞지만 주문하지 않았어요. ${why}`); }
    this.#changed();
  }
  #label(r) { return r.name || `${this.market.quotes.get(r.symbol)?.name || r.symbol} ${r.side === 'buy' ? '매수' : '매도'}`; }

  async #fire(r, c) {
    const now = this.now(), mode = this.mode;
    if (r.runs >= r.maxRuns || now < (r.retryAt || 0) || (r.lastRunAt && now - r.lastRunAt < r.coolMin * 60_000)) return;
    // 같은 종목 주문이 끝나고 잔고까지 새로 읽은 뒤에만 다음 주문 (겹쳐서 사고팔지 않게)
    if (this.orders.some((o) => o.symbol === r.symbol && o.mode === mode && (!DONE.has(o.status) || (mode === 'live' && o.doneAt > (this.market.holdings.updatedAt || 0))))) return;
    const { q } = c, us = q.currency === 'USD', rate = us ? this.fx : 1;
    if (!rate) return this.#block(r, '환율을 아직 받지 못했어요');

    let price = c.price;
    if (mode === 'live') {
      const p = Number((await this.client.prices([r.symbol]))?.[0]?.lastPrice);
      if (!(p > 0) || Math.abs(p / price - 1) > MAX_SLIP) return this.#block(r, '주문 직전에 가격이 크게 달라져 보류했어요');
      price = p;
    }
    let qty = r.size.kind === 'qty' ? r.size.value : r.size.kind === 'pct' ? Math.floor(c.held * r.size.value / 100) : Math.floor(r.size.value / price);
    if (r.side === 'sell') {
      if (!(c.held > 0)) return this.#block(r, '보유 수량이 없어요');
      const can = mode === 'live' ? Number((await this.client.sellableQuantity(this.market.accountSeq, r.symbol))?.sellableQuantity) : c.held;
      qty = Math.min(qty, Math.floor(can));
    }
    if (!(qty >= 1)) return this.#block(r, r.side === 'buy' ? '정한 금액으로 1주를 살 수 없어요' : '팔 수 있는 수량이 1주보다 적어요');
    const krw = Math.round(price * qty * rate), t = this.today(mode), L = this.limits;
    if (t.count >= L.maxCount) return this.#block(r, `하루 최대 주문 횟수(${L.maxCount}번)를 넘어요`);
    if (r.side === 'buy') { // 금액 한도는 매수에만. 손절 매도가 한도 때문에 막히면 더 위험하다
      if (krw > L.maxOrder) return this.#block(r, `한 번 최대 매수 금액을 넘어요 (${krw.toLocaleString('ko-KR')}원)`);
      if (t.buy + krw > L.maxDaily) return this.#block(r, '하루 최대 매수 금액을 넘어요');
      if (mode === 'live') {
        const cash = Number((await this.client.buyingPower(this.market.accountSeq, q.currency))?.cashBuyingPower);
        if (!(cash >= price * qty)) return this.#block(r, us ? '증권 계좌에 달러가 부족해요' : '증권 계좌에 현금이 부족해요');
      }
    }
    // 확인하는 사이에 멈춤·끄기·수정·장 마감이 됐으면 보내지 않는다
    if (this.mode !== mode || !r.on || !this.rules.includes(r) || !this.inSession(q.country)) return;

    const o = {
      id: 'cfm-' + crypto.randomUUID().replaceAll('-', '').slice(0, 24), mode, ruleId: r.id, rule: this.#label(r), symbol: r.symbol, name: q.name || r.symbol,
      side: r.side, type: r.type, qty, price, currency: q.currency, krw, at: this.now(), status: 'sending', filled: 0, avg: null,
    };
    const prev = { runs: r.runs, lastRunAt: r.lastRunAt, base: r.base };
    Object.assign(r, { runs: r.runs + 1, lastRunAt: o.at, base: price, note: null });
    if (r.runs >= r.maxRuns) r.on = false;
    this.orders = [o, ...this.orders].slice(0, 500);
    this.#save(); // 보내기 전에 먼저 기록한다. 저장에 실패하면 여기서 멈추고 주문하지 않는다

    if (mode === 'paper') {
      Object.assign(o, { status: 'filled', filled: qty, avg: price, doneAt: o.at });
      const h = this.holding(r.symbol);
      this.paper.book[r.symbol] = r.side === 'buy' ? { qty: h.qty + qty, avg: (h.qty * h.avg + qty * price) / (h.qty + qty) } : { qty: h.qty - qty, avg: h.avg };
      this.paper.cash += r.side === 'buy' ? -krw : krw;
      this.#changed();
      return this.#notify(`[연습] ${this.#orderText(o)}`);
    }
    await this.#send(o, r, prev);
  }

  #orderText(o) {
    const px = o.currency === 'USD' ? '$' + o.price.toFixed(2) : Math.round(o.price).toLocaleString('ko-KR') + '원';
    return `${o.name} ${o.qty.toLocaleString('ko-KR')}주 ${o.side === 'buy' ? '매수' : '매도'} (${px})`;
  }

  async #send(o, r, prev) {
    const body = { clientOrderId: o.id, symbol: o.symbol, side: o.side.toUpperCase(), orderType: o.type === 'limit' ? 'LIMIT' : 'MARKET', timeInForce: 'DAY', quantity: String(o.qty) };
    if (o.type === 'limit') body.price = o.currency === 'KRW' ? String(Math.round(o.price)) : o.price.toFixed(o.price < 1 ? 4 : 2);
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.client.createOrder(this.market.accountSeq, body);
        if (!res?.orderId) throw new Error('주문 번호가 없는 응답');
        o.orderId = res.orderId; o.status = 'open';
        this.#changed();
        this.#notify(`[실전] 주문 접수: ${this.#orderText(o)}`, true);
        // 보내는 동안 멈춤을 눌렀다면 바로 취소
        if (this.mode !== 'live') await this.cancelOpen();
        return;
      } catch (e) {
        if (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 409) { // 토스가 확실히 거절함 → 규칙을 끄고 알린다
          Object.assign(o, { status: 'rejected', note: e.message, doneAt: this.now() });
          Object.assign(r, prev, { on: false, note: '주문이 거절돼 규칙을 껐어요: ' + e.message });
          this.#changed();
          return this.#notify(`[실전] 주문 거절: ${this.#orderText(o)} — ${e.message}`, true);
        }
        // 접수됐는지 알 수 없음. 같은 주문번호로 다시 보내면 토스가 중복 없이 처리해 준다 (10분간). 한 번만 시도
        if (attempt === 0 && this.mode === 'live') { await new Promise((ok) => setTimeout(ok, this.retryWait ?? 2000)); continue; }
        Object.assign(o, { status: 'unknown', note: e.message, doneAt: this.now() });
        this.#stop(`${this.#orderText(o)} 주문의 결과를 알 수 없어요. 토스증권 앱에서 주문 내역을 확인해 주세요.`);
        return this.emit('change');
      }
    }
  }

  async #pollOrders() {
    for (const o of this.orders.filter((x) => x.status === 'open')) {
      if (this.now() - (o.polledAt || 0) < 3000) continue;
      o.polledAt = this.now();
      let d;
      try { d = await this.client.order(this.market.accountSeq, o.orderId); } catch (e) { this.log.warn?.('[trade] 주문 조회:', e.message); continue; }
      const was = o.filled;
      o.filled = Number(d.execution?.filledQuantity) || 0;
      o.avg = d.execution?.averageFilledPrice == null ? null : Number(d.execution.averageFilledPrice);
      const end = { FILLED: 'filled', CANCELED: 'canceled', REJECTED: 'rejected', REPLACED: 'canceled' }[d.status];
      if (end) {
        o.status = end; o.doneAt = this.now();
        if (end !== 'rejected' || o.filled) o.krw = Math.round((end === 'filled' ? o.qty : o.filled) * (o.avg || o.price) * (o.currency === 'USD' ? this.fx || 1 : 1)) || 0;
        this.#changed();
        const txt = this.#orderText({ ...o, price: o.avg || o.price, qty: o.filled || o.qty });
        this.#notify(end === 'filled' ? `[실전] 체결: ${txt}` : `[실전] ${end === 'canceled' ? '취소' : '거절'}: ${this.#orderText(o)}${o.filled ? ` (${o.filled}주는 체결)` : ''}`, true);
        this.market.refreshHoldings?.().catch((e) => this.log.warn?.('[trade] 잔고 갱신:', e.message));
      } else {
        if (was !== o.filled) this.#changed();
        if (o.type === 'limit' && !o.cancelAt && this.now() > (o.cancelRetry || o.at + LIMIT_TTL)) await this.#cancel(o);
      }
    }
  }
  async #cancel(o) {
    o.cancelAt = this.now();
    try { await this.client.cancelOrder(this.market.accountSeq, o.orderId); }
    catch (e) { o.cancelAt = null; o.cancelRetry = this.now() + RETRY_MS; this.log.warn?.('[trade] 취소 실패:', e.message); this.#notify(`주문을 취소하지 못했어요. 토스증권 앱에서 확인해 주세요: ${this.#orderText(o)}`, true); }
    this.#changed();
  }
  // 자동매매가 낸 미체결 주문만 취소한다 (직접 낸 주문은 건드리지 않음)
  async cancelOpen() { for (const o of this.orders.filter((x) => x.status === 'open' && !x.cancelAt)) await this.#cancel(o); }
}
