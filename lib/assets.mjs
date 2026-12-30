// 전체 금융 자산: 토스증권(자동) + 토스뱅크 잔액 + 직접 입력한 다른 곳의 자산(증권사·실물 금 등). 주인 전용.
// 평가액 계산은 여기 한 곳에서만 하고, 화면은 결과(view)를 그리기만 한다.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Plans, buildReport } from './report.mjs';

const DON_G = 3.75, OZ_G = 31.1034768;
export const GOLD_SYMBOL = 'GLD';
// GLD 1주에 담긴 금(온스). 2004-11-18 에 0.1온스로 시작해 해마다 보수 0.4%만큼 줄어든다
const gldOz = (ts) => 0.1 * Math.exp(-0.004 * (ts - Date.UTC(2004, 10, 18)) / (365.25 * 86400_000));
export const goldPerDon = (gldUsd, fx, ts) => gldUsd / gldOz(ts) * fx * DON_G / OZ_G;
// RSU 세금: 절반에 1주를 더한 만큼 빠지고 나머지만 들어온다 (예: 46주 → 22주). 1주 미만은 버림
export const vestNet = (qty) => Math.max(0, Math.floor(qty / 2 - 1));
const kstDay = (ts) => new Date(ts + 9 * 3600_000).toISOString().slice(0, 10);

const text = (v, n) => String(v ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, n);
const number = (v, what, { min = 0, optional } = {}) => {
  if (v == null || v === '') { if (optional) return null; throw new Error(`${what}을(를) 입력해 주세요`); }
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > 1e13 || (!optional && n === 0)) throw new Error(`${what}을(를) 확인해 주세요`);
  return n;
};
export function cleanItem(b) {
  const place = text(b?.place, 20);
  if (!place) throw new Error('어디에 있는지 입력해 주세요');
  if (place === '토스증권' || place === '토스뱅크') throw new Error('토스증권·토스뱅크는 이미 들어 있어요');
  const base = { place, type: b.type, note: text(b.note, 60), move: b.move === true };
  if (b.type === 'stock') {
    if (!/^[A-Za-z0-9.\-]{1,20}$/.test(b.symbol || '')) throw new Error('종목을 검색해서 골라 주세요');
    return { ...base, symbol: b.symbol, name: text(b.name, 60) || b.symbol, qty: number(b.qty, '수량'), avg: number(b.avg, '평균 단가', { optional: true }) };
  }
  if (b.type === 'vest') { // 아직 받지 않은 주식(RSU): 날짜만 보여주고 합계·추이에는 넣지 않는다
    if (!/^[A-Za-z0-9.\-]{1,20}$/.test(b.symbol || '')) throw new Error('종목을 검색해서 골라 주세요');
    if (!/^20\d\d-\d\d-\d\d$/.test(b.date || '') || Number.isNaN(Date.parse(b.date))) throw new Error('받는 날짜를 골라 주세요');
    return { ...base, move: false, symbol: b.symbol, name: text(b.name, 60) || b.symbol, qty: number(b.qty, '수량'), date: b.date };
  }
  if (b.type === 'gold') return { ...base, move: false, name: '실물 금', qty: number(b.qty, '무게(돈)'), avg: number(b.avg, '1돈 매입가', { optional: true }), myPrice: number(b.myPrice, '1돈 시세', { optional: true }) || null };
  if (b.type !== 'cash' && b.type !== 'fund') throw new Error('종류를 골라 주세요');
  const cur = b.cur === 'USD' ? 'USD' : 'KRW';
  return { ...base, name: text(b.name, 60) || (b.type === 'cash' ? '현금' : '투자 상품'), cur, amount: number(b.amount, b.type === 'cash' ? '금액' : '평가 금액'), cost: b.type === 'fund' ? number(b.cost, '투자 원금', { optional: true }) : null };
}

