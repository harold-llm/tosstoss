// API 키 없이 화면을 확인하기 위한 가짜 데이터 소스 (MOCK=1)
import { ymd } from './market.mjs';
const UNIVERSE = [
  ['005930', '삼성전자', 'Samsung Electronics', 'KOSPI', 'KRW', 71800],
  ['000660', 'SK하이닉스', 'SK hynix', 'KOSPI', 'KRW', 198500],
  ['035420', 'NAVER', 'NAVER', 'KOSPI', 'KRW', 187300],
  ['035720', '카카오', 'Kakao', 'KOSPI', 'KRW', 41250],
  ['373220', 'LG에너지솔루션', 'LG Energy Solution', 'KOSPI', 'KRW', 352000],
  ['247540', '에코프로비엠', 'EcoPro BM', 'KOSDAQ', 'KRW', 118900],
  ['069500', 'KODEX 200', 'KODEX 200', 'KOSPI', 'KRW', 36870],
  ['AAPL', '애플', 'Apple Inc.', 'NASDAQ', 'USD', 243.26],
  ['NVDA', '엔비디아', 'NVIDIA Corp.', 'NASDAQ', 'USD', 138.4],
  ['TSLA', '테슬라', 'Tesla Inc.', 'NASDAQ', 'USD', 352.56],
  ['MSFT', '마이크로소프트', 'Microsoft Corp.', 'NASDAQ', 'USD', 431.2],
  ['QQQ', '인베스코 QQQ', 'Invesco QQQ Trust', 'NASDAQ', 'USD', 512.33],
  ['IBM', 'IBM', 'IBM Corp.', 'NYSE', 'USD', 281.76],
  ['GLD', 'GLD', 'SPDR Gold Shares', 'AMEX', 'USD', 329.5],
  ['JPM', 'JP모간체이스', 'JPMorgan Chase', 'NYSE', 'USD', 238.11],
];

const krTick = (p) => (p < 2000 ? 1 : p < 5000 ? 5 : p < 20000 ? 10 : p < 50000 ? 50 : p < 200000 ? 100 : p < 500000 ? 500 : 1000);
const round = (p, cur) => (cur === 'KRW' ? Math.round(p / krTick(p)) * krTick(p) : Math.round(p * 100) / 100);

export class MockClient {
  constructor() {
    this.s = new Map();
    for (const [symbol, name, englishName, market, currency, base] of UNIVERSE) {
      const prev = base;
      // 하루치 1분봉 + 60일 일봉 생성
      const daily = [];
      let p = base * 0.85;
      for (let i = 260; i >= 1; i--) {
        p = p * (1 + (Math.random() - 0.48) * 0.03);
        daily.push(round(p, currency));
      }
      daily[daily.length - 1] = prev;
      const intraday = [];
      p = prev;
      for (let i = 0; i < 240; i++) { p = p * (1 + (Math.random() - 0.5) * 0.004); intraday.push(round(p, currency)); }
      this.s.set(symbol, { symbol, name, englishName, market, currency, prev, price: intraday.at(-1), daily, intraday });
    }
    setInterval(() => this.#tick(), 700).unref();
  }

  #tick() {
    for (const st of this.s.values()) {
      if (Math.random() < 0.5) continue;
      st.price = round(st.price * (1 + (Math.random() - 0.5) * 0.003), st.currency);
      st.lastTs = new Date().toISOString();
      this.onAnyTrade?.(st.symbol, { price: String(st.price), volume: '10', timestamp: st.lastTs, currency: st.currency });
    }
  }

  async marketCalendar(country) {
    // KST 기준 오늘 날짜로 대략적인 세션 생성
    const d = ymd(new Date(), 'KR');
    const at = (day, hm) => `${day}T${hm}:00+09:00`;
    const next = ymd(new Date(Date.now() + 86400_000), 'KR');
    const today = country === 'KR'
      ? { date: d, integrated: { preMarket: { startTime: at(d, '08:00'), endTime: at(d, '09:00') }, regularMarket: { startTime: at(d, '09:00'), endTime: at(d, '15:30') }, afterMarket: { startTime: at(d, '15:30'), endTime: at(d, '20:00') } } }
      : { date: d, dayMarket: { startTime: at(d, '09:00'), endTime: at(d, '16:50') }, preMarket: { startTime: at(d, '17:00'), endTime: at(d, '23:30') }, regularMarket: { startTime: at(d, '23:30'), endTime: at(next, '06:00') }, afterMarket: { startTime: at(next, '06:00'), endTime: at(next, '08:00') } };
    return { previousBusinessDay: { date: d }, today, nextBusinessDay: { date: next } };
  }

  async accounts() { return [{ accountNo: '000-00-000000', accountSeq: 1, accountType: 'BROKERAGE' }]; }

