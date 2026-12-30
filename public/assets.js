'use strict';
// ---------------- 전체 자산 대시보드 (자산 탭, 주인 전용) ----------------
// 평가액 계산은 서버(lib/assets.mjs)가 하고, 여기서는 그리기와 입력만 한다. dlgHead·seg·opt 는 trade.js 에 있다.
const KINDS = { kr: '국내 주식', us: '해외 주식', cash: '현금', gold: '금', etc: '펀드·기타' };
const TYPES = [['stock', '주식'], ['cash', '현금'], ['fund', '펀드·기타'], ['gold', '실물 금'], ['vest', 'RSU 예정']];
const RANGES = [['30', '1개월'], ['90', '3개월'], ['365', '1년'], ['all', '전체']];
const pc1 = (v) => (v > 0 && v < 0.1 ? '0.1% 미만' : v.toFixed(1) + '%');
const man = (v) => (v == null ? '—' : fmtMoneyKr(v) + '원');
const manS = (v) => (v == null ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + fmtMoneyKr(Math.abs(v)) + '원');
const qtyK = (v) => Number(v).toLocaleString('ko-KR', { maximumFractionDigits: 4 });
const md = (ts) => { const d = new Date(ts); return `${d.getMonth() + 1}/${d.getDate()}`; };

let asHist = null, asRange = 'all', asHover = false, asDown = false, asHtml = '', asMovedOpen = false, asOpen = '', asDraft = null; // asDraft: 저장 전 토스뱅크 입력값
try { asRange = localStorage.getItem('asRange') || 'all'; } catch {}
const asBox = $('#alloc');

