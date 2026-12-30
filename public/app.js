'use strict';

// ---------------- state ----------------
const S = {
  quotes: new Map(),   // symbol -> quote
  holdings: { items: [], summary: null },
  watchlist: [],
  layout: [],          // 종목코드와 구분선({div,name})이 섞인 관심 탭 표시 순서
  meta: {},
  tab: 'watch',      // 접속 시 항상 관심종목부터
  sort: 'default',     // 정렬 메뉴는 없앰 (항상 내가 정한 순서)
  detail: null,        // { symbol, iv }
  tags: {},            // symbol -> [tag]
  tagFilter: null,     // 선택된 태그 (관심/보유 탭 공통)
  tagOrder: [],        // 태그 표시 순위 (태그 탭에서 지정)
  me: { role: 'owner' }, // guest = 관심종목만 (보유·자산 탭 숨김)
  news: { enabled: false, on: false, items: [], channel: null, loaded: 0, stars: new Set(), reads: null, hidden: new Set() }, // 시황 (유튜브 요약)
};

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------------- format ----------------
const krw = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 0 });
const usd = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usd4 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
function fmtPrice(v, cur) {
  if (v == null || Number.isNaN(v)) return '—';
  if (cur === 'USD') return '$' + (Math.abs(v) < 1 ? usd4 : usd).format(v);
  return krw.format(v);
}
function fmtSigned(v, cur) {
  if (v == null) return '—';
  const s = v > 0 ? '+' : v < 0 ? '−' : '';
  return s + fmtPrice(Math.abs(v), cur);
}
const fmtPct = (v) => (v == null ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(2) + '%');
const dir = (v) => (v == null || Math.abs(v) < 1e-9 ? 'flat' : v > 0 ? 'up' : 'down');
function fmtMoneyKr(v) {
  if (v == null) return '—';
  const a = Math.abs(v);
  if (a >= 1e8) return (v / 1e8).toFixed(2).replace(/\.?0+$/, '') + '억';
  if (a >= 1e4) return krw.format(Math.round(v / 1e4)) + '만';
  return krw.format(v);
}
const marketLabel = (q) => (q.market ? q.market.replace('_ETC', '') : q.country || '');


// ---------------- render ----------------
const holdMap = () => new Map(S.holdings.items.map((h) => [h.symbol, h]));

function sorted(symbols) {
  const list = symbols.map((s) => S.quotes.get(s)).filter(Boolean);
  return list;
}

// 미국 주식·ETF는 'US' 태그를 자동으로 붙인다 (저장하지 않음, 종목당 3개 제한에 포함)
const hasAutoUS = (symbol) => {
  const q = S.quotes.get(symbol);
  return (q?.country === 'US' || q?.currency === 'USD') && !(S.tags[symbol] || []).some((t) => t.toUpperCase() === 'US');
};
const tagRoom = (symbol) => 3 - (hasAutoUS(symbol) ? 1 : 0); // 직접 붙일 수 있는 개수
function tagsOf(symbol) {
  const mine = S.tags[symbol] || [];
  return rankSort(hasAutoUS(symbol) ? ['US', ...mine] : mine).slice(0, 3);
}

// 태그 순위: 태그 탭에서 정한 순서가 먼저, 순위가 없는 태그는 그 뒤에 가나다순
function rankSort(list) {
  const rank = new Map(S.tagOrder.map((t, i) => [t, i]));
  return [...list].sort((a, b) => (rank.get(a) ?? 1e6) - (rank.get(b) ?? 1e6) || a.localeCompare(b, 'ko'));
}
const AUTO_TAG = 'US';
const isUSq = (q) => q?.country === 'US' || q?.currency === 'USD';
// 전체 태그 목록(순위순)과 태그별 종목 수
function allTagStats() {
  const syms = [...new Set([...S.watchlist, ...S.holdings.items.map((h) => h.symbol)])];
  const count = new Map();
  for (const list of Object.values(S.tags)) for (const t of list) if (!count.has(t)) count.set(t, 0);
  for (const s of syms) for (const t of tagsOf(s)) count.set(t, (count.get(t) || 0) + 1);
  return rankSort([...count.keys()]).map((t) => ({ tag: t, n: count.get(t), auto: t === AUTO_TAG && !Object.values(S.tags).some((l) => l.includes(t)) }));
}

function tagPageHtml() {
  const list = allTagStats();
  const body = list.length
    ? list.map((x, i) => `<div class="trow" data-tag-row="${esc(x.tag)}">
        <span class="t-rank num">${i + 1}</span>
        <span class="t-name"><span class="tg">#${esc(x.tag)}</span>${x.auto ? '<span class="t-auto">자동</span>' : ''}</span>
        <span class="t-n">${x.n}종목</span>
        <span class="t-acts">${x.auto || isGuest() ? '' : `<button class="t-btn" data-tm-rename="${esc(x.tag)}" aria-label="이름 바꾸기">이름</button><button class="t-btn danger" data-tm-del="${esc(x.tag)}" aria-label="삭제">삭제</button>`}</span>
        ${isGuest() ? '' : GRIP}
      </div>`).join('')
    : `<div class="empty-sec">아직 태그가 없어요.<br>관심 탭에서 종목을 눌러 태그를 붙여보세요.</div>`;
  return `<section class="section"><div class="sec-head"><div>태그 순위<span>${list.length}</span></div></div>
    <div class="t-help"${isGuest() ? ' hidden' : ''}>위에 있는 태그일수록 종목 줄과 태그 목록에서 먼저 보여요. ≡를 끌어서 순위를 바꾸세요.</div>
    ${body}</section>`;
}

function rowTags(symbol) {
  const tags = tagsOf(symbol);
  if (!tags.length) return '';
  return `<span class="tg-row">${tags.map((t) => `<span class="tg${t === S.tagFilter ? ' on' : ''}" data-tag="${esc(t)}">#${esc(t)}</span>`).join('')}</span>`;
}

const GRIP = `<span class="grip" data-grip aria-label="순서 변경"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M5 8h14M5 12h14M5 16h14"/></svg></span>`;
// 관심 탭 + 기본순일 때만 드래그로 순서 변경
const isGuest = () => S.me.role === 'guest'; // 보기 전용. 실제 차단은 서버가 한다
const canEditSym = (s) => !isGuest() || (S.me.mine || []).includes(s);
const canReorder = () => !isGuest() && S.tab === 'watch' && S.sort === 'default';

// 미국 장 밖(데이/프리/애프터) 체결가: 정규장 종가 아래에 작게
const extPx = (q) => (q.ext ? fmtPrice(q.ext.price, q.currency) : '');
const extPct = (q) => (q.ext ? fmtPct(q.ext.pct) : '');
const mainPrice = (q) => q.regPrice ?? q.price;

function rowHtml(q) {
  const d = dir(q.changePct), rd = canReorder();
  return `<button class="row${rd ? ' lp' : ''}" data-sym="${esc(q.symbol)}">
    <div class="nm"><div class="n">${esc(q.name)}</div><div class="s"><span class="tk">${esc(q.symbol)}</span>${rowTags(q.symbol)}</div></div>
    <div class="pxbox"><div class="px num">${fmtPrice(mainPrice(q), q.currency)}</div><div class="ext num"${q.ext ? '' : ' hidden'}>${esc(extPx(q))}</div></div>
    <div class="pct num ${d}"><span class="pv">${fmtPct(q.changePct)}</span><span class="ext num ${dir(q.ext?.pct)}"${q.ext ? '' : ' hidden'}>${esc(extPct(q))}</span></div>
  </button>`;
}

// 기본순: 구분선을 사이사이에 끼워서 표시. 태그 필터 중엔 빈 구획의 구분선은 숨기고 구분선 드래그도 막는다
const divKey = (x) => (typeof x === 'string' ? x : 'div:' + x.div);
function dividerHtml(d, n, grip) {
  return `<div class="drow${grip ? ' lp' : ''}" data-div="${esc(d.div)}" role="button" tabindex="0">
    <span class="dn">${esc(d.name)}</span><span class="dc">${n}</span></div>`;
}
function layoutHtml(visible, divGrip) {
  const out = [];
  let cur = null, n = 0;
  const flush = () => { if (cur && (n || divGrip)) out.splice(cur.at, 0, dividerHtml(cur.d, n, divGrip)); };
  for (const x of S.layout) {
    if (typeof x !== 'string') { flush(); cur = { d: x, at: out.length }; n = 0; continue; }
    const q = visible.has(x) && S.quotes.get(x);
    if (q) { out.push(rowHtml(q)); n++; }
  }
  flush();
  return out.join('');
}

function sectionHtml(title, allSymbols, kind) {
  const f = S.tagFilter;
  const symbols = f ? allSymbols.filter((s) => tagsOf(s).includes(f)) : allSymbols;
  const cols = `<div class="cols"><span>종목</span><span>현재가</span><span>등락률</span></div>`;
  let body;
  if (!symbols.length && f && allSymbols.length) {
    body = `<div class="empty-sec">#${esc(f)} 태그가 붙은 종목이 없어요.</div>`;
  } else if (!symbols.length) {
    body = `<div class="empty-sec">관심종목이 없어요.<br>위 검색창에서 이름이나 종목코드로 추가하세요.</div>`;
  } else if (S.sort === 'default') {
    body = cols + layoutHtml(new Set(symbols), !f && !isGuest());
  } else {
    body = cols + sorted(symbols).map((q) => rowHtml(q)).join('');
  }
  const chip = f ? `<button class="filter-chip" data-clear-tag>#${esc(f)} <b>×</b></button>` : '';
  const addDiv = canReorder() && !f ? `<button class="add-div" data-add-div>+ 구분선</button>` : '';
  return `<section class="section"><div class="sec-head shade"><div>${title}<span>${symbols.length}${f ? ' / ' + allSymbols.length : ''}</span></div>${chip}${addDiv}</div>${body}</section>`;
}