  async holdings() {
    const own = [['005930', 30, 68000], ['000660', 5, 182000], ['NVDA', 12, 118.5], ['AAPL', 4, 251]];
    const items = own.map(([sym, q, avg]) => {
      const st = this.s.get(sym);
      const mv = st.price * q, pa = avg * q;
      return {
        symbol: sym, name: st.name, marketCountry: st.currency === 'KRW' ? 'KR' : 'US', currency: st.currency,
        quantity: String(q), lastPrice: String(st.price), averagePurchasePrice: String(avg),
        marketValue: { purchaseAmount: String(pa), amount: String(mv), amountAfterCost: String(mv) },
        profitLoss: { amount: String(mv - pa), amountAfterCost: String(mv - pa), rate: String((mv - pa) / pa), rateAfterCost: String((mv - pa) / pa) },
        dailyProfitLoss: { amount: String((st.price - st.prev) * q), rate: String(st.price / st.prev - 1) },
      };
    });
    const sum = (cur, f) => items.filter((i) => i.currency === cur).reduce((a, i) => a + Number(f(i)), 0);
    const pair = (f) => ({ krw: String(sum('KRW', f)), usd: String(sum('USD', f)) });
    return {
      totalPurchaseAmount: pair((i) => i.marketValue.purchaseAmount),
      marketValue: { amount: pair((i) => i.marketValue.amount), amountAfterCost: pair((i) => i.marketValue.amount) },
      profitLoss: { amount: pair((i) => i.profitLoss.amount) },
      dailyProfitLoss: { amount: pair((i) => i.dailyProfitLoss.amount) },
      items,
    };
  }

  async prices(symbols) {
    return symbols.filter((s) => this.s.has(s)).map((s) => {
      const st = this.s.get(s);
      return { symbol: s, lastPrice: String(st.price), currency: st.currency, timestamp: st.lastTs || new Date().toISOString() };
    });
  }

  async stocks(symbols) {
    return symbols.filter((s) => this.s.has(s)).map((s) => {
      const { symbol, name, englishName, market, currency } = this.s.get(s);
      return { symbol, name, englishName, market, currency, status: 'ACTIVE' };
    });
  }

  async stocksAll(market) {
    return [...this.s.values()].filter((s) => s.market === market).map(({ symbol, name, englishName, market: m, currency }) => ({ symbol, name, englishName, market: m, currency, status: 'ACTIVE' }));
  }

  async candles(symbol, interval, count = 100) {
    const st = this.s.get(symbol);
    if (!st) return { candles: [] };
    const now = Date.now();
    const tz = st.currency === 'KRW' ? '+09:00' : '-05:00';
    const closes = interval === '1d' ? [...st.daily.slice(0, -1), st.prev, st.price] : [...st.intraday, st.price];
    // 종가 시퀀스로 시가(=직전 종가)·고가·저가·거래량을 만들어냄 (결정적: 인덱스 기반)
    const rnd = (i, k) => { const x = Math.sin((i + 1) * 12.9898 + k * 78.233 + symbol.length) * 43758.5453; return x - Math.floor(x); };
    const bars = closes.map((c, i) => {
      const o = i ? closes[i - 1] : c;
      const span = Math.abs(c - o) + c * (interval === '1d' ? 0.012 : 0.0015);
      return { o, c, h: round(Math.max(o, c) + span * rnd(i, 1) * 0.6, st.currency), l: round(Math.min(o, c) - span * rnd(i, 2) * 0.6, st.currency), v: Math.round((interval === '1d' ? 2e6 : 2e4) * (0.3 + rnd(i, 3) * 1.7)) };
    });
    const list = bars.slice(-count).reverse();
    return {
      candles: list.map((b, i) => ({
        timestamp: interval === '1d'
          ? ymd(new Date(now - i * 86400_000), st.currency === 'KRW' ? 'KR' : 'US') + 'T00:00:00' + tz
          : new Date(Math.ceil(now / 60_000) * 60_000 - i * 60_000).toISOString(),
        openPrice: String(b.o), highPrice: String(b.h), lowPrice: String(b.l), closePrice: String(b.c), volume: String(b.v), currency: st.currency,
      })),
      nextBefore: null,
    };
  }

  // 자동매매 화면 확인용 가짜 값. 주문은 지원하지 않는다 (목업에서는 연습 모드만)
  async buyingPower(_a, cur) { return { cashBuyingPower: cur === 'KRW' ? '1250000' : '0' }; }
  async exchangeRate() { return { midRate: '1450' }; }
  async investorTrading() { return { records: [{ date: ymd(new Date(), 'KR'), foreigner: { netBuyVolume: '291850' }, institution: { netBuyVolume: '-120300' } }] }; }
  async macro(y) { // 리포트용 가짜 지표 [지금 값, 1년 최고]
    const [v, hi] = { '^GSPC': [7400, 7600], '^IXIC': [25000, 26000], '^KS11': [5200, 7000], '^KQ11': [1100, 1300], '^VIX': [17, 35], '^TNX': [4.2, 4.8], 'KRW=X': [1450, 1500], 'CL=F': [62, 80] }[y];
    return { price: v, at: Date.now(), closes: Array.from({ length: 250 }, (_, i) => hi * (0.85 + 0.15 * Math.sin((i / 250) * Math.PI))) };
  }
  async indicatorPrice(symbol) { return [{ symbol, lastPrice: '5021.4' }]; }
  async indicatorCandles() { return { candles: [0, 1, 2].map((i) => ({ timestamp: ymd(new Date(Date.now() - i * 86400_000), 'KR') + 'T09:00:00+09:00', closePrice: i ? '5060.2' : '5021.4' })) }; }

  openStream(handlers) {
    let codes = new Set();
    this.onAnyTrade = (sym, d) => codes.has(sym) && handlers.onTrade?.(sym, d);
    setTimeout(() => handlers.onStatus?.('live'), 200);
    return {
      setCodes(next) { codes = new Set([...next.kr, ...next.us]); },
      close() {},
    };
  }
}