function renderAssets() {
  const v = S.assets;
  if (S.tab !== 'asset' || !v) { asBox.hidden = true; return; }
  asBox.hidden = false;
  if (asDown || asHover || document.activeElement?.id === 'as-bank') return; // 누르거나 그래프를 짚는 중에 다시 그리면 끊긴다
  if (!asHist) { asHist = {}; api('/api/assets/history').then((h) => { asHist = h; renderAssets(); }).catch(() => { asHist = null; }); }
  const sum = (f, g = (r) => r.value) => v.rows.filter(f).reduce((a, r) => a + (g(r) || 0), 0);
  const total = v.total, pct = (x) => (total ? (x / total) * 100 : 0);
  const day = sum((r) => r.day != null, (r) => r.day), known = (r) => r.cost != null && r.value != null;
  const cost = sum(known, (r) => r.cost), gain = sum(known) - cost;
  const kinds = Object.keys(KINDS).map((k) => [k, sum((r) => r.kind === k)]).filter(([, x]) => x > 0);
  const places = [...new Set(v.rows.map((r) => r.place))].map((p) => ({ p, rows: v.rows.filter((r) => r.place === p), v: sum((r) => r.place === p) }))
    .sort((a, b) => (b.p === '토스증권') - (a.p === '토스증권') || b.v - a.v);
  if (!isGuest() && !v.rows.some((r) => r.bank)) places.push({ p: '토스뱅크', rows: [], v: 0 });
  const toss = sum((r) => r.place === '토스증권'), left = sum((r) => r.move), goal = toss + left;
  const html = `
    <div class="as-hero"><label>전체 금융 자산</label><b>${v.ready ? krw.format(Math.round(total)) + '원' : '불러오는 중…'}</b>
      <div class="as-sub"><span>오늘 <em class="num ${dir(day)}">${manS(day)}</em></span>${cost ? `<span>평가손익 <em class="num ${dir(gain)}">${manS(gain)} (${fmtPct((gain / cost) * 100)})</em></span>` : ''}</div>
      ${v.missing.length ? `<div class="al-note">시세나 환율을 받지 못해 합계에서 빠졌어요: ${esc(v.missing.join(', '))}</div>` : ''}</div>
    ${reportHtml(v.report)}
    ${kinds.length ? `<h3>무엇으로 가지고 있나</h3>
    <div class="as-mix">${donut(kinds, total)}
    <div class="as-legend">${kinds.map(([k, x]) => `<div><i class="k-${k}"></i><span>${KINDS[k]}</span><b class="num">${pc1(pct(x))}</b><small class="num">${man(x)}</small></div>`).join('')}</div></div>` : ''}
    <div class="as-h"><h3>전체 자산 추이</h3><div class="tr-seg">${RANGES.map(([k, l]) => `<button data-as-range="${k}" class="${asRange === k ? 'on' : ''}" aria-pressed="${asRange === k}">${l}</button>`).join('')}</div></div>
    <div id="as-chart"></div>
    ${left > 0 ? `<h3>토스증권으로 모으기</h3>
    <div class="as-goal"><div class="as-meter" role="img" aria-label="${pc1((toss / goal) * 100)} 모음"><i style="width:${(toss / goal) * 100}%"></i></div>
      <div class="as-goalt"><span><b class="num">${pc1((toss / goal) * 100)}</b> 모았어요</span><span>남은 금액 <b class="num">${man(left)}</b></span></div>
</div>` : ''}
    <h3>어디에 있나</h3>
    <div class="as-cards">${places.map((x) => placeHtml(x, pct(x.v), Math.max(...places.map((y) => y.v)))).join('')}</div>
    ${v.pending.length ? `<h3>받을 예정 <small class="as-out">지금 주가 기준 · 합계에 넣지 않았어요</small></h3><div class="as-cards">${v.pending.map(vestHtml).join('')}</div>` : ''}
    ${isGuest() ? '' : '<button class="tr-add" data-as-new>+ 다른 곳의 자산 추가</button>'}
    ${v.moved.length ? `<details class="tr-log"${asMovedOpen ? ' open' : ''}><summary>토스증권으로 옮긴 기록 ${v.moved.length}</summary>${v.moved.map((m) => `<div class="tr-order">${esc(m.place)} · ${esc(m.name)}${m.qty ? ` ${qtyK(m.qty)}주` : ''} <span class="num">${man(m.value)}</span><div class="tr-osub">${esc(KST(m.at))}</div></div>`).join('')}</details>` : ''}`;
  if (html !== asHtml) {
    asHtml = html;
    asBox.innerHTML = html;
    $('.rp-more', asBox)?.addEventListener('toggle', (e) => { rpOpen = e.target.open; });
    $('.tr-log', asBox)?.addEventListener('toggle', (e) => { asMovedOpen = e.target.open; });
  }
  drawTrend();
}
// 원 차트: 12시부터 시계 방향. 조각이 좁으면(7% 미만) 숫자는 옆 목록에서만 보여준다
function donut(kinds, total) {
  const C = 110, R = 81, W = 50, LEN = 2 * Math.PI * R, gap = kinds.length > 1 ? 2 : 0;
  let at = 0;
  const parts = kinds.map(([k, x]) => {
    const f = x / total, mid = (at + f / 2) * 2 * Math.PI, off = at; at += f;
    return `<circle class="d-${k}" cx="${C}" cy="${C}" r="${R}" stroke-width="${W}" stroke-dasharray="${Math.max(f * LEN - gap, 1)} ${LEN}" stroke-dashoffset="${-off * LEN}" transform="rotate(-90 ${C} ${C})"><title>${KINDS[k]} ${pc1(f * 100)} · ${man(x)}</title></circle>`
      + (f >= 0.07 ? `<text class="t-${k}" x="${C + R * Math.sin(mid)}" y="${C - R * Math.cos(mid) + 5}" text-anchor="middle">${Math.round(f * 100)}%</text>` : '');
  }).join('');
  const st = kinds.filter(([k]) => k === 'kr' || k === 'us').reduce((a, [, x]) => a + x, 0);
  return `<svg class="as-donut" viewBox="0 0 220 220" role="img" aria-label="${kinds.map(([k, x]) => `${KINDS[k]} ${pc1((x / total) * 100)}`).join(', ')}">${parts}
    <text class="c1" x="${C}" y="${C - 8}" text-anchor="middle">주식 합계</text><text class="c2" x="${C}" y="${C + 17}" text-anchor="middle">${pc1((st / total) * 100)}</text></svg>`;
}
// 업체 표시: 대표 색 + 간단한 아이콘 (로고 파일은 쓰지 않는다). 모르는 곳은 첫 글자
const ICON = {
  chart: '<path d="M4 16l5-5 4 3 7-8M15 6h5v5"/>', bank: '<path d="M4 10l8-5 8 5M6 10v7M10 10v7M14 10v7M18 10v7M4 19h16"/>',
  gold: '<path d="M8 6h8l2 5H6zM3.5 13h7l1.5 5H2zM13.5 13h7l1.5 5H12z"/>',
};
const BRANDS = [['토스증권', '#0064ff', 'chart'], ['토스뱅크', '#3182f6', 'bank'], ['메리츠', '#e5321e', 'M'], ['키움', '#d3127c', 'K'], ['모건', '#0a2f6b', 'MS'],
  ['미래에셋', '#f58220', 'M'], ['삼성', '#1428a0', 'S'], ['한국투자', '#7a4b2a', 'K'], ['NH', '#00863d', 'NH'], ['KB', '#8a6d00', 'KB'], ['신한', '#0046ff', 'S'], ['카카오', '#8a7400', 'K']];