export class Assets extends EventEmitter {
  constructor({ market, client, dataDir, macro = null, log = console, now = Date.now }) {
    super();
    Object.assign(this, { market, client, macro, log, now });
    this.file = path.join(dataDir, 'assets.json');
    this.histFile = path.join(dataDir, 'assets-history.json');
    const load = (f, fb) => {
      if (!fs.existsSync(f)) return fb;
      try { return JSON.parse(fs.readFileSync(f, 'utf8')); }
      catch { fs.copyFileSync(f, f + '.broken'); log.warn?.('[assets] 파일을 읽지 못해 .broken 으로 남겨 뒀어요', path.basename(f)); return fb; }
    };
    const d = load(this.file, {});
    this.items = d.items || [];
    this.plans = new Plans(d.plans); // 앞으로의 계획과 꼭 남겨둘 현금 (리포트용)
    this.moved = d.moved || []; // 토스증권으로 옮긴 기록 (최신순)
    this.history = load(this.histFile, {}); // 날짜 -> { t: 전체, k: {종류별}, p: {장소별} }
    this.fx = null;
    this.tossCash = null; // { KRW, USD }
    this.last = '';
    this.histSavedAt = 0;
  }
  start() {
    const loop = (fn, ms) => { const run = async () => { try { await fn(); } catch (e) { this.log.warn?.('[assets]', e.message); } setTimeout(run, ms).unref?.(); }; run(); };
    setTimeout(() => { loop(() => this.refresh(), 60_000); loop(() => this.tick(), 3000); if (this.macro) loop(() => this.macro.refresh(), 30 * 60_000); }, 4000).unref?.();
  }
  symbols() { return [...this.items.filter((x) => x.symbol).map((x) => x.symbol), GOLD_SYMBOL]; }

  async refresh() {
    const fx = Number((await this.client.exchangeRate())?.midRate);
    if (fx > 0) this.fx = fx;
    if (this.market.accountSeq == null) return;
    const [k, u] = await Promise.all(['KRW', 'USD'].map((c) => this.client.buyingPower(this.market.accountSeq, c)));
    this.tossCash = { KRW: Number(k.cashBuyingPower) || 0, USD: Number(u.cashBuyingPower) || 0 };
  }

  #write(file, data) { fs.writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600 }); fs.renameSync(file + '.tmp', file); }
  #changed() { this.#write(this.file, { items: this.items, moved: this.moved, plans: this.plans }); this.histSavedAt = 0; this.tick(); }
  #find(id) { const x = this.items.find((i) => i.id === id); if (!x) throw new Error('자산을 찾지 못했어요'); return x; }

