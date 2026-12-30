// 자동매매 엔진 검사: node --test "test/*.mjs"   (실제 API·주문 없이 가짜 시세와 가짜 토스로 확인)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Trader, cleanRule, evalCond, rsi, sma, streak } from '../lib/trader.mjs';

const T0 = Date.parse('2026-12-22T10:00:00+09:00'); // 화요일 정규장
function setup({ live = false, client = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-')) } = {}) {
  const w = { t: T0, sent: [], canceled: [], msgs: [], orderState: { status: 'FILLED', execution: { filledQuantity: '5', averageFilledPrice: '100000' } } };
  const q = { symbol: '005930', name: '삼성전자', country: 'KR', currency: 'KRW', price: 100000, changePct: -1, ts: T0 };
  const market = {
    quotes: new Map([['005930', q]]), accountSeq: 1,
    holdings: { updatedAt: T0, items: [{ symbol: '005930', quantity: 10, avgPrice: 90000 }] },
    sessions: [{ country: 'KR', name: '정규장', start: Date.parse('2026-12-22T09:00:00+09:00'), end: Date.parse('2026-12-22T15:30:00+09:00') }],
    profile: () => ({ cash: { krw: 1_000_000 } }), tradeDay: () => '2026-12-22',
    chart: async () => ({ points: Array.from({ length: 60 }, (_, i) => ({ d: `2026-0${1 + (i / 28 | 0)}-${String(1 + i % 28).padStart(2, '0')}`, c: 110000, h: 111000, l: 109000, v: 100 })) }),
    refreshHoldings: async () => { market.holdings.updatedAt = w.t + 1; },
  };
  const api = {
    prices: async () => [{ lastPrice: String(q.price) }],
    buyingPower: async () => ({ cashBuyingPower: '10000000' }), sellableQuantity: async () => ({ sellableQuantity: '10' }),
    createOrder: async (_a, b) => { w.sent.push(b); return { orderId: 'o' + w.sent.length }; },
    cancelOrder: async (_a, id) => { w.canceled.push(id); return { orderId: 'c' }; }, order: async () => w.orderState, ...client,
  };
  const tr = new Trader({ market, client: api, dataDir: dir, log: {}, liveAllowed: live, now: () => w.t });
  tr.retryWait = 1;
  tr.on('notify', (n) => w.msgs.push(n.msg));
  const go = (min = 0, price) => { w.t += min * 60_000; q.ts = w.t; if (price) q.price = price; return tr.tick(); };
  return { w, q, market, tr, go, dir };
}
const buy = (o = {}) => ({ symbol: '005930', side: 'buy', conds: [{ type: 'price', op: '<=', value: 95000 }], size: { kind: 'amount', value: 300000 }, maxRuns: 1, coolMin: 1, ...o });

test('지표 계산', () => {
  assert.equal(sma([1, 2, 3, 4], 2), 3.5);
  assert.equal(sma([1], 2), null);
  assert.equal(streak([5, 4, 3, 2]), -3);
  assert.equal(streak([1, 3, 2, 3, 4]), 2);
  assert.equal(rsi([1, 2, 3, 4], 3), 100);
  // Wilder RSI 14 표준 예제 → 약 70.5
  const s = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28];
  assert.ok(Math.abs(rsi(s, 14) - 70.46) < 0.1);
});
test('모르는 값은 조건 불충족', () => {
  assert.equal(evalCond({ type: 'maPct', op: '<=', value: 0, n: 20 }, { price: 1 }).ok, null);
  assert.equal(evalCond({ type: 'cashPct', op: '>=', value: 0 }, { cashPct: null }).ok, null);
});
test('잘못된 규칙은 저장 거부', () => {
  for (const o of [{ conds: [] }, { conds: [{ type: 'time', from: 540, to: 600 }] }, { conds: [{ type: '__proto__' }] }, { size: { kind: 'amount', value: 'abc' } }, { size: { kind: 'qty', value: 1.5 } },
    { conds: [{ type: 'price', op: '>=', value: '' }] }, { side: 'sell' }, { match: 'any', conds: [{ type: 'days', days: [1] }, { type: 'price', op: '>=', value: 1 }] },
    { symbol: 'AAPL', conds: [{ type: 'frgn', op: '>=', value: 0 }] }]) assert.throws(() => cleanRule(buy(o)));
});
test('연습: 조건이 맞을 때 한 번만 사고 실제 주문은 보내지 않음', async () => {
  const { w, tr, go } = setup();
  const id = await tr.saveRule(buy());
  await go(1, 94000); assert.equal(tr.orders.length, 0, '켜지 않은 규칙');
  tr.toggleRule(id, true);
  await go(1, 96000); assert.equal(tr.orders.length, 0);
  await go(1, 94000); await go(5, 93000);
  assert.equal(tr.orders.length, 1);
  assert.equal(tr.orders[0].qty, 3); // 300,000 / 94,000
  assert.equal(tr.holding('005930').qty, 13);
  assert.equal(tr.rules[0].on, false);
  assert.equal(w.sent.length, 0);
});
test('나눠 사기: 기준가 대비 3% 떨어질 때마다', async () => {
  const { tr, go } = setup();
  tr.toggleRule(await tr.saveRule(buy({ conds: [{ type: 'basePct', op: '<=', value: -3 }], size: { kind: 'qty', value: 1 }, maxRuns: 3 })), true);
  for (const p of [98000, 97000, 96000, 94000, 93000, 91000, 80000]) await go(2, p);
  assert.deepEqual(tr.orders.map((o) => o.price).reverse(), [97000, 94000, 91000]);
});
test('따라가는 손절: 최고가에서 7% 하락', async () => {
  const { tr, go } = setup();
  tr.toggleRule(await tr.saveRule(buy({ side: 'sell', conds: [{ type: 'peakPct', op: '<=', value: -7 }], size: { kind: 'pct', value: 50 } })), true);
  for (const p of [105000, 120000, 113000]) await go(2, p);
  assert.equal(tr.orders.length, 0);
  await go(2, 111000);
  assert.equal(tr.orders[0].qty, 5);
});
test('이동평균·연속 조건과 그리고/또는', async () => {
  const { tr, go } = setup();
  const conds = [{ type: 'maPct', n: 20, op: '<=', value: -5 }, { type: 'price', op: '<=', value: 1 }];
  tr.toggleRule(await tr.saveRule(buy({ conds, size: { kind: 'qty', value: 1 } })), true);
  tr.toggleRule(await tr.saveRule(buy({ conds, match: 'any', size: { kind: 'qty', value: 2 } })), true);
  await go(1);
  assert.deepEqual(tr.orders.map((o) => o.qty), [2]);
});
test('정규장 밖·동시호가·오래된 시세에는 주문하지 않음', async () => {
  const { w, q, tr, go } = setup();
  tr.toggleRule(await tr.saveRule(buy({ conds: [{ type: 'price', op: '>=', value: 1 }] })), true);
  w.t = Date.parse('2026-12-22T08:30:00+09:00'); await go();
  w.t = Date.parse('2026-12-22T15:25:00+09:00'); await go();
  w.t = T0; q.ts = T0 - 6 * 60_000; await tr.tick();
  assert.equal(tr.orders.length, 0);
  await go(); assert.equal(tr.orders.length, 1);
});
test('한도: 한 번·하루 금액, 횟수', async () => {
  const { w, tr, go } = setup();
  const any = { conds: [{ type: 'price', op: '>=', value: 1 }], maxRuns: 100 };
  tr.setLimits({ maxOrder: 200000, maxDaily: 300000, maxCount: 4 });
  const big = await tr.saveRule(buy({ ...any, size: { kind: 'qty', value: 3 } }));
  tr.toggleRule(big, true); await go(2);
  assert.equal(tr.orders.length, 0); assert.match(tr.rules[0].note, /한 번 최대/);
  tr.removeRule(big);
  const one = await tr.saveRule(buy({ ...any, size: { kind: 'qty', value: 1 } })); tr.toggleRule(one, true);
  for (let i = 0; i < 6; i++) await go(2);
  assert.equal(tr.orders.length, 3); assert.match(tr.rules[0].note, /하루 최대 매수/);
  // 매도는 금액 한도에 막히지 않지만 횟수에는 걸린다
  tr.removeRule(one);
  tr.toggleRule(await tr.saveRule(buy({ ...any, side: 'sell', size: { kind: 'qty', value: 5 } })), true);
  for (let i = 0; i < 4; i++) await go(2);
  assert.equal(tr.orders.length, 4); assert.match(tr.rules[0].note, /횟수/);
  w.t += 86400_000; assert.equal(tr.today().count, 0);
});
const liveSetup = async (o, rule) => {
  const s = setup({ live: true, ...o });
  const id = await s.tr.saveRule(buy(rule)); s.tr.toggleRule(id, true);
  s.tr.setMode('live');
  assert.equal(s.tr.rules[0].on, false, '실전 전환 시 규칙이 꺼져야 함');
  s.tr.toggleRule(id, true);
  return s;
};
test('실전: 허용하지 않으면 켤 수 없음', () => { assert.throws(() => setup().tr.setMode('live'), /TRADE_LIVE/); });
test('실전: 접수 → 체결, 멱등키·형식 확인', async () => {
  const { w, tr, go } = await liveSetup({}, { type: 'limit' });
  await go(1, 94000); await go(0.1); await go(5);
  assert.equal(w.sent.length, 1);
  const { clientOrderId, ...b } = w.sent[0];
  assert.match(clientOrderId, /^[\w-]{1,36}$/);
  assert.deepEqual(b, { symbol: '005930', side: 'BUY', orderType: 'LIMIT', timeInForce: 'DAY', quantity: '3', price: '94000' });
  assert.equal(tr.orders[0].status, 'filled');
});
test('실전: 거절되면 규칙을 끄고 반복하지 않음', async () => {
  let n = 0;
  const { tr, go } = await liveSetup({ client: { createOrder: async () => { n++; throw Object.assign(new Error('no'), { status: 422 }); } } }, { maxRuns: 5 });
  await go(1, 94000); await go(5); await go(5);
  assert.equal(n, 1); assert.equal(tr.rules[0].on, false); assert.equal(tr.mode, 'live');
});
test('실전: 결과를 모르면 같은 번호로 한 번만 다시 보내고 전체 정지', async () => {
  const ids = [];
  const { tr, go } = await liveSetup({ client: { createOrder: async (_a, b) => { ids.push(b.clientOrderId); throw new Error('timeout'); } } }, { maxRuns: 5 });
  await go(1, 94000); await go(5); await go(5);
  assert.equal(ids.length, 2); assert.equal(ids[0], ids[1]);
  assert.equal(tr.mode, 'off'); assert.match(tr.halt, /결과를 알 수 없/);
});
test('실전: 멈추면 미체결 주문을 취소', async () => {
  const { w, tr, go } = await liveSetup({}, {});
  w.orderState = { status: 'PENDING', execution: { filledQuantity: '0' } };
  await go(1, 94000); tr.setMode('off'); await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(w.canceled, ['o1']);
});
test('실전: 확인하는 동안 멈추면 주문하지 않음', async () => {
  let s; s = await liveSetup({ client: { buyingPower: async () => { s.tr.setMode('off'); return { cashBuyingPower: '1e9' }; } } }, {});
  await s.go(1, 94000);
  assert.equal(s.w.sent.length, 0); assert.equal(s.tr.orders.length, 0);
});
test('실전: 가격 급변·현금 부족이면 보류', async () => {
  const a = await liveSetup({ client: { prices: async () => [{ lastPrice: '80000' }] } }, {});
  await a.go(1, 94000); assert.equal(a.w.sent.length, 0);
  const b = await liveSetup({ client: { buyingPower: async () => ({ cashBuyingPower: '1000' }) } }, {});
  await b.go(1, 94000); assert.equal(b.w.sent.length, 0); assert.match(b.tr.rules[0].note, /현금이 부족/);
});
test('실전: 미체결 지정가는 10분 뒤 취소, 취소 전엔 같은 종목 추가 주문 없음', async () => {
  const { w, go } = await liveSetup({}, { type: 'limit', maxRuns: 5 });
  w.orderState = { status: 'PENDING', execution: { filledQuantity: '0' } };
  await go(1, 94000); await go(5); assert.equal(w.canceled.length, 0);
  await go(6); await go(1); assert.equal(w.canceled.length, 1); assert.equal(w.sent.length, 1);
});
test('재시작: 상태 유지, 보내던 주문이 있으면 정지, 파일이 깨지면 정지', async () => {
  const a = await liveSetup({}, {});
  assert.equal(setup({ live: true, dir: a.dir }).tr.rules[0].on, true);
  assert.equal(setup({ live: false, dir: a.dir }).tr.mode, 'off');
  const f = path.join(a.dir, 'trader.json'), d = JSON.parse(fs.readFileSync(f));
  fs.writeFileSync(f, JSON.stringify({ ...d, mode: 'live', orders: [{ status: 'sending', mode: 'live', symbol: '005930', qty: 1, price: 1, side: 'buy', at: T0 }] }));
  const b = setup({ live: true, dir: a.dir }).tr; assert.equal(b.mode, 'off'); assert.equal(b.orders[0].status, 'unknown');
  fs.writeFileSync(f, '{broken'); assert.equal(setup({ live: true, dir: a.dir }).tr.mode, 'off');
});
test('한 규칙의 오류가 다른 규칙을 막지 않음', async () => {
  const { tr, market, go } = setup();
  const x = { size: { kind: 'qty', value: 1 } };
  market.quotes.set('BAD', { symbol: 'BAD', country: 'KR', currency: 'KRW', price: 1, get changePct() { throw new Error('boom'); } });
  tr.toggleRule(await tr.saveRule(buy({ symbol: 'BAD', ...x })), true);
  tr.toggleRule(await tr.saveRule(buy(x)), true);
  await go(1, 94000);
  assert.equal(tr.orders.length, 1);
});