function badge(p, rows) {
  const [, c, t] = rows.length && rows.every((r) => r.kind === 'gold') ? [0, '#b8860b', 'gold'] : BRANDS.find(([n]) => p.includes(n)) || [0, '#6b6c78', p.slice(0, 1)];
  return `<span class="as-badge" style="background:${c}" aria-hidden="true">${ICON[t] ? `<svg viewBox="0 0 24 24">${ICON[t]}</svg>` : esc(t)}</span>`;
}
const cardHead = (p, rows) => `<span class="as-ch">${badge(p, rows)}<b>${esc(p)}</b></span>`;
// 막대 길이 = 가장 큰 곳과 비교한 금액, 막대 색 = 자산 종류 (원 차트와 같은 색)
function placeHtml({ p, rows, v }, share, max) {
  const open = asOpen === p, list = [...rows].sort((a, b) => (b.value || 0) - (a.value || 0)), show = list.length > 4 ? list.slice(0, 3) : list;
  const kinds = Object.keys(KINDS).map((k) => [k, rows.filter((r) => r.kind === k).reduce((a, r) => a + (r.value || 0), 0)]).filter(([, x]) => x > 0);
  const top = `${cardHead(p, rows)}<span class="as-cv"><b class="num">${man(v)}</b><small class="num">${pc1(share)}</small></span>
    <span class="as-cbar">${kinds.map(([k, x]) => `<i class="k-${k}" style="width:${max ? (x / max) * 100 : 0}%"></i>`).join('')}</span>`;
  if (open) return `<div class="as-card open"><button class="as-ctop" data-as-place="${esc(p)}" aria-expanded="true">${top}</button>${p === '토스뱅크' && !isGuest() ? bankForm(rows.find((r) => r.bank)) : ''}${list.filter((r) => !r.bank || isGuest()).map(assetItemHtml).join('')}${p === '토스증권' ? '<div class="al-note">자동으로 불러와요</div>' : ''}</div>`;
  return `<button class="as-card" data-as-place="${esc(p)}" aria-expanded="false">${top}
    ${show.map((r) => `<span class="as-li"><i class="k-${r.kind}"></i><span>${r.bank ? '잔액' : esc(r.name)}</span><em class="num">${r.value == null ? '—' : fmtMoneyKr(r.value)}</em></span>`).join('')}
    ${rows.length ? '' : '<span class="as-add">잔액 입력</span>'}${list.length > show.length ? `<span class="as-li more">외 ${list.length - show.length}개</span>` : ''}</button>`;
}
function bankForm(r) {
  const val = asDraft ?? (r ? krw.format(r.amount) : '');
  return `<form class="as-bank"><label for="as-bank">토스뱅크 잔액${r ? ` <small>${md(r.updatedAt)} 입력</small>` : ''}</label>
    <div><input id="as-bank" inputmode="numeric" autocomplete="off" enterkeyhint="done" placeholder="예: 34,000,000" value="${esc(val)}"><button type="submit">저장</button></div>
    <small id="as-bankh">${bankHint(val)}</small></form>`;
}
function bankHint(t) {
  const v = parseKrw(t);
  return v === '' ? '비우고 저장하면 잔액을 지워요' : Number.isNaN(v) ? '숫자로 입력해 주세요' : `${man(v)}`;
}
function vestHtml(r) {
  const when = r.days > 0 ? `${krw.format(r.days)}일 남음` : r.days === 0 ? '오늘이에요' : '날짜가 지났어요. 실제로 받은 수량을 주식에 더하고 지워 주세요';
  const tag = isGuest() ? 'div' : 'button';
  return `<${tag} class="as-card as-vest"${isGuest() ? '' : ` data-as-edit="${esc(r.id)}"`}>${cardHead(r.date.replaceAll('-', '.'), []).replace(/<span class="as-badge.*?<\/span>/, badge(r.place, []))}
    <span class="as-vq">세후 약 ${man(r.value)}</span><small>${esc(r.name)} ${qtyK(r.net)}주 (${qtyK(r.qty)}주 중)</small><small>${when}</small></${tag}>`;
}
function assetItemHtml(r) {
  const g = r.cost != null && r.value != null ? r.value - r.cost : null;
  const sub = r.type === 'stock' ? `${qtyK(r.qty)}주 · ${fmtPrice(r.price, r.cur)}${r.cur === 'KRW' ? '원' : ''}`
    : r.type === 'gold' ? `${qtyK(r.qty)}돈 · 1돈 약 ${r.price ? krw.format(Math.round(r.price / 100) * 100) + '원' : '—'}`
    : [r.cur === 'USD' ? fmtPrice(r.amount, 'USD') : '', r.updatedAt ? `${md(r.updatedAt)} 입력` : ''].filter(Boolean).join(' · ');
  const ro = r.auto || isGuest(), tag = ro ? 'div' : 'button';
  return `<${tag} class="as-row" ${ro ? '' : `data-as-edit="${esc(r.id)}"`}><i class="k-${r.kind}"></i><span class="as-n"><b>${esc(r.name)}</b><small>${esc(sub)}${r.note ? ` · ${esc(r.note)}` : ''}</small></span>
    <span class="as-v num"><b>${man(r.value)}</b>${g != null ? `<small class="${dir(g)}">${manS(g)} (${fmtPct((g / r.cost) * 100)})</small>` : ''}</span></${tag}>`;
}

