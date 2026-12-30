import test from 'node:test';
import assert from 'node:assert/strict';
import { Plans, buildReport, checkRange, cleanPlan, sectorOf, trend, Macro } from '../lib/report.mjs';

const rows = [
  { type: 'stock', kind: 'kr', symbol: '000660', name: 'SK하이닉스', value: 400 }, { type: 'stock', kind: 'kr', symbol: '278470', name: '에이피알', value: 200 },
  { type: 'stock', kind: 'us', symbol: 'IBM', name: 'IBM', value: 100 }, { type: 'cash', kind: 'cash', value: 200 }, { type: 'gold', kind: 'gold', value: 100 },
];
const macro = { sp500: { v: 7400, dd: -3, ma: 5 }, kospi: { v: 5200, dd: -43, ma: -20 }, vix: { v: 14 } };
test('비중·성향·업종·여유 현금 계산', () => {
  const r = buildReport({ rows, total: 1000, macro, plans: new Plans({ reserve: 50 }) });
  assert.equal(r.stance, '공격적인 편');
  assert.equal(r.mix, '주식 70%, 현금 20%, 금 10%');
  assert.equal(r.drop10, 70); assert.equal(r.spare, 150);
  assert.deepEqual(r.sectors.map((s) => [s.name, Math.round(s.pct)]), [['반도체', 57], ['화장품', 29], ['IT·소프트웨어', 14]]);
  assert.equal(r.top.pct, 40);
  assert.match(r.market, /한국은 하락장\(1년 최고점보다 −43%\), 미국은 오름세/);
  assert.match(r.fit, /주식의 86%가 국내에 있어요. 시장이 약한데 주식이 많아서/);
});
test('지표가 없어도 리포트는 나오고, 자산이 없으면 만들지 않음', () => {
  const r = buildReport({ rows, total: 1000, macro: {}, plans: new Plans() });
  assert.equal(r.market, ''); assert.equal(r.fit, '');
  assert.equal(buildReport({ rows: [], total: 0, plans: new Plans() }), null);
});
test('추세: 최고점 대비 20%·10% 기준', () => {
  assert.equal(trend({ dd: -20, ma: 1 }).t, '하락장'); assert.equal(trend({ dd: -12, ma: 1 }).t, '조정 중');
  assert.equal(trend({ dd: -5, ma: -1 }).t, '약한 흐름'); assert.equal(trend({ dd: -5, ma: 1 }).t, '오름세'); assert.equal(trend(undefined), null);
});
test('업종: 태그가 먼저, 다음은 표, 모르면 미분류', () => {
  assert.equal(sectorOf('NVDA', '엔비디아', ['AI']), '반도체'); assert.equal(sectorOf('NVDA', '', ['로봇']), '로봇');
  assert.equal(sectorOf('999999', 'KODEX 미국S&P500'), '지수 ETF'); assert.equal(sectorOf('999999', '모름'), '미분류');
});
test('예상 범위: 안·조금·크게', () => {
  const c = { k: 'usdkrw', lo: 1300, hi: 1400 };
  assert.deepEqual([1350, 1300, 1420, 1500, 1280, 1200, null].map((v) => checkRange(c, v)), ['in', 'in', 'near', 'out', 'near', 'out', 'none']);
  assert.equal(checkRange({ k: 'vix', lo: null, hi: 20 }, 30), 'out'); assert.equal(checkRange({ k: 'vix', lo: 10, hi: null }, 30), 'in');
});
test('계획 저장·확인·삭제와 잘못된 입력', () => {
  const p = new Plans();
  p.save({ what: '해외 주식', dir: 'up', pct: 30, when: '2027-06', checks: [{ k: 'vix', hi: 20 }] });
  const r = buildReport({ rows, total: 1000, macro, plans: p }).plans[0];
  assert.equal(r.cur, 10); assert.equal(r.done, false); assert.equal(r.checks[0].s, 'in');
  p.save({ ...p.list[0], pct: 5 }); assert.equal(p.list.length, 1);
  assert.equal(buildReport({ rows, total: 1000, macro, plans: p }).plans[0].done, true);
  assert.throws(() => cleanPlan({ what: '코인' })); assert.throws(() => cleanPlan({ what: '금', pct: 120 })); assert.throws(() => cleanPlan({ what: '금', pct: 'x' }));
  assert.throws(() => cleanPlan({ what: '금', checks: [{ k: 'vix', lo: 30, hi: 20 }] })); assert.throws(() => cleanPlan({ what: '금', checks: [{ k: 'constructor', lo: 1 }] }));
  p.remove(p.list[0].id); assert.equal(p.list.length, 0); assert.throws(() => p.setReserve(-1));
});
test('지표를 못 받으면 이전 값을 남김', async () => {
  let ok = true; const m = new Macro({ log: {}, load: async () => { if (!ok) throw new Error('x'); return { price: 80, at: 1, closes: Array(200).fill(100) }; } });
  await m.refresh(); assert.equal(Math.round(m.data.vix.dd), -20); ok = false; await m.refresh(); assert.equal(m.data.vix.v, 80);
});