// 자산 탭: 종목별 평가금액·손익 (현재가 기준으로 실시간 재계산)
function assetCalc(h) {
  const q = S.quotes.get(h.symbol);
  const price = q?.price ?? (h.quantity ? h.value / h.quantity : null);
  if (price == null || !h.quantity) return { price, value: h.value, profit: h.profit, rate: h.profitRate };
  const value = price * h.quantity, cost = h.avgPrice * h.quantity;
  return { price, value, profit: value - cost, rate: cost ? value / cost - 1 : null };
}
function assetRowHtml(h) {
  const q = S.quotes.get(h.symbol) || { name: h.symbol, symbol: h.symbol, country: '' };
  const c = assetCalc(h), d = dir(c.profit);
  return `<button class="arow" data-sym="${esc(h.symbol)}">
    <div class="nm"><div class="n">${esc(q.name)}</div><div class="s"><span class="flag">${esc(q.country || '')}</span>${krw.format(h.quantity)}주</div></div>
    <div class="a-avg num">${fmtPrice(h.avgPrice, h.currency)}</div>
    <div class="a-px num"><div class="a-px-v">${fmtPrice(mainPrice(q), h.currency)}</div><div class="a-day ${dir(q.changePct)}">${fmtPct(q.changePct)}</div></div>
    <div class="a-val num">${fmtPrice(c.value, h.currency)}</div>
    <div class="a-pl num ${d}"><div class="a-pl-amt">${fmtSigned(c.profit, h.currency)}</div><div class="a-pl-rate">${fmtPct(c.rate == null ? null : c.rate * 100)}</div></div>
  </button>`;
}
function assetHtml() {
  const items = S.holdings.items;
  if (!items.length) return `<section class="section"><div class="empty-sec">보유 종목이 없거나 아직 불러오지 못했어요.</div></section>`;
  const group = (cur, title) => {
    const list = items.filter((h) => h.currency === cur).sort((a, b) => (assetCalc(b).value ?? 0) - (assetCalc(a).value ?? 0));
    if (!list.length) return '';
    return `<section class="section"><div class="sec-head"><div>${title}<span>${list.length}</span></div></div>
      <div class="acols"><span>종목</span><span class="a-avg">평균단가</span><span>현재가 · 오늘</span><span>평가금액</span><span>평가손익</span></div>
      ${list.map(assetRowHtml).join('')}</section>`;
  };
  return group('KRW', '국내 주식') + group('USD', '해외 주식');
}
function patchAssetRow(symbol) {
  const h = S.holdings.items.find((x) => x.symbol === symbol);
  const row = document.querySelector(`.arow[data-sym="${CSS.escape(symbol)}"]`);
  if (!h || !row) return;
  const c = assetCalc(h), d = dir(c.profit);
  const q = S.quotes.get(symbol);
  if (q) {
    $('.a-px-v', row).textContent = fmtPrice(mainPrice(q), h.currency);
    const day = $('.a-day', row);
    day.className = `a-day ${dir(q.changePct)}`;
    day.textContent = fmtPct(q.changePct);
  }
  $('.a-val', row).textContent = fmtPrice(c.value, h.currency);
  const pl = $('.a-pl', row);
  pl.className = `a-pl num ${d}`;
  $('.a-pl-amt', pl).textContent = fmtSigned(c.profit, h.currency);
  $('.a-pl-rate', pl).textContent = fmtPct(c.rate == null ? null : c.rate * 100);
}