// ---- 추이 그래프: 하루 한 점, 오늘 점은 지금 값 ----
function drawTrend() {
  const el = $('#as-chart'); if (!el) return;
  const h = { ...asHist }, today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  if (S.assets.ready && !S.assets.missing.length && S.assets.total) h[today] = { t: S.assets.total };
  let pts = Object.keys(h).sort().map((d) => ({ d, x: Date.parse(d), y: h[d].t }));
  if (asRange !== 'all') pts = pts.filter((p) => p.x >= Date.parse(today) - Number(asRange) * 86400e3);
  if (pts.length < 2) { el.innerHTML = '<div class="as-none">오늘부터 하루에 한 번씩 기록해요. 내일부터 그래프가 그려져요</div>'; return; }
  const W = el.clientWidth || 340, H = 170, L = 8, R = 56, T = 12, B = 22;
  const ys = pts.map((p) => p.y); let lo = Math.min(...ys), hi = Math.max(...ys);
  const pad = Math.max((hi - lo) * 0.12, hi * 0.005); lo = Math.max(0, lo - pad); hi += pad;
  const raw = (hi - lo) / 3, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const X = (x) => L + ((x - pts[0].x) / (pts.at(-1).x - pts[0].x)) * (W - L - R), Y = (y) => T + (1 - (y - lo) / (hi - lo)) * (H - T - B);
  const ticks = []; for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) ticks.push(t);
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.x).toFixed(1)} ${Y(p.y).toFixed(1)}`).join('');
  const lab = (d) => `${+d.slice(5, 7)}/${+d.slice(8)}`, z = pts.at(-1);
  el.innerHTML = `<svg width="${W}" height="${H}" role="img" aria-label="${lab(pts[0].d)} ${man(pts[0].y)}에서 ${lab(z.d)} ${man(z.y)}">
    ${ticks.map((t) => `<line class="g" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}"/><text x="${W - R + 7}" y="${Y(t) + 4}">${fmtMoneyKr(t)}</text>`).join('')}
    <path class="a" d="${line}L${X(z.x)} ${H - B}L${L} ${H - B}Z"/><path class="l" d="${line}"/><circle cx="${X(z.x)}" cy="${Y(z.y)}" r="4.5"/>
    <text x="${L}" y="${H - 5}">${lab(pts[0].d)}</text><text x="${W - R}" y="${H - 5}" text-anchor="end">${lab(z.d)}</text>
    <g class="h" hidden><line y1="${T}" y2="${H - B}"/><circle r="4.5"/></g></svg><div class="as-tip" hidden></div><div class="al-note">자산을 새로 넣거나 빼도 그만큼 선이 움직여요</div>`;
  const svg = $('svg', el), g = $('.h', el), tip = $('.as-tip', el);
  const show = (e) => {
    const mx = e.clientX - svg.getBoundingClientRect().left;
    const p = pts.reduce((a, b) => (Math.abs(X(b.x) - mx) < Math.abs(X(a.x) - mx) ? b : a)), ch = p.y - pts[0].y;
    asHover = true; g.removeAttribute('hidden'); tip.hidden = false;
    $('line', g).setAttribute('x1', X(p.x)); $('line', g).setAttribute('x2', X(p.x));
    $('circle', g).setAttribute('cx', X(p.x)); $('circle', g).setAttribute('cy', Y(p.y));
    tip.innerHTML = `${p.d.replaceAll('-', '.')}<b class="num">${man(p.y)}</b><span class="num">${lab(pts[0].d)}보다 ${manS(ch)}</span>`;
    tip.style.left = Math.min(Math.max(X(p.x) - tip.offsetWidth / 2, 0), W - tip.offsetWidth) + 'px';
  };
  const hide = () => { asHover = false; g.setAttribute('hidden', ''); tip.hidden = true; };
  svg.onpointermove = svg.onpointerdown = show; svg.onpointerleave = svg.onpointercancel = hide;
}
addEventListener('resize', () => { if (S.assets && !asBox.hidden) drawTrend(); });

asBox.addEventListener('pointerdown', () => { asDown = true; });
addEventListener('pointerup', () => setTimeout(() => { if (asDown) { asDown = false; if (S.assets) renderAssets(); } }, 0));
addEventListener('pointercancel', () => { asDown = false; asHover = false; });
asBox.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const d = b.dataset;
  if (d.asRange) { asRange = d.asRange; try { localStorage.setItem('asRange', asRange); } catch {} asDown = false; renderAssets(); }
  else if (d.asPlace) {
    asOpen = asOpen === d.asPlace ? '' : d.asPlace; asDraft = null; asDown = false;
    if (document.activeElement?.id === 'as-bank') document.activeElement.blur();
    renderAssets();
    const inp = $('#as-bank'); if (inp) { inp.focus(); inp.select(); } // 바로 새 금액을 칠 수 있게
  }
  else if ('asNew' in d) openAsset();
  else if (d.asEdit) openAsset([...S.assets.rows, ...S.assets.pending].find((r) => r.id === d.asEdit));
});
asBox.addEventListener('input', (e) => {
  const t = e.target; if (t.id !== 'as-bank') return;
  if (/^[\d,]+$/.test(t.value)) { // 숫자만이면 쉼표를 넣고 커서 자리를 지킨다
    const right = t.value.slice(t.selectionStart).replace(/,/g, '').length;
    t.value = krw.format(Number(t.value.replace(/,/g, '')));
    let p = t.value.length; for (let n = right; n > 0 && p > 0;) if (t.value[--p] !== ',') n--;
    t.setSelectionRange(p, p);
  }
  asDraft = t.value; $('#as-bankh').textContent = bankHint(t.value);
});
asBox.addEventListener('submit', async (e) => {
  e.preventDefault();
  const v = parseKrw($('#as-bank').value), btn = $('.as-bank button');
  if (Number.isNaN(v)) return;
  btn.disabled = true;
  try {
    await api('/api/cash', { method: 'POST', body: { krw: v === '' ? null : v } });
    asDraft = null; asOpen = ''; $('#as-bank').blur(); renderAssets(); // 새 금액은 서버가 바로 보내준다
  } catch (err) { btn.disabled = false; $('#as-bankh').textContent = err.message || '저장하지 못했어요'; }
});

// ---------------- 입력 창 ----------------
const asDlg = $('#as-dlg');
let af = null, asSeq = 0;
const plain = (v) => (v == null || v === '' ? '' : typeof v === 'number' ? v.toLocaleString('en-US', { maximumFractionDigits: 6 }) : v);
function openAsset(r) {
  af = r ? { id: r.id, type: r.type, place: r.place, note: r.note, move: r.move, date: r.date, symbol: r.symbol, name: r.name, cur: r.cur, qty: plain(r.qty), avg: plain(r.avg), amount: plain(r.amount), cost: plain(r.costIn), myPrice: plain(r.myPrice) }
    : { type: 'stock', place: '', note: '', move: true, cur: 'KRW' };
  drawAsset();
  asDlg.showModal(); asDlg.scrollTop = 0;
}
const fld = (k, label, ph = '', hint = '') => `<label>${label}<input data-f="${k}" inputmode="${/qty|avg|cost|amount|myPrice/.test(k) ? (af.cur === 'USD' || /qty/.test(k) ? 'decimal' : 'text') : 'text'}" value="${esc(af[k] || '')}" placeholder="${esc(ph)}">${hint ? `<span class="tr-hint">${esc(hint)}</span>` : ''}</label>`;
function drawAsset() {
  const usd = af.cur === 'USD', u = usd ? '달러' : '원', big = usd ? '예: 1250.5' : '예: 3400만, 1.2억', g = S.assets.gold;
  const pick = () => `${af.symbol ? `<label>종목<button type="button" class="as-pick" data-unpick>${esc(af.name)} <small>${esc(af.symbol)} · 바꾸기</small></button></label>`
      : '<label>종목<input id="as-q" placeholder="이름이나 코드로 검색 (예: IBM)" autocomplete="off"></label><div id="as-res"></div>'}`;
  const body = {
    vest: () => `${pick()}${fld('qty', '베스팅 수량 (주, 세금 떼기 전)', '예: 47', '세금으로 절반에 1주를 더한 만큼 빠진다고 보고 예상 금액을 계산해요')}<label>받는 날짜<input type="date" data-f="date" value="${esc(af.date || '')}"></label><div class="tr-hint">전체 금액과 그래프에는 넣지 않고, 언제 받는지만 보여줘요</div>`,
    stock: () => `${pick()}${fld('qty', '수량 (주)', '예: 10.5', '소수점도 넣을 수 있어요')}${fld('avg', `평균 단가 (${u}, 선택)`, usd ? '예: 180.25' : '예: 185000', '넣으면 수익률도 보여줘요. RSU는 받은 날의 주가를 넣으면 돼요')}`,
    cash: () => `${seg('cur', af.cur, [['KRW', '원'], ['USD', '달러']])}${fld('amount', `금액 (${u})`, big)}`,
    fund: () => `${fld('name', '이름', '예: 연금펀드, 채권')}${seg('cur', af.cur, [['KRW', '원'], ['USD', '달러']])}${fld('amount', `지금 평가 금액 (${u})`, big, '시세를 자동으로 받을 수 없어서, 바뀌면 직접 고쳐야 해요')}${fld('cost', `투자 원금 (${u}, 선택)`, big)}`,
    gold: () => `${fld('qty', '무게 (돈)', '예: 10', '1돈은 3.75g이에요. 100g이면 26.67돈')}${fld('avg', '1돈 매입가 (원, 선택)', '예: 45만')}${fld('myPrice', '지금 1돈 시세 (원, 선택)', g ? `비우면 국제 시세 약 ${krw.format(Math.round(g / 1000) * 1000)}` : '비우면 국제 시세', '금은방에서 살 때 시세는 부가세와 세공비가 붙어 국제 시세보다 높아요. 팔 때 받을 가격을 넣으면 그 값을 기준으로 국제 시세를 따라 움직여요')}`,
  }[af.type]();
  const places = af.type === 'gold' ? ['집', '은행 금고'] : ['메리츠증권', '키움증권', '모건스탠리'];
  asDlg.innerHTML = `<form class="tr-form">${dlgHead(af.id ? '자산 고치기' : '자산 추가')}
    ${af.id ? '' : seg('type', af.type, TYPES)}
    <label>어디에 있나요<input data-f="place" maxlength="20" value="${esc(af.place)}" placeholder="예: ${places[0]}"></label>
    <div class="tr-tpl">${places.map((p) => `<button type="button" data-place="${p}">${p}</button>`).join('')}</div>
    ${body}
    ${fld('note', '메모 (선택)')}
    ${af.type === 'gold' || af.type === 'vest' ? '' : `<label class="as-check"><input type="checkbox" data-move ${af.move ? 'checked' : ''}>토스증권으로 옮길 자금이에요</label>`}
    <div class="tr-err" role="alert"></div><button type="submit" class="tr-go">저장</button>
    ${af.id ? `${af.move ? '<button type="button" class="as-moved" data-moved>토스증권으로 다 옮겼어요</button>' : ''}<button type="button" class="tr-rm" data-del>지우기</button>` : ''}</form>`;
  $('form', asDlg).onsubmit = async (e) => { e.preventDefault(); await sendAsset('save', assetBody()); };
}
function assetBody() {
  const num = (k, usd) => { const v = usd ? parseN(af[k] ?? '') : parseKrw(af[k] ?? ''); return v === '' || (usd && String(af[k] ?? '').trim() === '') ? null : Number.isNaN(v) ? 'x' : v; };
  const usd = af.cur === 'USD', b = { ...af, qty: num('qty', true) };
  for (const k of ['avg', 'amount', 'cost']) b[k] = num(k, usd && af.type !== 'gold');
  b.myPrice = num('myPrice');
  return b;
}
async function sendAsset(what, body) {
  const err = $('.tr-err', asDlg), btn = $('[type=submit]', asDlg);
  btn.disabled = true; err.textContent = '';
  try { S.assets = await api('/api/assets/' + what, { method: 'POST', body }); asDlg.close(); renderAssets(); }
  catch (x) { err.textContent = x.message || '저장하지 못했어요'; }
  btn.disabled = false;
}
asDlg.addEventListener('input', async (e) => {
  const t = e.target;
  if (t.dataset.f) af[t.dataset.f] = t.value;
  else if ('move' in t.dataset) af.move = t.checked;
  else if (t.id === 'as-q') {
    const n = ++asSeq, q = t.value.trim();
    let res = []; try { if (q) res = await api('/api/search?q=' + encodeURIComponent(q)); } catch {}
    const box = $('#as-res');
    if (n !== asSeq || !box) return;
    box.innerHTML = res.slice(0, 6).map((r) => `<button type="button" data-pick="${esc(r.symbol)}" data-name="${esc(r.name)}">${esc(r.name)} <small>${esc(r.symbol)}</small></button>`).join('') || (q ? '<div class="tr-hint">검색 결과가 없어요</div>' : '');
  }
});
asDlg.addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const d = b.dataset;
  if ('x' in d) return asDlg.close();
  if (d.set) { af[d.set] = d.v; if (d.set === 'type') Object.assign(af, { cur: 'KRW', symbol: '', name: '', place: d.v === 'gold' ? '집' : af.place === '집' ? '' : af.place }); }
  else if (d.place) af.place = d.place;
  else if (d.pick) Object.assign(af, { symbol: d.pick, name: d.name, cur: /^\d/.test(d.pick) ? 'KRW' : 'USD' });
  else if ('unpick' in d) af.symbol = '';
  else if ('del' in d) { if (confirm('이 자산을 지울까요?')) await sendAsset('delete', { id: af.id }); return; }
  else if ('moved' in d) { if (confirm('토스증권으로 옮기는 게 끝났나요?\n\n이 목록에서 빼고 옮긴 기록만 남겨요. 옮긴 주식이나 돈은 토스증권 잔고에 나타나면 자동으로 합쳐져요.')) await sendAsset('move', { id: af.id }); return; }
  else return;
  drawAsset();
});
