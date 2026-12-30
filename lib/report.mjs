// 자산 탭 맨 위 리포트: 지금 어떻게 투자하고 있는지, 시장은 어떤지, 적어 둔 계획의 지표가 예상 범위 안인지.
// 정해진 기준으로 상태를 설명할 뿐, 무엇을 사거나 팔라고 하지 않는다.
import crypto from 'node:crypto';

// tol: 예상 범위를 이만큼(%)까지 넘으면 '조금', 더 넘으면 '크게' 벗어난 것으로 본다
export const INDICATORS = {
  sp500: { name: 'S&P 500', y: '^GSPC', tol: 5 }, nasdaq: { name: '나스닥', y: '^IXIC', tol: 5 },
  kospi: { name: '코스피', y: '^KS11', tol: 5 }, kosdaq: { name: '코스닥', y: '^KQ11', tol: 5 },
  vix: { name: '변동성 지수(VIX)', y: '^VIX', tol: 15 }, us10y: { name: '미국 10년 금리', y: '^TNX', unit: '%', tol: 5 },
  usdkrw: { name: '원/달러 환율', y: 'KRW=X', unit: '원', tol: 2 }, wti: { name: '국제 유가(WTI)', y: 'CL=F', unit: '달러', tol: 8 },
};

// ---- 시장 지표: 30분마다. 지수 이름만 보내고 내 자산 정보는 보내지 않는다 ----
export async function yahooDaily(sym) {
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1y&interval=1d`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const x = (await r.json()).chart.result[0];
  return { price: x.meta.regularMarketPrice, at: x.meta.regularMarketTime * 1000, closes: x.indicators.quote[0].close.filter((v) => v > 0) };
}
export class Macro {
  constructor({ load = yahooDaily, log = console } = {}) { Object.assign(this, { load, log, data: {} }); }
  async refresh() {
    await Promise.all(Object.entries(INDICATORS).map(async ([k, d]) => {
      try {
        const { price, at, closes } = await this.load(d.y), last = closes.slice(-200);
        if (!(price > 0) || last.length < 100) throw new Error('값이 부족해요');
        this.data[k] = { v: price, at, dd: (price / Math.max(price, ...closes) - 1) * 100, ma: (price / (last.reduce((a, b) => a + b, 0) / last.length) - 1) * 100 };
      } catch (e) { this.log.warn?.('[report] 지표를 받지 못했어요', d.name, e.message); } // 이전 값은 시각과 함께 남겨 둔다
    }));
  }
}

// ---- 업종: 종목에 붙인 태그가 아래 말과 맞으면 그걸 먼저 쓰고, 없으면 이 표를 쓴다 ----
export const SECTORS = ['반도체', '화장품', '바이오·제약', 'IT·소프트웨어', '로봇', '2차전지', '자동차', '조선·방산', '금융', '에너지', '소비재', '통신·미디어', '지수 ETF'];
const ALIAS = { 바이오: '바이오·제약', 제약: '바이오·제약', 피지컬: '로봇', 정유: '에너지', 태양광: '에너지', 친환경: '에너지', 배터리: '2차전지', 조선: '조선·방산', 방산: '조선·방산', 은행: '금융', 보안: 'IT·소프트웨어', 소프트웨어: 'IT·소프트웨어', 통신: '통신·미디어' };
const BY_SYMBOL = {};
for (const [s, list] of Object.entries({
  반도체: '000660 005930 122640 NVDA TSM SKHY MU AVGO AMD INTC ASML SOXL SMH SOXX 042700', 화장품: '278470 257720 192820 161890 090430',
  '바이오·제약': '196170 397030 298380 128940 207940 068270 LLY', 'IT·소프트웨어': 'IBM MSFT GOOGL GOOG AMZN META ORCL CRWV AAPL ANT IONQ PLTR 053800 035420 035720',
  로봇: '277810 108490', '2차전지': '373220 006400 247540 086520', 자동차: '005380 000270 TSLA', '조선·방산': '494670 012450 329180 042660', 금융: '105560 055550 JPM BRK.B', 에너지: '010950 010060 XOM', 소비재: 'KO COST WMT', '지수 ETF': '229200 069500 277630 0204S0 SPY QQQ VOO',
})) for (const x of list.split(' ')) BY_SYMBOL[x] = s;
export function sectorOf(symbol, name = '', tags = []) {
  for (const t of tags) { const s = SECTORS.includes(t) ? t : ALIAS[t]; if (s) return s; }
  return BY_SYMBOL[symbol] || (/반도체/.test(name) ? '반도체' : /(KODEX|TIGER|ACE|SOL|RISE|PLUS).*(200|코스피|코스닥|S&P|나스닥)/.test(name) ? '지수 ETF' : '미분류');
}

// ---- 계획 ----
export const TARGETS = ['주식 전체', '국내 주식', '해외 주식', '현금', '금', ...SECTORS];
const txt = (v, n) => String(v ?? '').replace(/[\u0000-\u0009\u000b-\u001f]/g, '').trim().slice(0, n);
const num = (v, what) => { if (v == null || v === '') return null; const n = Number(v); if (!Number.isFinite(n) || Math.abs(n) > 1e9) throw new Error(`${what}을(를) 확인해 주세요`); return n; };
export function cleanPlan(b) {
  if (!TARGETS.includes(b?.what)) throw new Error('무엇을 바꿀지 골라 주세요');
  if (b.when && !/^20\d\d-(0[1-9]|1[0-2])$/.test(b.when)) throw new Error('시점을 골라 주세요');
  const pct = num(b.pct, '목표 비중');
  if (pct != null && (pct < 0 || pct > 100)) throw new Error('목표 비중은 0~100% 사이로 넣어 주세요');
  const checks = (Array.isArray(b.checks) ? b.checks : []).slice(0, 8).map((c) => {
    if (!Object.hasOwn(INDICATORS, c?.k)) throw new Error('지표를 골라 주세요');
    const lo = num(c.lo, '예상 범위'), hi = num(c.hi, '예상 범위');
    if (lo == null && hi == null) throw new Error(`${INDICATORS[c.k].name}의 예상 범위를 넣어 주세요`);
    if (lo != null && hi != null && lo > hi) throw new Error(`${INDICATORS[c.k].name}의 범위는 작은 값부터 넣어 주세요`);
    return { k: c.k, lo, hi };
  });
  return { what: b.what, dir: b.dir === 'down' ? 'down' : 'up', pct, when: b.when || '', note: txt(b.note, 300), checks };
}
export function checkRange({ k, lo, hi }, v) {
  if (v == null) return 'none';
  const miss = lo != null && v < lo ? lo - v : hi != null && v > hi ? v - hi : 0;
  if (!miss) return 'in';
  return (miss / Math.abs(v < lo && lo != null ? lo : hi)) * 100 <= INDICATORS[k].tol ? 'near' : 'out';
}
export class Plans {
  constructor(d = {}) { this.list = d.list || []; this.reserve = d.reserve || 0; }
  toJSON() { return { list: this.list, reserve: this.reserve }; }
  save(b) {
    const old = b.id ? this.list.find((x) => x.id === b.id) : null;
    if (b.id && !old) throw new Error('계획을 찾지 못했어요');
    if (!old && this.list.length >= 20) throw new Error('계획은 20개까지 적을 수 있어요');
    const p = { id: old?.id || crypto.randomUUID().slice(0, 8), ...cleanPlan(b) };
    this.list = old ? this.list.map((x) => (x === old ? p : x)) : [...this.list, p];
  }
  remove(id) { if (!this.list.some((x) => x.id === id)) throw new Error('계획을 찾지 못했어요'); this.list = this.list.filter((x) => x.id !== id); }
  setReserve(v) { const n = num(v, '금액') ?? 0; if (n < 0) throw new Error('금액을 확인해 주세요'); this.reserve = n; }
}

// ---- 리포트 ----
const STANCE = [[80, '매우 공격적'], [60, '공격적인 편'], [40, '균형 잡힌 편'], [20, '방어적인 편'], [0, '매우 방어적']];
const p0 = (v) => (v > 0 && v < 1 ? '1% 미만' : `${Math.round(v)}%`);
// 지수 하나의 상태: 1년 최고점에서 20% 넘게 내리면 하락장, 10% 넘게 내리면 조정
export function trend(m) {
  if (!m) return null;
  if (m.dd <= -20) return { s: 'bad', t: '하락장' };
  if (m.dd <= -10) return { s: 'weak', t: '조정 중' };
  return m.ma < 0 ? { s: 'weak', t: '약한 흐름' } : { s: 'good', t: '오름세' };
}
export function buildReport({ rows, total, tagsOf = () => [], macro = {}, plans }) {
  if (!(total > 0)) return null;
  const sum = (f) => rows.filter(f).reduce((a, r) => a + (r.value || 0), 0), pct = (v) => (v / total) * 100;
  const kr = sum((r) => r.kind === 'kr'), us = sum((r) => r.kind === 'us'), stock = kr + us;
  const cash = sum((r) => r.kind === 'cash'), gold = sum((r) => r.kind === 'gold'), etc = sum((r) => r.kind === 'etc');
  const by = {}, names = {};
  for (const r of rows) if (r.type === 'stock' && r.value) {
    const s = sectorOf(r.symbol, r.name, tagsOf(r.symbol));
    by[s] = (by[s] || 0) + r.value;
    (names[r.symbol] ??= { name: r.name, v: 0 }).v += r.value;
  }
  const sectors = Object.entries(by).map(([name, v]) => ({ name, value: Math.round(v), pct: (v / stock) * 100 })).sort((a, b) => b.value - a.value);
  const top = Object.values(names).sort((a, b) => b.v - a.v)[0];

  const sp = pct(stock), stance = STANCE.find(([m]) => sp >= m)[1];
  const parts = [['주식', stock], ['현금', cash], ['금', gold], ['펀드·기타', etc]].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([n, v]) => `${n} ${p0(pct(v))}`);

  // 시장: 주식을 더 많이 둔 나라를 기준으로 내 비중과 견준다
  const tu = trend(macro.sp500), tk = trend(macro.kospi), vix = macro.vix?.v, say = (n, t, m) => `${n}은 ${t.t}${t.s === 'good' ? '' : `(1년 최고점보다 −${Math.abs(m.dd).toFixed(0)}%)`}`;
  const market = [tk && say('한국', tk, macro.kospi), tu && say('미국', tu, macro.sp500)].filter(Boolean).join(', ');
  const fear = vix == null ? '' : `시장의 불안 심리는 ${vix < 15 ? '낮아요' : vix < 20 ? '보통이에요' : vix < 30 ? '높아요' : '매우 높아요'}`;
  const main = kr >= us ? tk : tu, where = kr >= us ? '국내' : '해외', share = stock ? p0((Math.max(kr, us) / stock) * 100) : '';
  let fit = '';
  if (main && stock) {
    const w = `주식의 ${share}가 ${where}에 있어요. `;
    const hi = sp >= 60, lo = sp < 40;
    fit = w + (main.s === 'good'
      ? hi ? '오르면 크게 따라가지만, 흐름이 바뀌면 그만큼 크게 줄어요' : lo ? '주식이 적어서 올라도 조금만 따라가요' : '오름도 내림도 절반쯤만 따라가요'
      : hi ? '시장이 약한데 주식이 많아서, 더 내리면 자산도 크게 줄어요' : lo ? '주식이 적어서 더 내려도 영향이 작아요' : '더 내리면 자산도 절반쯤 따라 내려요');
  }

  const v = { '주식 전체': stock, '국내 주식': kr, '해외 주식': us, 현금: cash, 금: gold, ...by };
  const list = plans.list.map((p) => {
    const cur = pct(v[p.what] || 0);
    return { ...p, cur, done: p.pct != null && (p.dir === 'up' ? cur >= p.pct : cur <= p.pct), checks: p.checks.map((c) => ({ ...c, v: macro[c.k]?.v ?? null, s: checkRange(c, macro[c.k]?.v) })) };
  }).sort((a, b) => (a.when || '9') < (b.when || '9') ? -1 : 1);
  return {
    stance, mix: parts.join(', '), stockPct: sp, drop10: Math.round(stock * 0.1), market, fear, fit,
    cash: Math.round(cash), reserve: plans.reserve, spare: Math.round(Math.max(0, cash - plans.reserve)), cashPct: pct(cash),
    sectors, top: top && { name: top.name, pct: pct(top.v) }, plans: list, targets: TARGETS,
    ind: Object.entries(INDICATORS).map(([k, d]) => ({ k, name: d.name, unit: d.unit || '', ...(macro[k] || { v: null }) })),
  };
}