// 현재 탭 종목들의 태그 목록 (개수 포함). 데스크탑은 오른쪽 패널, 모바일은 상단 칩 바
function renderTagPanel() {
  const el = $('#tagpanel');
  if (S.tab === 'asset' || S.tab === 'tag' || (S.news.on && S.news.enabled)) { el.hidden = true; return; }
  const syms = S.watchlist;
  const count = new Map();
  for (const s of syms) for (const t of tagsOf(s)) count.set(t, (count.get(t) || 0) + 1);
  if (S.tagFilter && !count.has(S.tagFilter)) count.set(S.tagFilter, 0);
  const tags = rankSort([...count.keys()]).map((t) => [t, count.get(t)]);
  el.hidden = false;
  el.innerHTML = `<div class="tp-head">태그</div>
    <div class="tp-list">
      <button class="tp-item${!S.tagFilter ? ' on' : ''}" data-clear-tag><span>전체</span><b>${syms.length}</b></button>
      ${tags.map(([t, n]) => `<button class="tp-item${t === S.tagFilter ? ' on' : ''}" data-tag="${esc(t)}"><span>#${esc(t)}</span><b>${n}</b></button>`).join('')}
    </div>
    ${tags.length ? '' : '<div class="tp-empty">종목을 눌러 태그를 붙여보세요</div>'}`;
}
function setTagFilter(t) {
  S.tagFilter = t && t !== S.tagFilter ? t : null;
  render();
  scrollTo({ top: 0, behavior: 'smooth' });
}

function render() {
  if (drag) { drag.pendingRender = true; return; }
  const guest = S.me.role === 'guest';
  const noAssets = guest && !S.me.assets;
  if (noAssets && S.tab === 'asset') S.tab = 'watch';
  $('#tabs [data-tab="asset"]').hidden = noAssets;
  if (guest && S.tab === 'tag') S.tab = 'watch';
  $('#tabs [data-tab="tag"]').hidden = guest;
  $('#guest-badge').hidden = !guest;
  const watchSyms = S.watchlist;
  $('#cnt-watch').textContent = watchSyms.length || '';
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b.dataset.tab === S.tab);
  const newsOn = S.tab === 'watch' && S.news.on && S.news.enabled;
  $('#news-btn').classList.toggle('on', newsOn);
  document.body.classList.toggle('news-on', newsOn);

  $('#news-btn').hidden = !S.news.enabled;
  // 시황 화면에서는 위 검색창이 요약 검색이 된다
  $('#q').placeholder = newsOn ? '검색' : '종목 추가';
  if (!newsOn && S.news.q != null) { S.news.q = null; S.news.hits = null; $('#q').value = ''; }
  let html = '';
  if (newsOn) html = newsHtml();
  else if (S.tab === 'watch') html = sectionHtml('관심 종목', watchSyms, 'watch');
  else if (S.tab === 'tag') html = tagPageHtml();
  else html = assetHtml();
  $('#lists').innerHTML = html;
  renderSummary();
  renderTagPanel();
}

// '3400만', '1.2억', '34,000,000원' 모두 받는다
function parseKrw(t) {
  t = String(t).replace(/[,\s원]/g, '');
  if (!t) return '';
  let v = 0, m;
  if ((m = t.match(/^([\d.]+)억(.*)$/))) { v += Number(m[1]) * 1e8; t = m[2]; }
  if ((m = t.match(/^([\d.]+)만(.*)$/))) { v += Number(m[1]) * 1e4; t = m[2]; }
  if (t) { if (!/^[\d.]+$/.test(t)) return NaN; v += Number(t); }
  return Math.round(v);
}
function renderSummary() {
  if (S.assets) renderAssets(); // assets.js
  if (S.trade) renderTrade(); // trade.js
  const s = S.holdings.summary;
  const el = $('#summary');
  if (!s || !S.holdings.items.length || S.tab !== 'asset') { el.hidden = true; return; }
  const n = (v) => (v == null ? null : Number(v));
  const krwV = n(s.value?.krw), usdV = n(s.value?.usd);
  const dK = n(s.daily?.krw), dU = n(s.daily?.usd), pK = n(s.profit?.krw), pU = n(s.profit?.usd);
  const pctOf = (p, v) => (p == null || !v || v - p === 0 ? null : (p / (v - p)) * 100);
  const cell = (label, k, u, kCls, uCls) => `<div><label>${label}</label><div class="v num ${kCls || ''}">${k}</div><div class="v2 num ${uCls || ''}">${u}</div></div>`;
  el.innerHTML =
    cell('토스 국내 주식', fmtMoneyKr(krwV) + '원', '해외 ' + (usdV != null ? fmtPrice(usdV, 'USD') : '—')) +
    cell('오늘 손익 (국내)', fmtSigned(dK, 'KRW') + '원', fmtPct(pctOf(dK, krwV)), dir(dK), dir(dK)) +
    cell('오늘 손익 (해외)', fmtSigned(dU, 'USD'), fmtPct(pctOf(dU, usdV)), dir(dU), dir(dU)) +
    cell('토스 총 손익', fmtSigned(pK, 'KRW') + '원', fmtSigned(pU, 'USD'), dir(pK), dir(pU));
  el.hidden = false;
}

function patchRow(q) {
  const d = dir(q.changePct);
  for (const row of document.querySelectorAll(`.row[data-sym="${CSS.escape(q.symbol)}"]`)) {
    const px = $('.px', row);
    const mp = mainPrice(q), text = fmtPrice(mp, q.currency);
    const [ep, ec] = row.querySelectorAll('.ext');
    if (ep) { ep.hidden = !q.ext; ep.textContent = extPx(q); }
    if (ec) { ec.hidden = !q.ext; ec.textContent = extPct(q); ec.className = `ext num ${dir(q.ext?.pct)}`; }
    if (px.textContent !== text) {
      const prev = parseFloat(px.dataset.v || 'NaN');
      const cls = !Number.isNaN(prev) && mp < prev ? 'flash-down' : 'flash-up';
      px.textContent = text;
      px.classList.remove('flash-up', 'flash-down');
      void px.offsetWidth;
      px.classList.add(cls);
      setTimeout(() => px.classList.remove(cls), 450);
    }
    px.dataset.v = mp;
    for (const p of row.querySelectorAll('.pct')) { p.className = `pct num ${d}`; const pv = $('.pv', p); if (pv) pv.textContent = fmtPct(q.changePct); else p.textContent = fmtPct(q.changePct); }
  }
  if (S.detail?.symbol === q.symbol) { renderDetailHead(); liveCandle(q); }
}

function marketState(country, now = Date.now()) {
  const list = (S.meta.sessions || []).filter((x) => x.country === country);
  const cur = list.find((x) => now >= x.start && now < x.end);
  if (cur) return { open: true, label: cur.name, until: cur.end };
  const next = list.find((x) => x.start > now);
  return { open: false, label: '마감', next };
}
const hm = (t) => new Date(t).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
// 시장별 점: 초록=정규장, 노랑=정규장 외 거래(프리·애프터·데이), 회색=마감.
// 정규장 시작 전 10분·끝나기 전 10분(동시호가 시간대)은 깜빡임
function dotState(country, now = Date.now()) {
  const list = (S.meta.sessions || []).filter((x) => x.country === country);
  const cur = list.find((x) => now >= x.start && now < x.end);
  const reg = list.find((x) => x.name === '정규장' && now >= x.start - 10 * 60e3 && now < x.end);
  const auction = !!reg && (now < reg.start || now >= reg.end - 10 * 60e3);
  const cls = !cur ? 'off' : cur.name === '정규장' ? 'reg' : 'ext';
  return { cls, auction };
}
function renderStatus() {
  const m = S.meta, el = $('#status');
  let title = '';
  if (!sseOk || (m.error && m.stream !== 'live')) {
    el.className = 'status err';
    el.innerHTML = `<i></i><span>${!sseOk ? '서버 연결 끊김' : 'API 오류'}</span>`;
  } else if (!(m.sessions || []).length) {
    el.className = 'status closed';
    el.innerHTML = `<i></i><span>장 정보 확인 중</span>`;
  } else {
    const kr = marketState('KR'), us = marketState('US');
    const dot = (c) => { const d = dotState(c); return `<i class="mk-${d.cls}${d.auction ? ' blink' : ''}"></i><b>${c}</b>`; };
    el.className = 'status mk' + (m.stream !== 'live' ? ' lag' : '');
    el.innerHTML = `${dot('KR')}${dot('US')}${m.stream !== 'live' ? '<span>지연</span>' : ''}`;
    const desc = (n, st) => st.open ? `${n} ${st.label} (~${hm(st.until)})` : `${n} 마감${st.next ? ` · 다음 ${st.next.name} ${new Date(st.next.start).toLocaleDateString('ko-KR', { month: 'numeric', day: 'numeric' })} ${hm(st.next.start)}` : ''}`;
    title = `${desc('국내', kr)}\n${desc('미국', us)}\n시세 스트림: ${m.stream === 'live' ? '연결됨' : '재연결 중'}`;
  }
  el.title = title;

  const b = $('#banner');
  if (m.error) {
    const hint = /ip-not-allowed|403/.test(m.error.message)
      ? '<br>토스증권 WTS → 설정 → Open API → <b>허용 IP 관리</b>에 이 맥의 공인 IP를 등록하세요.'
      : /invalid-client|401|token/.test(m.error.message) ? '<br>.env 의 TOSS_CLIENT_ID / TOSS_CLIENT_SECRET 을 확인하세요.' : '';
    b.innerHTML = `<b>토스 API 오류</b> (${esc(m.error.where)}): ${esc(m.error.message)}${hint}`;
    b.hidden = false;
  } else b.hidden = true;
}

// ---------------- detail sheet ----------------
function openDetail(symbol) {
  S.detail = { symbol, iv: localStorage.getItem('chartIv') || '1d' };
  const bg = $('#sheet-bg'), sh = $('#sheet');
  bg.hidden = sh.hidden = false;
  void sh.offsetWidth; // 강제 reflow 후 트랜지션 시작
  bg.classList.add('show'); sh.classList.add('show');
  renderDetail();
}
function closeDetail() {
  S.detail = null;
  chart = null;
  clearTimeout(resyncTimer);
  const bg = $('#sheet-bg'), sh = $('#sheet');
  bg.classList.remove('show'); sh.classList.remove('show');
  setTimeout(() => { if (!S.detail) bg.hidden = sh.hidden = true; }, 200);
}

function renderDetail() {
  const { symbol, iv } = S.detail;
  const q = S.quotes.get(symbol);
  const h = holdMap().get(symbol);
  const inWatch = S.watchlist.includes(symbol);
  const IVS = [['1m', '1분'], ['3m', '3분'], ['15m', '15분'], ['1d', '일'], ['1w', '주'], ['1M', '월']];
  const holdInfo = h && S.tab === 'asset'
    ? `<div><label>보유 수량</label><div class="v num">${krw.format(h.quantity)}주</div></div>
       <div><label>평균 단가</label><div class="v num">${fmtPrice(h.avgPrice, h.currency)}</div></div>
       <div><label>수익률</label><div class="v num ${dir(h.profitRate)}">${fmtPct(h.profitRate * 100)} <span class="muted">(${fmtSigned(h.profit, h.currency)})</span></div></div>`
    : '';
  $('#sheet').innerHTML = `
    <div class="sh-top">
      <div style="flex:1;min-width:0">
        <div class="sh-name">${esc(q.name)}</div>
        <div class="sh-sub">${esc(q.symbol)} · ${esc(marketLabel(q))}${q.englishName ? ' · ' + esc(q.englishName) : ''}</div>
      </div>
      <button class="icon-btn" id="sh-close" aria-label="닫기"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div id="sh-head"></div>
    <div class="ranges">${IVS.map(([k, label], i) => `${i === 3 ? '<span class="rg-sep"></span>' : ''}<button data-iv="${k}" class="${k === iv ? 'on' : ''}">${label}</button>`).join('')}</div>
    <div class="chart" id="chart"><div class="loading">불러오는 중…</div></div>
    <div class="info" id="sh-info">
      <div><label>전일 종가</label><div class="v num">${fmtPrice(q.prevClose, q.currency)}</div></div>
      <div><label id="hl-label">표시 구간 고가 / 저가</label><div class="v num" id="hl">—</div></div>
      <div><label>시장</label><div class="v">${esc(marketLabel(q))}</div></div>
      ${holdInfo}
    </div>
    <div class="tag-edit" id="tag-edit"></div>
    <div class="sh-actions">
      ${inWatch && isGuest() ? (canEditSym(symbol) ? '<div class="spacer"></div><button class="btn danger" data-act="remove">관심종목 삭제</button>' : '') : inWatch
        ? `<button class="btn" data-act="up">▲ 위로</button><button class="btn" data-act="down">▼ 아래로</button><div class="spacer"></div><button class="btn danger" data-act="remove">관심종목 삭제</button>`
        : `<div class="spacer"></div><button class="btn primary" data-act="add">관심종목 추가</button>`}
    </div>`;
  renderDetailHead();
  renderTagEditor();
  loadChart();
}

function renderTagEditor() {
  const el = $('#tag-edit');
  if (!el || !S.detail) return;
  const sym = S.detail.symbol, mine = rankSort(S.tags[sym] || []), room = canEditSym(sym) && (!isGuest() || S.watchlist.includes(sym)) ? tagRoom(sym) : 0, auto = hasAutoUS(sym);
  const all = [...new Set(Object.values(S.tags).flat())].filter((t) => !mine.includes(t)).sort((a, b) => a.localeCompare(b, 'ko'));
  const typed = $('#tag-input')?.value || '';
  if (!room && !mine.length && !auto) { el.innerHTML = ''; return; }
  el.innerHTML = `<label>태그</label>
    <div class="te-box">
      ${auto ? '<span class="tg big auto" title="미국 종목 자동 태그">#US</span>' : ''}
      ${mine.map((t) => `<span class="tg big">#${esc(t)}${room ? `<button data-untag="${esc(t)}" aria-label="${esc(t)} 삭제">×</button>` : ''}</span>`).join('')}
      ${mine.length < room ? `<input id="tag-input" placeholder="${mine.length || auto ? `추가 (${mine.length + (auto ? 1 : 0)}/3)` : '태그 입력 후 Enter · 최대 3개'}" maxlength="20" autocomplete="off">` : ''}
    </div>
    ${room && mine.length > room ? `<div class="te-over">태그는 #US 포함 3개까지 보여요. 하나를 지워주세요.</div>` : ''}
    ${all.length && mine.length < room ? `<div class="te-suggest">${all.slice(0, 12).map((t) => `<button class="tg" data-addtag="${esc(t)}">+ ${esc(t)}</button>`).join('')}</div>` : ''}`;
  const inp = $('#tag-input');
  if (inp) { inp.value = typed; }
}
async function saveTags(symbol, tags) {
  try { await api('/api/tags', { method: 'POST', body: { symbol, tags } }); }
  catch (e) { alert(e.message); }
}

function renderDetailHead() {
  const q = S.quotes.get(S.detail.symbol);
  const el = $('#sh-head');
  if (!q || !el) return;
  const d = dir(q.changePct);
  el.innerHTML = `<div class="sh-price num">${fmtPrice(mainPrice(q), q.currency)}</div>
    <div class="sh-chg num ${d}">${fmtSigned(q.change, q.currency)} (${fmtPct(q.changePct)})</div>
    ${q.ext ? `<div class="sh-ext num">${esc(extPx(q))} <span class="${dir(q.ext.pct)}">(${esc(extPct(q))})</span></div>` : ''}`;
}

// ---------------- candle chart ----------------
let chartReq = 0, chart = null; // chart = { data, view, iv, symbol, hover }
const UP = 'var(--up)', DOWN = 'var(--down)';
// 현재 '토스 영업일' (서버 tradeDay 와 같은 규칙). 미국은 데이마켓부터 다음날 애프터마켓까지가 하루
const kstDate = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
function todayIn(country, ts = Date.now()) {
  let best = null;
  for (const x of S.meta.sessions || []) if (x.country === country && x.start <= ts && (!best || x.start > best.start)) best = x;
  if (best) return best.day;
  return country === 'US' ? kstDate(ts - 10 * 3600_000) : kstDate(ts);
}

async function loadChart() {
  const { symbol, iv } = S.detail;
  const id = ++chartReq;
  let data;
  try { data = await api(`/api/chart?symbol=${encodeURIComponent(symbol)}&iv=${iv}`); }
  catch { data = { points: [] }; }
  if (id !== chartReq || !S.detail) return;
  chart = { data, iv, symbol, hover: false, dirty: false };
  drawCandles();
  scheduleResync();
}

const IV_LABEL = { '1m': '1분봉', '3m': '3분봉', '15m': '15분봉', '1d': '일봉', '1w': '주봉', '1M': '월봉' };
const isMin = (iv) => iv.endsWith('m');
const kst = (t, o) => new Date(t).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', hour12: false, ...o });

function drawCandles() {
  const box = $('#chart');
  if (!box || !chart) return;
  const q = S.quotes.get(chart.symbol);
  const { data, iv } = chart;
  if (!data.points?.length) { box.innerHTML = '<div class="loading">차트 데이터가 없어요</div>'; $('#hl').textContent = '—'; return; }
  const W = box.clientWidth || 600, H = box.clientHeight || 260;
  const axisW = 58, plotW = W - axisW, axisH = 18;
  const priceTop = 10, priceBot = Math.round((H - axisH) * 0.78), volTop = priceBot + 10, volBot = H - axisH;
  // 화면 폭에 맞는 개수만 (봉당 최소 5px)
  const pts = data.points.slice(-Math.max(20, Math.floor(plotW / 5)));
  chart.view = pts;
  const n = pts.length, step = plotW / n, bw = Math.max(1, Math.min(14, step * 0.68));
  let lo = Math.min(...pts.map((p) => p.l)), hi = Math.max(...pts.map((p) => p.h));
  const padY = (hi - lo) * 0.06 || hi * 0.01 || 1; lo -= padY; hi += padY;
  const y = (v) => priceTop + (1 - (v - lo) / (hi - lo)) * (priceBot - priceTop);
  const vmax = Math.max(...pts.map((p) => p.v), 1);
  const vy = (v) => volBot - (v / vmax) * (volBot - volTop);
  const x = (i) => (i + 0.5) * step;
  const col = (p) => (p.c >= p.o ? UP : DOWN);

  let grid = '';
  for (let i = 0; i <= 3; i++) {
    const v = lo + padY + ((hi - lo - 2 * padY) * i) / 3, yy = y(v).toFixed(1);
    grid += `<line x1="0" x2="${plotW}" y1="${yy}" y2="${yy}" style="stroke:var(--grid)"/><text x="${plotW + 6}" y="${(+yy + 4).toFixed(1)}" class="ax">${esc(fmtAxis(v, q?.currency))}</text>`;
  }
  // 시간축 라벨: 분봉은 시:분 (날짜가 바뀌는 봉은 월/일), 일·주봉은 월/일, 월봉은 연.월
  const multiDay = isMin(iv) && pts[0].d !== pts.at(-1).d;
  const fmtX = (p, i) => {
    if (isMin(iv)) return multiDay && (i === 0 || pts[i - 1]?.d !== p.d) ? kst(p.t, { month: 'numeric', day: 'numeric' }).replace(/\s/g, '') : kst(p.t, { hour: '2-digit', minute: '2-digit' });
    const [yy, mm, dd] = p.t.split('-');
    return iv === '1M' ? `${yy.slice(2)}.${mm}` : iv === '1w' && pts[0].t.slice(0, 4) !== p.t.slice(0, 4) ? `${yy.slice(2)}.${mm}` : `${+mm}/${+dd}`;
  };
  const labelAt = [0, Math.floor(n / 3), Math.floor((2 * n) / 3), n - 1].filter((v, i, a) => a.indexOf(v) === i);
  const xl = labelAt.map((i) => `<text x="${Math.min(Math.max(x(i), 20), plotW - 20).toFixed(1)}" y="${H - 4}" class="ax" text-anchor="middle">${esc(fmtX(pts[i], i))}</text>`).join('');
  // 분봉에서 영업일이 바뀌는 지점에 세로 구분선
  let daySep = '';
  if (multiDay) pts.forEach((p, i) => { if (i && pts[i - 1].d !== p.d) daySep += `<line x1="${(i * step).toFixed(1)}" x2="${(i * step).toFixed(1)}" y1="0" y2="${volBot}" style="stroke:var(--grid-2)" stroke-dasharray="2 3"/>`; });

  let bodies = '', vols = '';
  pts.forEach((p, i) => {
    const c = col(p), xx = x(i);
    const top = y(Math.max(p.o, p.c)), bot = y(Math.min(p.o, p.c));
    bodies += `<line x1="${xx.toFixed(1)}" x2="${xx.toFixed(1)}" y1="${y(p.h).toFixed(1)}" y2="${y(p.l).toFixed(1)}" stroke="${c}" stroke-width="1"/>`
      + `<rect x="${(xx - bw / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, bot - top).toFixed(1)}" fill="${c}"/>`;
    vols += `<rect x="${(xx - bw / 2).toFixed(1)}" y="${vy(p.v).toFixed(1)}" width="${bw.toFixed(1)}" height="${(volBot - vy(p.v)).toFixed(1)}" fill="${c}" opacity="0.45"/>`;
  });
  const last = pts.at(-1), lastY = y(last.c).toFixed(1), lastC = col(last);
  const lastTag = `<line x1="0" x2="${plotW}" y1="${lastY}" y2="${lastY}" stroke="${lastC}" stroke-opacity="0.5" stroke-dasharray="1 3"/><rect x="${plotW + 1}" y="${+lastY - 9}" width="${axisW - 2}" height="18" rx="4" fill="${lastC}"/><text x="${plotW + 6}" y="${+lastY + 4}" class="ax last">${esc(fmtAxis(last.c, q?.currency))}</text>`;

  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
    ${grid}<line x1="0" x2="${plotW}" y1="${volTop - 5}" y2="${volTop - 5}" style="stroke:var(--grid)"/>
    ${daySep}${vols}${bodies}${lastTag}${xl}
    <g id="xh" visibility="hidden"><line id="xh-v" y1="0" y2="${volBot}" style="stroke:var(--cross)" stroke-dasharray="2 3"/><line id="xh-h" x1="0" x2="${plotW}" style="stroke:var(--cross)" stroke-dasharray="2 3"/></g>
  </svg><div class="tip num" id="tip" hidden></div><div class="unit">${IV_LABEL[iv]}</div>`;

  const hiV = Math.max(...pts.map((p) => p.h)), loV = Math.min(...pts.map((p) => p.l));
  $('#hl').textContent = `${fmtPrice(hiV, q?.currency)} / ${fmtPrice(loV, q?.currency)}`;

  const svg = $('svg', box), tip = $('#tip'), xh = $('#xh', box);
  const when = (p) => isMin(iv) ? kst(p.t, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : iv === '1w' ? `${p.t} 주` : iv === '1M' ? p.t.replace('-', '년 ') + '월' : p.t;
  const show = (ev) => {
    const r = svg.getBoundingClientRect();
    const px = ((ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left) * (W / r.width);
    const i = Math.max(0, Math.min(n - 1, Math.floor(px / step)));
    const p = pts[i], prev = i ? pts[i - 1].c : p.o;
    chart.hover = true;
    xh.setAttribute('visibility', 'visible');
    $('#xh-v', box).setAttribute('x1', x(i)); $('#xh-v', box).setAttribute('x2', x(i));
    $('#xh-h', box).setAttribute('y1', y(p.c)); $('#xh-h', box).setAttribute('y2', y(p.c));
    const f = (v) => fmtPrice(v, q?.currency);
    tip.innerHTML = `<div class="tip-t">${esc(when(p))} <span class="${dir(p.c - prev)}">${fmtPct((p.c / prev - 1) * 100)}</span></div>
      <div class="tip-g"><span>시</span>${f(p.o)}<span>고</span><b class="up">${f(p.h)}</b><span>저</span><b class="down">${f(p.l)}</b><span>종</span><b>${f(p.c)}</b><span>량</span>${fmtVol(p.v)}</div>`;
    tip.hidden = false;
    const left = (x(i) / W) * r.width;
    tip.style.left = left < r.width / 2 ? `${left + 12}px` : `${left - 12 - tip.offsetWidth}px`;
  };
  const hide = () => {
    chart.hover = false; tip.hidden = true; xh.setAttribute('visibility', 'hidden');
    if (chart.dirty) { chart.dirty = false; drawCandles(); }
  };
  svg.addEventListener('pointermove', show);
  svg.addEventListener('pointerdown', show);
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('touchend', () => setTimeout(hide, 1500));
}

function fmtAxis(v, cur) {
  if (cur === 'USD') return v >= 1000 ? Math.round(v).toLocaleString('en-US') : v.toFixed(2);
  return krw.format(Math.round(v));
}
function fmtVol(v) {
  if (v >= 1e8) return (v / 1e8).toFixed(1) + '억';
  if (v >= 1e4) return krw.format(Math.round(v / 1e4)) + '만';
  return krw.format(v);
}

// 실시간 체결로 마지막 봉 갱신. 새 구간(분봉 시간·새 영업일·새 주/월)이 시작되면 새 봉 추가. 그리기는 1초에 한 번
let liveTimer = null;
const mondayOf = (d) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return x.toISOString().slice(0, 10); };
function liveCandle(q) {
  if (!chart || chart.symbol !== q.symbol || q.price == null || !chart.data.points?.length) return;
  const { iv, data } = chart, pts = data.points, last = pts.at(-1), p = q.price, now = q.ts || Date.now();
  if (q.ext && q.country === 'US' && !isMin(iv)) return; // 미국 장 밖 체결은 정규장 일·주·월봉에 넣지 않음 (한국 일봉은 넥스트 포함)
  const day = todayIn(data.country, now);
  let k, t;
  if (isMin(iv)) { k = Math.floor(now / data.bucketMs) * data.bucketMs; t = new Date(k).toISOString(); }
  else if (iv === '1d') { k = t = day; }
  else if (iv === '1w') { k = t = mondayOf(day); }
  else { k = t = day.slice(0, 7); }
  const tv = q.tv || 0; // 직전 틱 이후 체결 수량 (서버가 합산해서 보냄)
  if (k === last.k) { last.c = p; last.h = Math.max(last.h, p); last.l = Math.min(last.l, p); last.d = day; last.v += tv; }
  else if (k > last.k) pts.push({ k, t, d: day, o: p, h: p, l: p, c: p, v: tv });
  else return;
  if (liveTimer) return;
  liveTimer = setTimeout(() => { liveTimer = null; if (!chart) return; if (chart.hover) chart.dirty = true; else drawCandles(); }, 1000);
}

// 차트를 띄워둔 동안 토스 공식 봉으로 주기적 재동기화 (실시간 수신 누락·거래량 오차 보정)
// 분봉: 매 분 3초 (막 끝난 봉이 확정된 뒤), 일·주·월봉: 5분마다
let resyncTimer = null;
function scheduleResync() {
  clearTimeout(resyncTimer);
  if (!chart) return;
  const now = Date.now();
  const wait = isMin(chart.iv) ? Math.ceil((now + 1) / 60_000) * 60_000 + 3_000 - now : 5 * 60_000;
  resyncTimer = setTimeout(resyncChart, wait);
}
async function resyncChart() {
  if (!chart || !S.detail) return;
  if (document.hidden) return scheduleResync();
  const { symbol, iv } = chart, id = chartReq;
  let data;
  try { data = await api(`/api/chart?symbol=${encodeURIComponent(symbol)}&iv=${iv}`); }
  catch { return scheduleResync(); }
  if (!chart || chart.symbol !== symbol || chart.iv !== iv || id !== chartReq || !data.points?.length) return scheduleResync();
  // 서버 응답에 아직 없는 진행 중인 봉(실시간으로 만든 것)은 이어 붙여 유지
  const lastK = data.points.at(-1).k;
  data.points = data.points.concat(chart.data.points.filter((p) => p.k > lastK));
  chart.data = data;
  if (chart.hover) chart.dirty = true; else drawCandles();
  scheduleResync();
}


// ---------------- search ----------------
let searchTimer, results = [], sel = -1;
async function doSearch() {
  const q = $('#q').value.trim();
  const box = $('#results');
  if (!q) { box.hidden = true; return; }
  try { results = await api('/api/search?q=' + encodeURIComponent(q)); } catch { results = []; }
  sel = results.length ? 0 : -1;
  const codeLike = /^[A-Za-z0-9.\-]{1,12}$/.test(q);
  let html = results.map((r, i) => {
    const has = S.watchlist.includes(r.symbol);
    return `<button data-add="${esc(r.symbol)}" class="${i === sel ? 'sel' : ''}"><span class="r-name">${esc(r.name)}</span><span class="r-meta">${esc(r.symbol)} · ${esc((r.market || '').replace('_ETC', ''))}</span>${has ? '<span class="r-in">추가됨</span>' : '<span class="r-add">+ 추가</span>'}</button>`;
  }).join('');
  if (!results.length) {
    html = S.meta.masterSize
      ? `<div class="empty">검색 결과가 없어요</div>`
      : `<div class="empty">종목 목록을 아직 불러오는 중이에요.</div>`;
    if (codeLike) html += `<button data-add="${esc(q)}"><span class="r-name">코드로 추가: ${esc(q.toUpperCase())}</span><span class="r-add">+ 추가</span></button>`;
  }
  box.innerHTML = html;
  box.hidden = false;
}
async function addWatch(symbol) {
  try {
    await api('/api/watchlist', { method: 'POST', body: { symbol } });
    $('#q').value = '';
    $('#results').hidden = true;
    if (S.tab !== 'watch') S.tab = 'watch';
    render();
  } catch (e) { alert(e.message); }
}

// ---------------- api / stream ----------------
async function api(url, { method = 'GET', body } = {}) {
  const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401) { location.replace('/login.html'); throw new Error('unauthorized'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

let sseOk = false, es;
function applyQuote(q) {
  const cur = S.quotes.get(q.symbol);
  S.quotes.set(q.symbol, cur ? Object.assign(cur, q) : q);
}
let pageBuild = null;
function connect() {
  es?.close();
  es = new EventSource('/api/stream');
  // 서버의 화면 버전이 이 페이지와 다르면(업데이트 후 재시작) 새로고침
  es.addEventListener('build', (e) => {
    const b = JSON.parse(e.data);
    if (pageBuild && b !== pageBuild && !reader && !S.detail) location.reload();
    pageBuild = b;
  });
  es.addEventListener('snapshot', (e) => {
    const d = JSON.parse(e.data);
    for (const q of d.quotes) applyQuote(q);
    S.holdings = d.holdings; S.watchlist = d.watchlist; S.layout = d.layout || d.watchlist; S.meta = d.meta; S.tags = d.tags || {}; S.tagOrder = d.tagOrder || []; S.me = d.me || { role: 'owner' }; S.cash = d.cash || null;
    sseOk = true;
    render(); renderStatus();
    if (S.detail && !S.quotes.has(S.detail.symbol)) closeDetail();
    else if (S.detail) renderDetail();
  });
  // 시황: 새 요약이 생기면 서버가 바로 밀어준다
  es.addEventListener('news', (e) => { applyNews(JSON.parse(e.data)); });
  es.addEventListener('reads', (e) => { S.news.reads = new Set(JSON.parse(e.data)); updateUnread(); });
  es.addEventListener('hidden', (e) => { S.news.hidden = new Set(JSON.parse(e.data)); refreshHidden(); });
  es.addEventListener('stars', (e) => { S.news.stars = new Set(JSON.parse(e.data)); refreshStars(); });
  es.addEventListener('ticks', (e) => {
    for (const q of JSON.parse(e.data)) {
      const prevPC = S.quotes.get(q.symbol)?.prevClose;
      applyQuote(q);
      const cur = S.quotes.get(q.symbol);
      patchRow(cur);
      if (S.tab === 'asset') patchAssetRow(q.symbol);
    }
  });

  es.addEventListener('holdings', (e) => {
    const before = S.holdings.items.map((h) => h.symbol + h.quantity).join();
    S.holdings = JSON.parse(e.data);
    if (before !== S.holdings.items.map((h) => h.symbol + h.quantity).join()) render();
    else { renderSummary(); if (S.tab === 'asset') render(); }
  });
  es.addEventListener('trade', (e) => { S.trade = JSON.parse(e.data); renderTrade(); });
  es.addEventListener('assets', (e) => { S.assets = JSON.parse(e.data); renderAssets(); });
  es.addEventListener('trade-notify', (e) => trToast(JSON.parse(e.data)));
  es.addEventListener('cash', (e) => { S.cash = JSON.parse(e.data); });
  es.addEventListener('meta', (e) => { S.meta = JSON.parse(e.data); renderStatus(); });
  es.addEventListener('tags', (e) => {
    const t = JSON.parse(e.data);
    S.tags = t.tags || {}; S.tagOrder = t.order || [];
    render();
    if (S.detail) { const focused = document.activeElement?.id === 'tag-input'; renderTagEditor(); if (focused) $('#tag-input')?.focus(); }
  });
  es.onopen = () => { sseOk = true; renderStatus(); };
  es.onerror = async () => {
    sseOk = false; renderStatus();
    // 세션 만료 확인
    try { const r = await fetch('/api/state', { method: 'GET' }); if (r.status === 401) location.replace('/login.html'); } catch {}
  };
}


// ---------------- events ----------------
$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  S.tab = b.dataset.tab; S.news.on = false; render();
});
$('#news-btn').addEventListener('click', () => {
  // 시황 ↔ 관심종목 전환 (다른 탭에 있었으면 시황으로)
  S.news.on = !(S.news.on && S.tab === 'watch');
  S.tab = 'watch';
  if (S.news.on) loadNews();
  render();
  scrollTo({ top: 0 });
});
$('#lists').addEventListener('click', (e) => {
  const tg = e.target.closest('[data-tag]');
  if (tg) { e.stopPropagation(); return setTagFilter(tg.dataset.tag); }
  if (e.target.closest('[data-clear-tag]')) return setTagFilter(null);
  if (e.target.closest('[data-grip]') || Date.now() < suppressClickUntil) return;
  const rn = e.target.closest('[data-tm-rename]'), del = e.target.closest('[data-tm-del]');
  if (rn) return renameTag(rn.dataset.tmRename);
  if (del) return deleteTag(del.dataset.tmDel);
  if (e.target.closest('[data-add-div]')) return addDivider();
  const dv = e.target.closest('.drow');
  if (dv) return editDivider(dv.dataset.div);
  const sb = e.target.closest('[data-star]');
  if (sb) return toggleStar(sb.dataset.star);
  const hb = e.target.closest('[data-hide]');
  if (hb) return hideNews(hb.dataset.hide);
  if (e.target.closest('[data-news-clear]')) { $('#q').value = ''; return newsSearch(); }
  const nc = e.target.closest('[data-news-ch]');
  if (nc) { if (S.news.q) { S.news.q = ''; S.news.hits = null; $('#q').value = ''; } S.news.channel = nc.dataset.newsCh || null; render(); return scrollTo({ top: 0 }); }
  const na = e.target.closest('[data-news]');
  if (na) return openReader(na.dataset.news);
  const r = e.target.closest('.row, .arow');
  if (r) openDetail(r.dataset.sym);
});

async function addDivider() {
  const name = prompt('구분선 이름 (예: ETF, 반도체)');
  if (name == null || !name.trim()) return;
  try { await api('/api/divider', { method: 'POST', body: { name } }); }
  catch (err) { alert(err.message); }
}
async function editDivider(id) {
  if (isGuest()) return;
  const d = S.layout.find((x) => typeof x !== 'string' && x.div === id);
  if (!d) return;
  const name = prompt('구분선 이름 바꾸기 (비우면 삭제)', d.name);
  if (name == null || name.trim() === d.name) return;
  try {
    if (!name.trim()) {
      if (!confirm(`'${d.name}' 구분선을 지울까요? 종목은 그대로 남아요.`)) return;
      await api('/api/divider?id=' + encodeURIComponent(id), { method: 'DELETE' });
    } else await api('/api/divider', { method: 'POST', body: { id, name } });
  } catch (err) { alert(err.message); }
}

// ---------------- 드래그로 관심종목 순서 변경 ----------------
let drag = null, suppressClickUntil = 0;
// 태그 탭은 손잡이(≡)로, 관심 탭은 종목·구분선을 길게 눌러서 드래그
const LONG_PRESS_MS = 380;
let press = null;
$('#lists').addEventListener('pointerdown', (e) => {
  if (drag || (e.pointerType === 'mouse' && e.button !== 0)) return;
  const grip = e.target.closest('[data-grip]');
  if (grip) { e.preventDefault(); return startDrag(grip.closest('.trow'), e.pointerId, e.clientY, grip); }
  const row = e.target.closest('.row.lp, .drow.lp');
  if (!row || e.target.closest('[data-tag]')) return;
  cancelPress();
  press = { row, id: e.pointerId, x: e.clientX, y: e.clientY };
  press.timer = setTimeout(() => {
    const p = press; press = null;
    try { startDrag(p.row, p.id, p.y, p.row); } catch { return; }
    navigator.vibrate?.(12);
  }, LONG_PRESS_MS);
});
function cancelPress() { if (press) { clearTimeout(press.timer); press = null; } }
$('#lists').addEventListener('pointermove', (e) => {
  if (press && e.pointerId === press.id) {
    press.y2 = e.clientY;
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 8) cancelPress();
  }
});
for (const t of ['pointerup', 'pointercancel']) $('#lists').addEventListener(t, (e) => { if (press && e.pointerId === press.id) cancelPress(); });
// 드래그 중엔 화면 스크롤 막기 (iOS/안드로이드), 길게 누를 때 뜨는 메뉴도 막기
document.addEventListener('touchmove', (e) => { if (drag) e.preventDefault(); }, { passive: false });
$('#lists').addEventListener('contextmenu', (e) => { if (drag || press || e.target.closest('.row.lp, .drow.lp')) e.preventDefault(); });
function startDrag(row, pointerId, clientY, captureEl) {
  const sel = row.classList.contains('trow') ? '.trow' : '.row.lp, .drow.lp';
  const rows = [...row.parentElement.querySelectorAll(sel)];
  const sy = scrollY;
  captureEl.setPointerCapture(pointerId);
  drag = {
    row, rows, id: pointerId,
    from: rows.indexOf(row), to: rows.indexOf(row),
    startY: clientY + sy, lastClientY: clientY,
    mids: rows.map((r) => { const b = r.getBoundingClientRect(); return b.top + sy + b.height / 2; }),
    h: row.getBoundingClientRect().height,
  };
  row.classList.add('dragging');
  document.body.classList.add('reordering');
  drag.timer = setInterval(autoScroll, 16);
}
function dragMove(clientY) {
  const d = drag; d.lastClientY = clientY;
  const y = clientY + scrollY, dy = y - d.startY;
  d.row.style.transform = `translateY(${dy}px)`;
  const center = d.mids[d.from] + dy;
  let to = d.from;
  while (to < d.rows.length - 1 && center > d.mids[to + 1]) to++;
  while (to > 0 && center < d.mids[to - 1]) to--;
  d.to = to;
  d.rows.forEach((r, i) => {
    if (i === d.from) return;
    const shift = d.from < to && i > d.from && i <= to ? -d.h : d.from > to && i < d.from && i >= to ? d.h : 0;
    r.style.transform = shift ? `translateY(${shift}px)` : '';
  });
}
function autoScroll() {
  if (!drag) return;
  const y = drag.lastClientY, edge = 70;
  const v = y < edge ? -(edge - y) / 4 : y > innerHeight - edge ? (y - (innerHeight - edge)) / 4 : 0;
  if (v) { scrollBy(0, v); dragMove(y); }
}
$('#lists').addEventListener('pointermove', (e) => { if (drag && e.pointerId === drag.id) dragMove(e.clientY); });
async function dragEnd(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const d = drag;
  clearInterval(d.timer);
  d.rows.forEach((r) => { r.style.transform = ''; });
  d.row.classList.remove('dragging');
  document.body.classList.remove('reordering');
  drag = null;
  suppressClickUntil = Date.now() + 300;
  if (d.to !== d.from && d.row.classList.contains('trow')) {
    const tags = d.rows.map((r) => r.dataset.tagRow);
    const [m] = tags.splice(d.from, 1); tags.splice(d.to, 0, m);
    S.tagOrder = tags;
    render();
    try { await api('/api/tag-order', { method: 'POST', body: { order: tags } }); }
    catch (err) { alert(err.message); connect(); }
  } else if (d.to !== d.from) {
    // 화면에 보이는 종목·구분선끼리 바꾼 순서를 전체 목록의 같은 자리에 반영
    const vis = d.rows.map((r) => r.dataset.sym ?? 'div:' + r.dataset.div);
    const [m] = vis.splice(d.from, 1); vis.splice(d.to, 0, m);
    const set = new Set(vis); let k = 0;
    const next = S.layout.map(divKey).map((s) => (set.has(s) ? vis[k++] : s));
    const byKey = new Map(S.layout.map((x) => [divKey(x), x]));
    S.layout = next.map((key) => byKey.get(key));
    S.watchlist = S.layout.filter((x) => typeof x === 'string');
    render();
    try { await api('/api/watchlist', { method: 'POST', body: { order: next } }); }
    catch (err) { alert(err.message); connect(); }
  } else if (d.pendingRender) render();
}
$('#lists').addEventListener('pointerup', dragEnd);
$('#lists').addEventListener('pointercancel', dragEnd);
$('#sheet-bg').addEventListener('click', closeDetail);
$('#tagpanel').addEventListener('click', (e) => {
  const tg = e.target.closest('[data-tag]');
  if (tg) return setTagFilter(tg.dataset.tag);
  if (e.target.closest('[data-clear-tag]')) setTagFilter(null);
});
$('#sheet').addEventListener('click', async (e) => {
  if (e.target.closest('#sh-close')) return closeDetail();
  const un = e.target.closest('[data-untag]'), add = e.target.closest('[data-addtag]');
  if (un || add) {
    const sym = S.detail.symbol, cur = S.tags[sym] || [];
    if (add && cur.length >= tagRoom(sym)) return;
    return saveTags(sym, un ? cur.filter((t) => t !== un.dataset.untag) : [...cur, add.dataset.addtag]);
  }
  const rb = e.target.closest('[data-iv]');
  if (rb) {
    S.detail.iv = rb.dataset.iv; localStorage.setItem('chartIv', S.detail.iv);
    for (const b of document.querySelectorAll('.ranges button')) b.classList.toggle('on', b === rb);
    $('#chart').innerHTML = '<div class="loading">불러오는 중…</div>';
    return loadChart();
  }
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!act) return;
  const sym = S.detail.symbol;
  try {
    if (act === 'add') await api('/api/watchlist', { method: 'POST', body: { symbol: sym } });
    if (act === 'remove') { await api('/api/watchlist?symbol=' + encodeURIComponent(sym), { method: 'DELETE' }); }
    if (act === 'up' || act === 'down') await api('/api/watchlist', { method: 'POST', body: { symbol: sym, move: act === 'up' ? -1 : 1 } });
  } catch (err) { alert(err.message); }
});
$('#sheet').addEventListener('keydown', (e) => {
  if (e.target.id !== 'tag-input' || e.isComposing) return; // 한글 조합 중 Enter 무시
  const inp = e.target, sym = S.detail.symbol, cur = S.tags[sym] || [];
  if ((e.key === 'Enter' || e.key === ',') && inp.value.trim()) {
    e.preventDefault();
    const v = inp.value.replace(/[,#]/g, '').trim();
    inp.value = '';
    if (v && !cur.includes(v) && cur.length < tagRoom(sym)) saveTags(sym, [...cur, v]);
  } else if (e.key === 'Backspace' && !inp.value && cur.length) {
    saveTags(sym, cur.slice(0, -1));
  }
});
// 별표는 span 이라 키보드(Enter·Space)로도 누를 수 있게
document.addEventListener('keydown', (e) => {
  const sb = (e.key === 'Enter' || e.key === ' ') && e.target.closest?.('[data-star], [data-hide]');
  if (sb) { e.preventDefault(); e.stopPropagation(); sb.dataset.star ? toggleStar(sb.dataset.star) : hideNews(sb.dataset.hide); }
}, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (reader) return closeReader(); if (S.detail) closeDetail(); $('#results').hidden = true; } });

