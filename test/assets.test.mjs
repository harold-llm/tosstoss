import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Assets, cleanItem, goldPerDon, vestNet } from '../lib/assets.mjs';

const T0 = Date.parse('2026-12-29T10:00:00+09:00');
async function setup(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assets-'))) {
  const w = { t: T0 };
  const Q = (symbol, currency, price, prevClose) => [symbol, { symbol, name: symbol, currency, price, prevClose, changePct: 0 }];
  const market = {
    accountSeq: 1, quotes: new Map([Q('000660', 'KRW', 1000000, 900000), Q('IBM', 'USD', 280, 280), Q('GLD', 'USD', 330, 330)]),
    holdings: { updatedAt: T0, items: [{ symbol: '000660', quantity: 2, avgPrice: 800000 }] }, profile: () => ({ cash: { krw: 5_000_000 } }),
  };
  const client = { exchangeRate: async () => ({ midRate: '1300' }), buyingPower: async (_a, c) => ({ cashBuyingPower: c === 'KRW' ? '100000' : '10' }) };
  const a = new Assets({ market, client, dataDir: dir, log: {}, now: () => w.t });
  await a.refresh();
  return { a, w, market, dir };
}
test('금 시세 환산: 온스당 3,600달러·1,300원이면 1돈 약 56만 원', () => {
  const v = goldPerDon(330, 1300, T0);
  assert.ok(v > 550_000 && v < 575_000, v);
});
test('전체 합계: 토스 + 예수금 + 은행 + 다른 증권사(달러 환산) + 금', async () => {
  const { a } = await setup();
  await a.save({ place: '키움증권', type: 'stock', symbol: '000660', qty: 1, avg: 900000, move: true });
  await a.save({ place: '모건스탠리', type: 'stock', symbol: 'IBM', qty: 10.5, move: true });
  await a.save({ place: '메리츠증권', type: 'cash', cur: 'USD', amount: 100, move: true });
  await a.save({ place: '집', type: 'gold', qty: 10 });
  const v = a.view();
  const want = 2_000_000 + 100_000 + 13_000 + 5_000_000 + 1_000_000 + 10.5 * 280 * 1300 + 130_000 + 10 * goldPerDon(330, 1300, T0);
  assert.ok(Math.abs(v.total - want) < 1);
  assert.deepEqual(v.missing, []);
  assert.equal(a.history['2026-12-29'].t, Math.round(want));
  assert.equal(a.history['2026-12-29'].p['토스증권'], 2_113_000);
});
test('직접 맞춘 금 시세는 이후 국제 시세를 따라 움직임', async () => {
  const { a, market } = await setup();
  await a.save({ place: '집', type: 'gold', qty: 1, myPrice: 600000 });
  assert.equal(Math.round(a.view().rows.at(-1).value), 600000);
  market.quotes.get('GLD').price *= 1.1;
  assert.equal(Math.round(a.view().rows.at(-1).value), 660000);
  await a.save({ id: a.items[0].id, place: '집', type: 'gold', qty: 2, myPrice: 600000 }); // 수량만 고쳐도 배율 유지
  assert.equal(Math.round(a.view().rows.at(-1).value), 1320000);
  await assert.rejects(a.save({ place: '집', type: 'gold', qty: 1, myPrice: 6000 }), /너무 달라요/);
});
test('시세를 모르면 합계에서 빠졌다고 알리고 추이에 기록하지 않음', async () => {
  const { a } = await setup();
  a.items = [{ id: 'x', place: 'A', type: 'stock', symbol: 'ZZZ', name: 'ZZZ', qty: 1 }];
  a.tick();
  assert.deepEqual(a.view().missing, ['ZZZ']); assert.deepEqual(a.history, {});
});
test('토스로 옮기면 목록에서 빠지고 기록이 남으며 재시작해도 유지', async () => {
  const { a, dir } = await setup();
  await a.save({ place: '키움증권', type: 'stock', symbol: '000660', qty: 1, move: true });
  a.move(a.items[0].id);
  const b = (await setup(dir)).a;
  assert.equal(b.items.length, 0); assert.equal(b.moved[0].value, 1000000); assert.equal(b.moved[0].place, '키움증권');
});
test('잘못된 입력 거부', () => {
  for (const x of [{}, { place: 'A', type: 'stock' }, { place: 'A', type: 'stock', symbol: 'IBM', qty: -1 }, { place: 'A', type: 'cash', amount: 'abc' }, { place: 'A', type: 'gold', qty: 0 }, { place: '토스증권', type: 'cash', amount: 1 }, { place: 'A', type: '??' }]) assert.throws(() => cleanItem(x));
});
test('받을 예정 주식은 합계·추이에 넣지 않고 날짜순으로 보여줌', async () => {
  const { a } = await setup();
  const before = a.view().total;
  await a.save({ place: 'MS', type: 'vest', symbol: 'IBM', qty: 22, date: '2028-10-16' });
  await a.save({ place: 'MS', type: 'vest', symbol: 'IBM', qty: 47, date: '2027-10-16' });
  const v = a.view();
  assert.equal(v.total, before); assert.equal(v.rows.some((r) => r.type === 'vest'), false);
  assert.deepEqual(v.pending.map((p) => [p.qty, p.net, p.value, p.days]), [[47, 22, 22 * 280 * 1300, 291], [22, 10, 10 * 280 * 1300, 657]]);
  assert.equal(vestNet(46), 22); assert.equal(vestNet(1), 0);
  assert.equal(a.history['2026-12-29'].p.MS, undefined);
  assert.throws(() => a.move(a.items[0].id)); assert.throws(() => cleanItem({ place: 'MS', type: 'vest', symbol: 'IBM', qty: 1 }), /날짜/);
});
