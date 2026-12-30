// 토스증권 Open API 클라이언트. 주문은 createOrder·cancelOrder 뿐이고 자동매매(lib/trader.mjs)의 실전 모드에서만 부른다
import fs from 'node:fs';
import path from 'node:path';

const BASE = 'https://openapi.tossinvest.com';
const WS_URL = 'wss://openapi-ws.tossinvest.com/ws/v1';

// 문서의 Rate Limits Group (초당 요청 수). 여유를 두고 약간 느리게 호출한다.
const LIMITS = {
  AUTH: 5, ACCOUNT: 1, ASSET: 5, STOCK: 5, STOCK_ALL: 1,
  MARKET_DATA: 15, MARKET_DATA_CHART: 20, MARKET_INFO: 3,
  MARKET_INDICATOR: 3, STOCK_TRADING_TREND: 2, ORDER: 5, ORDER_HISTORY: 5, ORDER_INFO: 3,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class TossApiError extends Error {
  constructor(status, code, message) {
    super(`[${status} ${code}] ${message}`);
    this.status = status;
    this.code = code;
  }
}

export class TossClient {
  constructor({ clientId, clientSecret, dataDir, log = console }) {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.tokenFile = path.join(dataDir, 'token.json');
    this.log = log;
    this.nextSlot = {};
    this.tokenPromise = null;
    this.tok = this.#loadToken();
  }

  #loadToken() {
    try {
      const t = JSON.parse(fs.readFileSync(this.tokenFile, 'utf8'));
      if (t.clientId === this.clientId && t.expiresAt > Date.now() + 60_000) return t;
    } catch {}
    return null;
  }

  // 토큰은 클라이언트당 1개만 유효 → 메모리+파일에 캐시하고 만료 5분 전에만 재발급
  async token(force = false) {
    if (!force && this.tok && this.tok.expiresAt - Date.now() > 5 * 60_000) return this.tok.accessToken;
    if (!this.tokenPromise) {
      this.tokenPromise = (async () => {
        await this.#gate('AUTH');
        const res = await fetch(`${BASE}/oauth2/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: this.clientId,
            client_secret: this.clientSecret,
          }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.access_token) {
          const e = body.error || {};
          throw new TossApiError(res.status, e.code || body.error || 'token-failed', e.message || body.error_description || '토큰 발급 실패');
        }
        this.tok = {
          clientId: this.clientId,
          accessToken: body.access_token,
          expiresAt: Date.now() + (body.expires_in || 3600) * 1000,
        };
        fs.writeFileSync(this.tokenFile, JSON.stringify(this.tok), { mode: 0o600 });
        this.log.info?.('[toss] 새 액세스 토큰 발급, 만료:', new Date(this.tok.expiresAt).toLocaleString('ko-KR'));
        this.onTokenRefresh?.();
        return this.tok.accessToken;
      })().finally(() => { this.tokenPromise = null; });
    }
    return this.tokenPromise;
  }

  async #gate(group) {
    const interval = Math.ceil(1000 / (LIMITS[group] || 5) * 1.15);
    const now = Date.now();
    const slot = Math.max(now, this.nextSlot[group] || 0);
    this.nextSlot[group] = slot + interval;
    if (slot > now) await sleep(slot - now);
  }

  async get(pathname, { query, account, group }) {
    const url = new URL(pathname, BASE);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined) url.searchParams.set(k, String(v));
    let retriedAuth = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      await this.#gate(group);
      const headers = { Authorization: `Bearer ${await this.token()}`, Accept: 'application/json' };
      if (account != null) headers['X-Tossinvest-Account'] = String(account);
      let res;
      try {
        res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
      } catch (err) {
        if (attempt >= 2) throw err;
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (res.ok) return (await res.json()).result;
      const body = await res.json().catch(() => ({}));
      const code = body.error?.code || 'unknown';
      if (res.status === 429) {
        const ra = Number(res.headers.get('retry-after')) || 2 ** attempt;
        await sleep(ra * 1000 + Math.random() * 300);
        continue;
      }
      if (res.status === 401 && !retriedAuth && ['expired-token', 'token-revoked', 'invalid-token'].includes(code)) {
        retriedAuth = true;
        await this.token(true);
        continue;
      }
      throw new TossApiError(res.status, code, body.error?.message || res.statusText);
    }
    throw new TossApiError(429, 'too-many-retries', `요청 재시도 초과: ${pathname}`);
  }

  // 주문용. 조회와 달리 자동으로 다시 보내지 않는다 (중복 주문 방지). 토큰 만료는 접수 전 거절이라 한 번만 재시도
  async post(pathname, { body, account, group }) {
    for (let retried = false; ; retried = true) {
      await this.#gate(group);
      const res = await fetch(new URL(pathname, BASE), {
        method: 'POST', signal: AbortSignal.timeout(10_000), body: JSON.stringify(body ?? {}),
        headers: { Authorization: `Bearer ${await this.token()}`, Accept: 'application/json', 'Content-Type': 'application/json', 'X-Tossinvest-Account': String(account) },
      });
      if (res.ok) return (await res.json()).result;
      const e = (await res.json().catch(() => ({}))).error;
      if (res.status === 401 && !retried && ['expired-token', 'token-revoked', 'invalid-token'].includes(e?.code)) { await this.token(true); continue; }
      throw new TossApiError(res.status, e?.code || 'unknown', e?.message || res.statusText);
    }
  }
  createOrder(account, body) { return this.post('/api/v1/orders', { account, body, group: 'ORDER' }); }
  cancelOrder(account, id) { return this.post(`/api/v1/orders/${encodeURIComponent(id)}/cancel`, { account, group: 'ORDER' }); }
  order(account, id) { return this.get(`/api/v1/orders/${encodeURIComponent(id)}`, { account, group: 'ORDER_HISTORY' }); }
  buyingPower(account, currency) { return this.get('/api/v1/buying-power', { account, query: { currency }, group: 'ORDER_INFO' }); }
  sellableQuantity(account, symbol) { return this.get('/api/v1/sellable-quantity', { account, query: { symbol }, group: 'ORDER_INFO' }); }
  exchangeRate() { return this.get('/api/v1/exchange-rate', { query: { baseCurrency: 'USD', quoteCurrency: 'KRW' }, group: 'MARKET_INFO' }); }
  investorTrading(symbol) { return this.get(`/api/v1/stocks/${encodeURIComponent(symbol)}/investor-trading`, { query: { count: 1 }, group: 'STOCK_TRADING_TREND' }); }
  indicatorPrice(symbol) { return this.get('/api/v1/market-indicators/prices', { query: { symbols: symbol }, group: 'MARKET_INDICATOR' }); }
  indicatorCandles(symbol) { return this.get(`/api/v1/market-indicators/${symbol}/candles`, { query: { interval: '1d', count: 3 }, group: 'MARKET_INDICATOR' }); }

  accounts() { return this.get('/api/v1/accounts', { group: 'ACCOUNT' }); }
  holdings(accountSeq) { return this.get('/api/v1/holdings', { account: accountSeq, group: 'ASSET' }); }
  prices(symbols) { return this.get('/api/v1/prices', { query: { symbols: symbols.join(',') }, group: 'MARKET_DATA' }); }
  stocks(symbols) { return this.get('/api/v1/stocks', { query: { symbols: symbols.join(',') }, group: 'STOCK' }); }
  stocksAll(market) { return this.get('/api/v1/stocks/all', { query: { market }, group: 'STOCK_ALL' }); }
  marketCalendar(country) { return this.get(`/api/v1/market-calendar/${country}`, { group: 'MARKET_INFO' }); }
  candles(symbol, interval, count = 100, before) {
    return this.get('/api/v1/candles', { query: { symbol, interval, count, before }, group: 'MARKET_DATA_CHART' });
  }

  // 실시간 체결 스트림. handlers: { onTrade(symbol, data), onStatus(status) }
  // 반환: { setCodes({kr:[], us:[]}), close() }
  openStream(handlers) {
    let ws = null, closed = false, backoff = 1000, pingTimer = null, codes = { kr: [], us: [] };
    const declare = () => {
      if (!ws || ws.readyState !== 1) return;
      const arr = [{ id: `d${Date.now()}` }];
      if (codes.kr.length) arr.push({ type: 'trade:kr', codes: codes.kr });
      if (codes.us.length) arr.push({ type: 'trade:us', codes: codes.us });
      ws.send(JSON.stringify(arr.length > 1 ? arr : []));
    };
    const connect = async () => {
      if (closed) return;
      try {
        const token = await this.token();
        ws = new WebSocket(WS_URL, { headers: { Authorization: `Bearer ${token}` } });
      } catch (err) {
        this.log.warn?.('[toss-ws] 연결 준비 실패:', err.message);
        return retry();
      }
      ws.onopen = () => {
        backoff = 1000;
        handlers.onStatus?.('live');
        declare();
        clearInterval(pingTimer);
        pingTimer = setInterval(() => ws?.readyState === 1 && ws.send('PING'), 60_000);
      };
      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === 'message' && msg.topic?.startsWith('trade:')) {
          handlers.onTrade?.(msg.topic.split(':').slice(2).join(':'), msg.data);
        } else if (msg.type === 'subscriptions' && msg.rejected?.length) {
          this.log.warn?.('[toss-ws] 구독 거부:', msg.rejected.map((r) => `${r.target}(${r.code})`).join(', '));
        } else if (msg.type === 'error') {
          this.log.warn?.('[toss-ws] 에러 프레임:', msg.error?.code, msg.error?.message);
          if (msg.error?.code === 'rate-limit-exceeded') setTimeout(declare, 1200);
        }
      };
      ws.onerror = () => {};
      ws.onclose = () => {
        clearInterval(pingTimer);
        ws = null;
        if (!closed) { handlers.onStatus?.('reconnecting'); retry(); }
      };
    };
    const retry = () => {
      const wait = Math.min(backoff, 60_000) * (0.8 + Math.random() * 0.4);
      backoff *= 2;
      setTimeout(connect, wait);
    };
    // 토큰 재발급 시 기존 연결은 auth-revoked 로 끊기므로 새 토큰으로 다시 연결
    this.onTokenRefresh = () => { try { ws?.close(); } catch {} };
    let declareTimer = null, started = false;
    return {
      setCodes(next) {
        codes = next;
        if (!started) { started = true; connect(); return; }
        clearTimeout(declareTimer);
        declareTimer = setTimeout(declare, 300); // 선언 빈도 5회/초 제한 대비
      },
      close() { closed = true; clearInterval(pingTimer); try { ws?.close(); } catch {} },
    };
  }
}