const newsMode = () => S.tab === 'watch' && S.news.on && S.news.enabled;
$('#q').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(newsMode() ? newsSearch : doSearch, newsMode() ? 250 : 180); });
$('#q').addEventListener('focus', () => { if (!newsMode() && $('#q').value.trim()) doSearch(); });
$('#q').addEventListener('keydown', (e) => {
  if (newsMode()) { if (e.key === 'Enter') { e.preventDefault(); clearTimeout(searchTimer); newsSearch(); $('#q').blur(); } return; }
  const btns = [...document.querySelectorAll('#results button')];
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length;
    btns.forEach((b, i) => b.classList.toggle('sel', i === sel));
  } else if (e.key === 'Enter' && btns[Math.max(0, sel)]) {
    e.preventDefault();
    addWatch(btns[Math.max(0, sel)].dataset.add);
  }
});
$('#results').addEventListener('click', (e) => { const b = e.target.closest('[data-add]'); if (b) addWatch(b.dataset.add); });
document.addEventListener('click', (e) => { if (!e.target.closest('.search')) $('#results').hidden = true; });
$('#logout').addEventListener('click', async () => { await fetch('/api/logout', { method: 'POST' }); location.replace('/login.html'); });

let lastW = innerWidth;
addEventListener('resize', () => {
  if (Math.abs(innerWidth - lastW) < 40) return;
  lastW = innerWidth;
  if (chart) drawCandles();
});
// 모바일에서 다시 열면 즉시 재연결
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (!es || es.readyState === 2) connect();
  if (chart) resyncChart();
  if (S.news.on) loadNews();
});