  gold() { const q = this.market.quotes.get(GOLD_SYMBOL); return q?.price && this.fx ? goldPerDon(q.price, this.fx, this.now()) : null; }
  async save(b) {
    const old = b.id ? this.#find(b.id) : null;
    const it = { id: old?.id || crypto.randomUUID().slice(0, 8), ...cleanItem(b), updatedAt: this.now() };
    if (!old && this.items.length >= 100) throw new Error('자산은 100개까지 넣을 수 있어요');
    if (it.type === 'gold') {
      // 직접 넣은 1돈 시세는 '국제 시세의 몇 배인지'로 기억해서, 이후 시세 변동도 따라가게 한다
      if (old?.type === 'gold' && it.myPrice === old.myPrice) it.factor = old.factor;
      else {
        const g = this.gold();
        if (it.myPrice && g && (it.myPrice / g > 3 || it.myPrice / g < 1 / 3)) throw new Error(`1돈 시세가 국제 시세(약 ${Math.round(g).toLocaleString('ko-KR')}원)와 너무 달라요`);
        it.factor = it.myPrice && g ? it.myPrice / g : null; // 아직 국제 시세를 못 받았으면 tick 에서 채운다
      }
    }
    this.items = old ? this.items.map((x) => (x === old ? it : x)) : [...this.items, it];
    this.#changed();
    try { await this.market.onSymbolsChanged?.(); } catch (e) { this.log.warn?.('[assets] 시세:', e.message); }
    this.tick();
  }
  savePlan(b) { this.plans.save(b); this.#changed(); }
  removePlan(id) { this.plans.remove(id); this.#changed(); }
  setReserve(v) { this.plans.setReserve(v); this.#changed(); }
  remove(id) { this.#find(id); this.items = this.items.filter((x) => x.id !== id); this.#changed(); }
  // 토스증권으로 옮김: 목록에서 빼고 기록만 남긴다 (옮긴 주식·현금은 토스 잔고에 자동으로 나타난다)
  move(id) {
    const x = this.#find(id);
    if (x.type === 'vest') throw new Error('아직 받지 않은 주식이에요');
    const r = this.#row(x);
    this.moved = [{ at: this.now(), place: x.place, name: x.name, qty: x.qty ?? null, value: r.value }, ...this.moved].slice(0, 200);
    this.items = this.items.filter((i) => i !== x);
    this.#changed();
  }

  // 모든 금액은 원화. 시세나 환율을 모르면 value = null
  #stock(symbol, qty, avg, name) {
    const q = this.market.quotes.get(symbol), us = q ? q.currency === 'USD' : !/^\d/.test(symbol), rate = us ? this.fx : 1;
    const ok = q?.price != null && rate;
    return {
      type: 'stock', symbol, name: q?.name || name || symbol, qty, avg, kind: us ? 'us' : 'kr', cur: us ? 'USD' : 'KRW', price: q?.price ?? null, dayPct: q?.changePct ?? null,
      value: ok ? q.price * qty * rate : null, cost: ok && avg ? avg * qty * rate : null, day: ok && q.prevClose ? (q.price - q.prevClose) * qty * rate : null,
    };
  }
  #row(x) {
    const base = { id: x.id, place: x.place, move: x.move, note: x.note, updatedAt: x.updatedAt };
    if (x.type === 'stock') return { ...base, ...this.#stock(x.symbol, x.qty, x.avg, x.name) };
    if (x.type === 'gold') {
      const g = this.gold();
      if (g && x.myPrice && !x.factor) x.factor = x.myPrice / g;
      const price = g ? g * (x.factor || 1) : null, q = this.market.quotes.get(GOLD_SYMBOL);
      return { ...base, type: 'gold', kind: 'gold', name: x.name, qty: x.qty, avg: x.avg, myPrice: x.myPrice, cur: 'KRW', price, dayPct: q?.changePct ?? null,
        value: price && price * x.qty, cost: x.avg ? x.avg * x.qty : null, day: price && q.prevClose ? (1 - q.prevClose / q.price) * price * x.qty : null };
    }
    const rate = x.cur === 'USD' ? this.fx : 1;
    return { ...base, type: x.type, kind: x.type === 'cash' ? 'cash' : 'etc', name: x.name, cur: x.cur, amount: x.amount, costIn: x.cost, value: rate ? x.amount * rate : null, cost: rate && x.cost ? x.cost * rate : null };
  }
  view() {
    const rows = this.market.holdings.items.map((h) => ({ place: '토스증권', auto: true, ...this.#stock(h.symbol, h.quantity, h.avgPrice) }));
    for (const cur of ['KRW', 'USD']) {
      const amount = this.tossCash?.[cur];
      if (amount) rows.push({ place: '토스증권', auto: true, type: 'cash', kind: 'cash', name: cur === 'KRW' ? '예수금' : '달러 예수금', cur, amount, value: cur === 'KRW' ? amount : this.fx ? amount * this.fx : null });
    }
    const bank = this.market.profile('owner').cash;
    if (bank) rows.push({ place: '토스뱅크', bank: true, type: 'cash', kind: 'cash', name: '토스뱅크 잔액', cur: 'KRW', amount: bank.krw, value: bank.krw, updatedAt: bank.updatedAt });
    rows.push(...this.items.filter((x) => x.type !== 'vest').map((x) => this.#row(x)));
    const today = Date.parse(kstDay(this.now()));
    const pending = this.items.filter((x) => x.type === 'vest').sort((a, b) => (a.date < b.date ? -1 : 1))
      .map((x) => ({ ...this.#stock(x.symbol, vestNet(x.qty), null, x.name), qty: x.qty, net: vestNet(x.qty), id: x.id, type: 'vest', place: x.place, note: x.note, date: x.date, days: Math.round((Date.parse(x.date) - today) / 86400_000) }));
    const ready = !!this.market.holdings.updatedAt && !!this.tossCash;
    const total = rows.reduce((a, r) => a + (r.value || 0), 0), tags = this.market.profile('owner').tags || {};
    const report = ready ? buildReport({ rows, total, tagsOf: (s) => tags[s], macro: this.macro?.data, plans: this.plans }) : null;
    return { ready, rows, pending, report, total, missing: rows.filter((r) => r.value == null).map((r) => r.name), fx: this.fx, gold: this.gold(), moved: this.moved.slice(0, 30) };
  }
  tick() {
    const v = this.view(), s = JSON.stringify(v);
    this.#record(v);
    if (s !== this.last) { this.last = s; this.emit('change', v); }
  }
  // 하루에 한 점씩 추이를 남긴다. 값이 하나라도 비면 그래프가 갑자기 꺼지므로 기록하지 않는다
  #record(v) {
    if (!v.ready || v.missing.length || !v.rows.length) return;
    const sum = (key) => { const o = {}; for (const r of v.rows) o[r[key]] = Math.round((o[r[key]] || 0) + r.value); return o; };
    const day = kstDay(this.now()), isNew = !this.history[day];
    this.history[day] = { t: Math.round(v.total), k: sum('kind'), p: sum('place') };
    if (!isNew && this.now() - this.histSavedAt < 10 * 60_000) return;
    this.histSavedAt = this.now();
    this.#write(this.histFile, this.history);
  }
}