setInterval(() => { if (S.meta.sessions) renderStatus(); }, 10_000);
const clock = () => { $('#clock').textContent = new Date().toLocaleTimeString('en-GB', { hour12: false }); };
setInterval(clock, 1000); clock();
connect();
loadNews();
setInterval(() => { if (S.news.on && !document.hidden) loadNews(); }, 5 * 60_000);

async function renameTag(from) {
  const to = prompt(`'${from}' 태그의 새 이름 (같은 이름의 태그가 있으면 합쳐져요)`, from);
  if (to == null || !to.trim() || to.trim() === from) return;
  try {
    await api('/api/tag-rename', { method: 'POST', body: { from, to: to.trim() } });
    if (S.tagFilter === from) S.tagFilter = null;
  } catch (e) { alert(e.message); }
}
async function deleteTag(name) {
  if (!confirm(`'${name}' 태그를 모든 종목에서 삭제할까요?`)) return;
  try {
    await api('/api/tag?name=' + encodeURIComponent(name), { method: 'DELETE' });
    if (S.tagFilter === name) S.tagFilter = null;
  } catch (e) { alert(e.message); }
}

// ---------------- 시황 (유튜브 영상 요약) ----------------
const KST = (ms, withTime) => {
  const d = new Date(ms + 9 * 3600e3);
  const date = `${d.getUTCFullYear()}년 ${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일`;
  return withTime ? `${date} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}` : date;
};
function relTime(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return '방금';
  if (m < 60) return `${m}분 전`;
  if (m < 24 * 60) return `${Math.floor(m / 60)}시간 전`;
  if (m < 7 * 24 * 60) return `${Math.floor(m / 1440)}일 전`;
  return KST(ms);
}
const thumb = (id, q = 'mqdefault') => (id ? `https://i.ytimg.com/vi/${encodeURIComponent(id)}/${q}.jpg` : '');

async function loadNews() {
  try { applyNews(await api('/api/news'), true); }
  catch { /* 네트워크 오류는 다음 주기에 다시 */ }
}
// ---- 읽음 기록: 글을 열면 읽음. 시황 버튼에 안 읽은 글 수 표시 (계정별로 서버에 저장)
// 지운 요약을 뺀, 이 계정에 보이는 요약
const newsItems = () => S.news.items.filter((x) => !S.news.hidden.has(x.id));
const isUnread = (id) => !!S.news.reads && !S.news.reads.has(id);
function updateUnread() {
  const n = S.news.reads ? newsItems().filter((x) => !S.news.reads.has(x.id)).length : 0;
  const b = $('#news-btn');
  b.classList.toggle('unread', n > 0);
  b.dataset.count = n > 99 ? '99+' : String(n);
  b.setAttribute('aria-label', n ? `시황, 안 읽은 글 ${n}개` : '시황');
  for (const el of document.querySelectorAll('.nw-card[data-news]')) el.classList.toggle('unread', isUnread(el.dataset.news));
}
async function markRead(ids) {
  ids = ids.filter((id) => !S.news.reads?.has(id));
  if (!ids.length && S.news.reads) return;
  S.news.reads = new Set([...(S.news.reads || []), ...ids]);
  updateUnread();
  for (let i = 0; i < Math.max(ids.length, 1); i += 300) {
    try { await api('/api/news/read', { method: 'POST', body: { ids: ids.slice(i, i + 300) } }); } catch { /* 다음에 열 때 다시 */ }
  }
}
function applyNews(d, quiet) {
  const prevIds = new Set(S.news.items.map((x) => x.id));
  S.news.enabled = !!d.enabled;
  S.news.items = d.items || [];
  S.news.order = d.channels || [];
  S.news.chips = d.chips || null;
  S.news.chipWith = d.chipWith || {};
  if (Array.isArray(d.stars)) S.news.stars = new Set(d.stars);
  if (Array.isArray(d.hidden)) S.news.hidden = new Set(d.hidden);
  if (Array.isArray(d.reads)) S.news.reads = new Set(d.reads);
  else if ('reads' in d && !S.news.reads) {
    // 읽음 기록을 처음 시작할 때: 예전에 시황을 마지막으로 본 시점까지의 글은 읽은 것으로 친다
    const seen = +localStorage.getItem('newsSeen') || 0;
    markRead(S.news.items.filter((x) => x.arrived <= seen).map((x) => x.id));
  }
  const fresh = S.news.loaded && !quiet ? S.news.items.filter((x) => !prevIds.has(x.id)).map((x) => x.id) : [];
  S.news.fresh = new Set(fresh);
  S.news.loaded = Date.now();
  updateUnread();
  if (!S.news.enabled) S.news.on = false;
  if (sseOk || S.news.on) render(); // 첫 시세가 오기 전엔 빈 목록을 그리지 않는다
  else $('#news-btn').hidden = !S.news.enabled;
}

function newsChannels() {
  if (S.news.chips) return S.news.chips; // .env 의 YT_CHIPS 로 고른 칩만
  const order = [...(S.news.order || [])]; // .env 의 YT_CHANNELS 순서 먼저, 나머지는 최근 글 순
  for (const it of newsItems()) if (!order.includes(it.channel)) order.push(it.channel);
  return order;
}
function newsCard(it, snip) {
  const img = thumb(it.videoId);
  const hl = S.news.q ? markWords : esc;
  return `<button class="nw-card${S.news.fresh?.has(it.id) ? ' fresh' : ''}${isUnread(it.id) ? ' unread' : ''}" data-news="${esc(it.id)}">
    <div class="nw-thumb">${img ? `<img src="${img}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}</div>
    <div class="nw-txt">
      ${starBtn(it.id)}
      ${hideBtn(it.id)}
      <div class="nw-eyebrow"><b>${esc(it.channel)}</b><span>${esc(relTime(it.aired))}</span><span class="nw-date">${esc(KST(it.aired, true).replace(/^\d{4}년 /, ''))}</span></div>
      <div class="nw-title">${hl(it.title)}</div>
      ${snip ? `<div class="nw-one nw-snip">${hl(snip)}</div>` : it.oneLine ? `<div class="nw-one">${hl(it.oneLine)}</div>` : ''}
    </div>
  </button>`;
}
// ---- 별표: 다시 볼 요약 모아두기 (계정별로 서버에 저장, 다른 기기와 실시간 동기화)
const STAR_CH = '*star';
const STAR_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.8l2.8 5.8 6.3.9-4.6 4.4 1.1 6.3L12 17.2l-5.6 3 1.1-6.3-4.6-4.4 6.3-.9z"/></svg>';
function starBtn(id, cls = 'nw-star') {
  if (isGuest()) return '';
  const on = S.news.stars.has(id);
  return `<span class="${cls}${on ? ' on' : ''}" role="button" tabindex="0" data-star="${esc(id)}" aria-pressed="${on}" aria-label="${on ? '별표 해제' : '별표'}" title="${on ? '별표 해제' : '별표'}">${STAR_SVG}</span>`;
}
async function toggleStar(id) {
  const on = !S.news.stars.has(id);
  on ? S.news.stars.add(id) : S.news.stars.delete(id);
  refreshStars();
  try { await api('/api/news/star', { method: 'POST', body: { id, on } }); }
  catch (err) { on ? S.news.stars.delete(id) : S.news.stars.add(id); refreshStars(); alert(err.message || '별표를 저장하지 못했어요'); }
}
// 목록 전체를 다시 그리지 않고 별 모양만 바꾼다 (별표 탭에서는 목록에서 빠져야 하니 다시 그림)
function refreshStars() {
  for (const el of document.querySelectorAll('[data-star]')) {
    const on = S.news.stars.has(el.dataset.star);
    el.classList.toggle('on', on);
    el.setAttribute('aria-pressed', on);
    el.setAttribute('aria-label', on ? '별표 해제' : '별표');
    el.title = on ? '별표 해제' : '별표';
  }
  if (S.news.on && S.news.channel === STAR_CH) render();
}
// ---- 지우기: 이 계정의 시황 목록에서만 숨긴다. 요약 파일(원본)은 그대로 두고, 바로 되돌릴 수 있다
const TRASH_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9.5 7V4.8h5V7M6.5 7l.9 12.2a1.5 1.5 0 0 0 1.5 1.3h6.2a1.5 1.5 0 0 0 1.5-1.3L17.5 7M10 11v6M14 11v6"/></svg>';
function hideBtn(id, cls = 'nw-hide') {
  if (isGuest()) return '';
  return `<span class="${cls}" role="button" tabindex="0" data-hide="${esc(id)}" aria-label="시황에서 지우기" title="시황에서 지우기">${TRASH_SVG}</span>`;
}
async function setHidden(id, on) {
  on ? S.news.hidden.add(id) : S.news.hidden.delete(id);
  refreshHidden();
  try { await api('/api/news/hide', { method: 'POST', body: { id, on } }); return true; }
  catch (err) { on ? S.news.hidden.delete(id) : S.news.hidden.add(id); refreshHidden(); alert(err.message || '저장하지 못했어요'); return false; }
}
async function hideNews(id) {
  if (reader?.id === id) closeReader();
  if (await setHidden(id, true)) undoToast('요약을 지웠어요', () => setHidden(id, false));
}
function refreshHidden() {
  if (reader && S.news.hidden.has(reader.id)) closeReader();
  updateUnread();
  if (S.news.on) render();
}
let toastTimer = 0;
function undoToast(msg, undo) {
  let t = $('#undo-toast');
  if (!t) { t = document.createElement('div'); t.id = 'undo-toast'; t.className = 'undo-toast'; t.setAttribute('role', 'status'); document.body.append(t); }
  t.innerHTML = `<span>${esc(msg)}</span><button type="button">되돌리기</button>`;
  t.querySelector('button').onclick = () => { clearTimeout(toastTimer); t.classList.remove('show'); undo(); };
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 5000);
}
// .env 의 YT_CHANNELS 에 있는 채널이면 그 채널만, 아니면(출연자 등) 채널이나 제목에 그 말이 있는 요약
const ETC_CH = '__etc'; // '기타' 칩: 어느 칩에도 들지 않는 요약
function chipMatch(chip) {
  if (chip === ETC_CH) { const m = newsChannels().map(chipMatch); return (x) => !m.some((f) => f(x)); }
  const known = !S.news.chips || (S.news.order || []).includes(chip);
  return (x) => x.channel === chip || S.news.chipWith?.[chip]?.includes(x.channel) || (!known && x.title.includes(chip));
}
// ---- 요약 검색: '전체' 목록(지운 글 제외)에서 제목·한 줄 요약·본문까지 찾는다
let newsSeq = 0;
async function newsSearch() {
  const q = $('#q').value.trim().slice(0, 100);
  const seq = ++newsSeq;
  if (!q) { S.news.q = ''; S.news.hits = null; render(); return; }
  try {
    const r = await api('/api/news/search?q=' + encodeURIComponent(q));
    if (seq !== newsSeq || !newsMode()) return;
    S.news.q = q;
    S.news.hits = new Map(r.map((x) => [x.id, x.snip]));
  } catch (err) { if (seq === newsSeq) alert(err.message || '검색하지 못했어요'); return; }
  render();
  scrollTo({ top: 0 });
}
// 검색어를 노란색으로 표시 (원문에서 나눈 뒤 조각마다 이스케이프)
function markWords(t) {
  const words = S.news.q.split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words.length) return esc(t);
  return String(t).split(new RegExp(`(${words.join('|')})`, 'gi')).map((x, i) => (i % 2 ? `<mark>${esc(x)}</mark>` : esc(x))).join('');
}
function newsHtml() {
  const chs = newsChannels();
  if (S.news.channel && S.news.channel !== STAR_CH && !(S.news.channel === ETC_CH && S.news.chips) && !chs.includes(S.news.channel)) S.news.channel = null;
  const searching = !!(S.news.q && S.news.hits);
  const cur = searching ? null : S.news.channel;
  const chips = `<div class="nw-chips">
    <button class="nw-chip${!cur ? ' on' : ''}" data-news-ch="">전체</button>
    ${chs.map((c) => `<button class="nw-chip${c === cur ? ' on' : ''}" data-news-ch="${esc(c)}">${esc(c)}</button>`).join('')}
    ${S.news.chips ? `<button class="nw-chip${cur === ETC_CH ? ' on' : ''}" data-news-ch="${ETC_CH}">기타</button>` : ''}
    ${isGuest() ? '' : `<button class="nw-chip nw-chip-star${cur === STAR_CH ? ' on' : ''}" data-news-ch="${STAR_CH}" aria-label="별표" title="별표">${STAR_SVG}</button>`}
  </div>`;
  if (!S.news.loaded) return chips + '<div class="section"><div class="empty-sec">불러오는 중…</div></div>';
  const items = newsItems();
  if (searching) {
    const found = items.filter((x) => S.news.hits.has(x.id));
    const head = `<div class="nw-found"><span>‘${esc(S.news.q)}’ 검색 결과 ${found.length}개</span><button data-news-clear>검색 지우기</button></div>`;
    if (!found.length) return chips + head + '<div class="section"><div class="empty-sec">맞는 요약이 없어요</div></div>';
    return chips + head + `<section class="section nw-sec"><div class="nw-list">${found.map((x) => newsCard(x, S.news.hits.get(x.id))).join('')}</div></section>`;
  }
  if (!items.length) return chips + '<div class="section"><div class="empty-sec">아직 요약된 영상이 없어요</div></div>';
  // 채널로 묶지 않고 최신 영상부터 한 줄씩
  const list = cur === STAR_CH ? items.filter((x) => S.news.stars.has(x.id))
    : cur ? items.filter(chipMatch(cur)) : !S.news.reads ? items : items.filter((x) => isUnread(x.id));
  // '전체'는 안 읽은 글만. 읽은 글은 칩마다 모두 남아 있다
  if (!cur && !list.length) return chips + `<div class="section"><div class="empty-sec">새 글을 모두 읽었어요</div></div>`;
  if (cur === ETC_CH && !list.length) return chips + '<div class="section"><div class="empty-sec">다른 채널의 요약이 없어요</div></div>';
  if (cur === STAR_CH && !list.length) return chips + '<div class="section"><div class="empty-sec">별표한 요약이 없어요<br><span class="nw-hint">다시 볼 글의 ☆를 눌러 모아두세요</span></div></div>';
  return chips + `<section class="section nw-sec"><div class="nw-list">${list.map((x) => newsCard(x)).join('')}</div></section>`;
}

// 요약 Markdown → HTML (제목·목록·굵게만). 먼저 이스케이프한 뒤 서식을 입힌다
function mdInline(t) {
  return esc(t).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');
}
function mdToHtml(md) {
  const out = [];
  const stack = []; // 열린 <ul> 들의 들여쓰기
  let para = [];
  const flushPara = () => { if (para.length) { out.push(`<p class="ar-p">${mdInline(para.join(' '))}</p>`); para = []; } };
  const closeLists = (to = -1) => { while (stack.length && stack[stack.length - 1] > to) { out.push('</li></ul>'); stack.pop(); } };
  for (const raw of md.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    const li = line.match(/^(\s*)[-*]\s+(.*)$/);
    const h = line.match(/^(#{2,4})\s+(.*)$/);
    if (!line.trim()) { flushPara(); continue; }
    if (h) {
      flushPara(); closeLists();
      out.push(h[1].length === 2 ? `<h2 class="ar-h2">${mdInline(h[2])}</h2>` : `<h3 class="ar-h3">${mdInline(h[2])}</h3>`);
    } else if (li) {
      flushPara();
      const ind = li[1].replace(/\t/g, '  ').length;
      const top = stack[stack.length - 1];
      if (!stack.length || ind > top) { out.push(`<ul class="ar-ul">`); stack.push(ind); }
      else { closeLists(ind); if (stack.length && stack[stack.length - 1] < ind) { out.push('<ul class="ar-ul">'); stack.push(ind); } else out.push('</li>'); }
      out.push(`<li>${mdInline(li[2])}`);
    } else {
      if (stack.length) { closeLists(); }
      para.push(line.trim());
    }
  }
  flushPara(); closeLists();
  return out.join('');
}

let reader = null; // { id }
let readerReturnY = 0; // 리더를 닫으면 돌아갈 목록 스크롤 위치
// replace: 리더 안에서 다른 글로 넘어갈 때 (뒤로가기 기록을 쌓지 않음)
async function openReader(id, replace) {
  const el = $('#reader');
  reader = { id };
  if (replace) history.replaceState({ reader: id }, '');
  else history.pushState({ reader: id }, '');
  if (!document.documentElement.classList.contains('reading')) readerReturnY = scrollY;
  el.innerHTML = readerShell('<div class="ar-loading">불러오는 중…</div>');
  el.hidden = false;
  document.documentElement.classList.add('reading');
  scrollTo(0, 0);
  $('meta[name="theme-color"]')?.setAttribute('content', document.documentElement.dataset.theme === 'light' ? '#ffffff' : '#0d0e12');
  requestAnimationFrame(() => el.classList.add('show'));
  try {
    const it = await api('/api/news/item?id=' + encodeURIComponent(id));
    if (reader?.id !== id) return;
    el.innerHTML = readerShell(articleHtml(it));
    markRead([id]);
    // 고화질 썸네일이 없는 영상은 기본 썸네일로
    const img = $('.ar-hero img', el);
    if (img) img.addEventListener('error', () => { img.src = thumb(it.videoId, 'hqdefault'); }, { once: true });
  } catch (e) {
    if (reader?.id === id) el.innerHTML = readerShell(`<div class="ar-loading">${esc(e.message || '불러오지 못했어요')}</div>`);
  }
}
function readerShell(inner) {
  return `<nav class="ar-nav"><div class="ar-nav-in">
      <button class="ar-back" data-reader-close aria-label="닫기"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>시황</button>
      <span class="ar-brand">Cash flow matters</span>
    </div></nav>
    <main class="ar-main">${inner}</main>`;
}
function articleHtml(it) {
  // 한 줄 요약은 부제로 쓰고 본문에서는 뺀다
  const body = it.body.replace(/^## 한 줄 요약\s*\n+[^\n]*\n*/m, '');
  const others = newsItems().filter((x) => x.channel === it.channel && x.id !== it.id).slice(0, 3);
  return `<article class="ar">
      <div class="ar-head">
        <div class="ar-eyebrow">${esc(it.channel)}</div>
        <div class="ar-date">${esc(KST(it.aired, true))}</div>
        <h1 class="ar-h1">${esc(it.title)}</h1>
        ${it.oneLine ? `<div class="ar-sub">${mdInline(it.oneLine)}</div>` : ''}
        <div class="ar-share">
          ${starBtn(it.id, 'ar-star')}
          ${hideBtn(it.id, 'ar-hide')}
          ${it.url ? `<a href="${esc(it.url)}" target="_blank" rel="noopener noreferrer" aria-label="YouTube에서 보기" title="YouTube에서 보기"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M23 7.2a3 3 0 0 0-2.1-2.1C19 4.6 12 4.6 12 4.6s-7 0-8.9.5A3 3 0 0 0 1 7.2 31 31 0 0 0 .6 12a31 31 0 0 0 .4 4.8 3 3 0 0 0 2.1 2.1c1.9.5 8.9.5 8.9.5s7 0 8.9-.5a3 3 0 0 0 2.1-2.1 31 31 0 0 0 .4-4.8 31 31 0 0 0-.4-4.8zM9.7 15.1V8.9l5.8 3.1-5.8 3.1z"/></svg></a>
          <button data-copy="${esc(it.url)}" aria-label="링크 복사" title="링크 복사"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg></button>` : ''}
        </div>
      </div>
      ${it.videoId ? `<figure class="ar-hero"><a href="${esc(it.url)}" target="_blank" rel="noopener noreferrer"><img src="${thumb(it.videoId, 'maxresdefault')}" alt="" referrerpolicy="no-referrer"><span class="ar-play"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></span></a>
        <figcaption>${esc(it.channel)} · ${esc(KST(it.aired, true))} 영상을 자막 기반으로 자동 요약했어요. 수치에 오류가 있을 수 있어요.</figcaption></figure>` : ''}
      <div class="ar-body">${mdToHtml(body)}</div>
      ${others.length ? `<section class="ar-more"><h2 class="ar-more-h">${esc(it.channel)}의 다른 요약</h2>
        ${others.map((x) => `<button class="ar-more-item" data-news="${esc(x.id)}">
          <div class="ar-more-img">${x.videoId ? `<img src="${thumb(x.videoId)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}</div>
          <div><div class="ar-more-date">${esc(KST(x.aired))}</div><div class="ar-more-t">${esc(x.title)}</div></div>
        </button>`).join('')}
      </section>` : ''}
    </article>`;
}
function closeReader(fromPop) {
  if (!reader) return;
  if (!fromPop && history.state?.reader) { history.back(); return; } // popstate 에서 마저 닫는다
  reader = null;
  const el = $('#reader');
  el.classList.remove('show');
  el.hidden = true;
  el.innerHTML = '';
  document.documentElement.classList.remove('reading');
  applyThemeColor();
  if (newsMode() && !S.news.channel && !S.news.q) render(); // 방금 읽은 글을 '전체'에서 뺀다
  scrollTo(0, readerReturnY);
}
addEventListener('popstate', (e) => {
  if (e.state?.reader) { if (!reader || reader.id !== e.state.reader) { history.back(); } return; }
  closeReader(true);
});
$('#reader').addEventListener('click', async (e) => {
  if (e.target.closest('[data-reader-close]')) return closeReader();
  const sb = e.target.closest('[data-star]');
  if (sb) return toggleStar(sb.dataset.star);
  const hb = e.target.closest('[data-hide]');
  if (hb) return hideNews(hb.dataset.hide);
  const cp = e.target.closest('[data-copy]');
  if (cp) {
    try { await navigator.clipboard.writeText(cp.dataset.copy); cp.classList.add('done'); setTimeout(() => cp.classList.remove('done'), 1200); }
    catch { prompt('링크', cp.dataset.copy); }
    return;
  }
  const more = e.target.closest('[data-news]');
  if (more) openReader(more.dataset.news, true);
});

// ---------------- 다크 / 라이트 모드 (KR·US 상태를 누르면 전환) ----------------
$('#status').addEventListener('click', () => {
  const light = document.documentElement.dataset.theme !== 'light';
  if (light) document.documentElement.dataset.theme = 'light';
  else delete document.documentElement.dataset.theme;
  localStorage.setItem('theme', light ? 'light' : 'dark');
  applyThemeColor();
});
