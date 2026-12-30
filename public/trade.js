'use strict';
// ---------------- 자동매매 (자산 탭, 주인 전용) ----------------
// 판단과 주문은 모두 서버(lib/trader.mjs)가 한다. 여기서는 규칙을 만들고 상태를 보여주기만 한다.
// signed: 음수를 쓸 수 있는 조건 (아이폰 숫자 키보드에 −가 없어 ± 버튼을 둔다)
const TC = {
  price:    { label: '현재가', unit: 'cur', op: '<=' },
  dayPct:   { label: '오늘 등락률', unit: '%', signed: 1, op: '<=', def: -3 },
  maPct:    { label: '이동평균 대비', n: 20, nl: (n) => `${n}일 평균 대비`, unit: '%', signed: 1, op: '<=', def: -5 },
  rsi:      { label: 'RSI', n: 14, nl: (n) => `RSI(${n}일)`, unit: '', op: '<=', def: 30 },
  streak:   { label: '연속 상승·하락 일수', unit: '일', signed: 1, op: '<=', def: -3, hint: '어제까지 기준. 연속 상승은 +, 연속 하락은 −예요' },
  highPct:  { label: '최근 최고가 대비', n: 20, nl: (n) => `${n}일 최고가 대비`, unit: '%', signed: 1, op: '<=', def: -10, hint: '어제까지의 최고가예요. 0 이상이면 신고가 돌파' },
  lowPct:   { label: '최근 최저가 대비', n: 20, nl: (n) => `${n}일 최저가 대비`, unit: '%', signed: 1, op: '<=', def: 0 },
  volX:     { label: '오늘 거래량', unit: '배', op: '>=', def: 2, hint: '최근 20일 평균 거래량의 몇 배인지예요' },
  profit:   { label: '내 수익률', unit: '%', signed: 1, op: '>=', def: 10, hint: '보유 중인 종목의 평균 단가 기준이에요' },
  basePct:  { label: '기준가 대비', unit: '%', signed: 1, op: '<=', def: -3, hint: '규칙을 켠 때의 가격, 그다음부터는 이 규칙의 마지막 주문 가격이 기준이에요' },
  peakPct:  { label: '켠 뒤 최고가 대비', unit: '%', signed: 1, op: '<=', def: -7, hint: '규칙을 켠 뒤 정규장에서 가장 높았던 가격이 기준이에요' },
  cashPct:  { label: '현금 비중', unit: '%', op: '>=', def: 40, hint: '토스증권 주식과 토스뱅크 잔액만으로 계산해요 (다른 곳의 자산은 빼요)' },
  stockPct: { label: '주식 비중', unit: '%', op: '>=', def: 70, hint: '토스증권 주식과 토스뱅크 잔액만으로 계산해요 (다른 곳의 자산은 빼요)' },
  frgn:     { label: '외국인 오늘 순매수', unit: '주', signed: 1, op: '>=', def: 1, hint: '국내 종목만. 장중 잠정치예요' },
  inst:     { label: '기관 오늘 순매수', unit: '주', signed: 1, op: '>=', def: 1, hint: '국내 종목만. 장중 잠정치예요' },
  kospi:    { label: '코스피 등락률', unit: '%', signed: 1, op: '>=', def: 0 },
  kosdaq:   { label: '코스닥 등락률', unit: '%', signed: 1, op: '>=', def: 0 },
  fx:       { label: '원/달러 환율', unit: '원', op: '<=', def: 1400 },
  time:     { label: '시간 (한국 시각)' },
  days:     { label: '요일 (한국 시각)' },
};
const DAYS = ['일', '월', '화', '수', '목', '금', '토'];
const curOf = (sym) => S.quotes.get(sym)?.currency || (/^\d/.test(sym) ? 'KRW' : 'USD');
const nameOf = (sym) => S.quotes.get(sym)?.name || sym;
const hhmm = (m) => `${String(m / 60 | 0).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const numK = (v) => Number(v).toLocaleString('ko-KR', { maximumFractionDigits: 2 }).replace('-', '−');
const won = (v) => krw.format(v) + '원';
const cash$ = (v, cur) => (cur === 'USD' ? fmtPrice(v, 'USD') : won(v));
const condVal = (x, v, sym) => (TC[x.type].unit === 'cur' ? cash$(v, curOf(sym)) : numK(v) + TC[x.type].unit);
function condText(x, sym) {
  if (x.type === 'time') return `${hhmm(x.from)}~${hhmm(x.to)} 사이`;
  if (x.type === 'days') return x.days.map((d) => DAYS[d]).join('·') + '요일';
  const t = TC[x.type];
  return `${x.n ? t.nl(x.n) : t.label} ${condVal(x, x.value, sym)} ${x.op === '>=' ? '이상' : '이하'}`;
}
function orderText(r) {
  const cur = curOf(r.symbol), z = r.size;
  const amt = z.kind === 'qty' ? `${numK(z.value)}주` : z.kind === 'pct' ? `보유 수량의 ${numK(z.value)}%` : `${cash$(z.value, cur)}어치`;
  const again = r.maxRuns > 1 ? `, 최대 ${r.maxRuns}번(${r.coolMin}분 간격)` : ', 1번만';
  return `${amt} ${r.side === 'buy' ? '매수' : '매도'} · ${r.type === 'limit' ? '지정가' : '시장가'}${again}`;
}

let trHtml = '', trDown = false, trLogOpen = false;
addEventListener('pointerup', () => setTimeout(() => { if (trDown) { trDown = false; renderTrade(); } }, 0));
addEventListener('pointercancel', () => { trDown = false; });

function renderTrade() {
  const el = $('#trade'), t = S.trade;
  if (S.tab !== 'asset' || !t) { el.hidden = true; return; }
  if (trDown) return; // 누르는 중에 다시 그리면 클릭이 사라진다
  const L = t.limits, ro = isGuest(); // 게스트는 상태만 본다
  const html = `<section class="section tr-sec tr-${t.mode}">
    <div class="sec-head"><div>자동매매</div>
      ${ro ? `<span>${{ off: '멈춤', paper: '연습', live: '실전' }[t.mode]}</span>` : `<div class="tr-seg" role="group" aria-label="자동매매 모드">${[['off', '멈춤'], ['paper', '연습'], ['live', '실전']].map(([m, l]) => `<button data-tr-mode="${m}" class="${t.mode === m ? 'on' : ''}" aria-pressed="${t.mode === m}">${l}</button>`).join('')}</div>`}</div>
    ${t.halt ? `<div class="tr-halt">${esc(t.halt)}</div>` : ''}
    <div class="tr-info"><span>${{ off: '모든 규칙이 멈춰 있어요', paper: '실제 시세로 연습만 해요. 주문은 나가지 않아요', live: '<b>조건이 맞으면 실제 돈으로 주문해요</b>' }[t.mode]}</span>
      <${ro ? 'span' : 'button data-tr-limits'}>오늘 ${t.today.count}/${L.maxCount}번 · 매수 ${fmtMoneyKr(t.today.buy)}/${fmtMoneyKr(L.maxDaily)}원${ro ? '</span>' : ' ✎</button>'}</div>
    ${t.rules.map(ruleHtml).join('') || '<div class="empty-sec">아직 규칙이 없어요</div>'}
    ${ro ? '' : '<button class="tr-add" data-tr-new>+ 규칙 추가</button>'}
    ${t.orders.length ? `<details class="tr-log"${trLogOpen ? ' open' : ''}><summary>주문 기록 ${t.orders.length}</summary>${t.orders.map(orderHtml).join('')}
      ${!ro && t.orders.some((o) => o.mode === 'paper') ? '<button class="tr-reset" data-tr-reset>연습 기록 지우기</button>' : ''}</details>` : ''}
  </section>`;
  el.hidden = false;
  if (html === trHtml) return;
  trHtml = html;
  el.innerHTML = html;
  $('.tr-log', el)?.addEventListener('toggle', (e) => { trLogOpen = e.target.open; });
}
function ruleHtml(r) {
  const st = r.st || {}, mode = S.trade.mode;
  const note = r.note || (!r.on ? (r.runs >= r.maxRuns ? '정한 횟수를 다 실행해서 꺼졌어요' : '') : mode === 'off' ? '자동매매가 멈춰 있어요' : st.wait || (st.ok ? '조건이 맞아요' : '조건을 기다리는 중'));
  return `<div class="tr-rule${r.on && mode !== 'off' ? ' on' : ''}">
    <${isGuest() ? 'div class="tr-main"' : `button class="tr-main" data-tr-edit="${esc(r.id)}"`}>
      <div class="tr-name"><span class="tr-side ${r.side}">${r.side === 'buy' ? '매수' : '매도'}</span>${esc(r.name || nameOf(r.symbol))}${r.name ? `<small>${esc(nameOf(r.symbol))}</small>` : ''}</div>
      <ul>${r.conds.map((x, i) => {
        const c = st.conds?.[i];
        const now = !c || x.type === 'time' || x.type === 'days' ? '' : `<em class="num">${c.v == null ? '값 없음' : '지금 ' + condVal(x, c.v, r.symbol)}</em>`;
        return `<li class="${c?.ok ? 'ok' : ''}"><i aria-label="${c?.ok ? '맞음' : '안 맞음'}">${c?.ok ? '✓' : '·'}</i>${i && r.match === 'any' ? '또는 ' : ''}${esc(condText(x, r.symbol))}${now}</li>`;
      }).join('')}</ul>
      <div class="tr-do">→ ${esc(orderText(r))}</div>
      ${note || r.runs ? `<div class="tr-note">${r.runs ? `${r.runs}/${r.maxRuns}번 실행 · ` : ''}${esc(note)}</div>` : ''}
    </${isGuest() ? 'div' : 'button'}>
    ${isGuest() ? `<span class="tr-note">${r.on ? '켜짐' : '꺼짐'}</span>` : `<button class="tr-sw" role="switch" aria-checked="${r.on}" aria-label="규칙 켜기" data-tr-toggle="${esc(r.id)}"><i></i></button>`}
  </div>`;
}
const OST = { sending: '보내는 중', open: '체결 대기', filled: '체결', canceled: '취소', rejected: '거절', unknown: '확인 필요' };
function orderHtml(o) {
  return `<div class="tr-order"><div><b class="${o.side}">${o.side === 'buy' ? '매수' : '매도'}</b> ${esc(o.name)} <span class="num">${numK(o.status === 'filled' || !o.filled ? o.qty : o.filled)}주 × ${cash$(o.avg || o.price, o.currency)}</span></div>
    <div class="tr-osub"><span class="tr-tag ${o.mode}">${o.mode === 'live' ? '실전' : '연습'}</span>${OST[o.status] || ''} · ${esc(KST(o.at, true).replace(/^\d{4}년 /, ''))} · ${esc(o.rule)}${o.note ? ` · ${esc(o.note)}` : ''}</div></div>`;
}
async function trPost(what, body) { S.trade = await api('/api/trade/' + what, { method: 'POST', body }); renderTrade(); }

$('#trade').addEventListener('pointerdown', () => { trDown = true; });
$('#trade').addEventListener('click', async (e) => {
  const on = (k) => e.target.closest(`[data-tr-${k}]`);
  let b;
  try {
    if ((b = on('toggle'))) {
      const r = S.trade.rules.find((x) => x.id === b.dataset.trToggle);
      if (!r.on) {
        const live = S.trade.mode === 'live', now = r.st?.ok;
        const q = `${live ? '실전 모드예요. 조건이 맞으면 실제 돈으로 주문해요.\n\n' : ''}${nameOf(r.symbol)}: ${orderText(r)}\n${now ? '\n지금 이미 조건이 맞아서, 켜면 바로 주문될 수 있어요.\n' : ''}\n이 규칙을 켤까요?`;
        if ((live || now) && !confirm(q)) return;
      }
      return await trPost('toggle', { id: r.id, on: !r.on });
    }
    if ((b = on('mode'))) {
      const m = b.dataset.trMode;
      if (m === S.trade.mode) return;
      if (m === 'live') return openLive();
      return await trPost('mode', { mode: m });
    }
    if (on('limits')) return openLimits();
    if (on('new')) return openRule();
    if ((b = on('edit'))) return openRule(S.trade.rules.find((x) => x.id === b.dataset.trEdit));
    if (on('reset') && confirm('연습 주문 기록과 연습 보유 수량을 지울까요?')) return await trPost('reset-paper', {});
  } catch (err) { alert(err.message || '처리하지 못했어요'); }
});

function trToast(n) {
  let t = $('#tr-toast');
  if (!t) { t = document.createElement('div'); t.id = 'tr-toast'; t.className = 'undo-toast tr-toast'; t.setAttribute('role', 'status'); document.body.append(t); }
  t.textContent = n.msg;
  t.classList.add('show');
  clearTimeout(trToast.timer);
  trToast.timer = setTimeout(() => t.classList.remove('show'), n.important ? 10_000 : 5000);
}

// ---------------- 입력 창 (규칙·한도·실전 전환) ----------------
const dlg = $('#tr-dlg');
let ed = null; // 편집 중인 규칙
dlg.addEventListener('click', (e) => { if (e.target.closest('[data-x]')) dlg.close(); });
function openDlg(html, onSubmit) {
  dlg.innerHTML = `<form class="tr-form">${html}<div class="tr-err" role="alert"></div></form>`;
  $('form', dlg).onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('[type=submit]', dlg), err = $('.tr-err', dlg);
    btn.disabled = true; err.textContent = '';
    try { await onSubmit(); dlg.close(); } catch (x) { err.textContent = x.message || '처리하지 못했어요'; }
    btn.disabled = false;
  };
  if (!dlg.open) dlg.showModal();
}
const dlgHead = (t) => `<div class="tr-dh"><b>${t}</b><button type="button" data-x aria-label="닫기">✕</button></div>`;
const parseN = (s) => { const t = String(s).replace(/[,\s원$%]/g, '').replace('−', '-'); return t === '' ? NaN : Number(t); };

function openLive() {
  if (!S.trade.liveAllowed) {
    return openDlg(`${dlgHead('실전 모드')}<p>지금은 실전 매매가 잠겨 있어요. 실수로 실제 주문이 나가지 않도록, 서버가 있는 맥에서 직접 풀어야 해요.</p>
      <ol><li><code>.env</code> 파일에 <code>TRADE_LIVE=1</code> 줄을 추가해요</li><li>서버를 재시작해요</li></ol><button type="submit" class="tr-go">알겠어요</button>`, async () => {});
  }
  openDlg(`${dlgHead('실전 모드 켜기')}<p>조건이 맞으면 <b>확인 없이 실제 돈으로</b> 주문해요. 안전을 위해 모든 규칙이 꺼진 채로 시작하니, 쓸 규칙만 다시 켜 주세요.</p>
    <p>한 번에 최대 ${won(S.trade.limits.maxOrder)}, 하루 최대 ${won(S.trade.limits.maxDaily)}까지 사고, 하루 ${S.trade.limits.maxCount}번까지만 주문해요.</p>
    <label>로그인 비밀번호<input type="password" id="tr-pw" autocomplete="current-password" required></label>
    <button type="submit" class="tr-go danger">실전 모드 켜기</button>`, () => trPost('mode', { mode: 'live', password: $('#tr-pw').value }));
}
function openLimits() {
  const L = S.trade.limits, f = (id, l, v) => `<label>${l}<input id="${id}" inputmode="numeric" value="${krw.format(v)}" required></label>`;
  openDlg(`${dlgHead('안전 한도')}${f('tl-o', '한 번 최대 매수 금액 (원)', L.maxOrder)}${f('tl-d', '하루 최대 매수 금액 (원)', L.maxDaily)}${f('tl-c', '하루 최대 주문 횟수 (매수+매도)', L.maxCount)}
    <p class="tr-hint">넘는 주문은 보내지 않아요. 금액 한도는 매수에만 적용돼요. 손절 매도가 한도 때문에 막히지 않게 하기 위해서예요.</p><button type="submit" class="tr-go">저장</button>`,
  () => trPost('limits', { maxOrder: parseN($('#tl-o').value), maxDaily: parseN($('#tl-d').value), maxCount: parseN($('#tl-c').value) }));
}

const TPL = [
  ['나눠 사기', () => ({ side: 'buy', conds: [{ type: 'basePct', op: '<=', value: -3 }], size: { kind: 'amount', value: '' }, maxRuns: 3, coolMin: 60 })],
  ['목표 수익 매도', () => ({ side: 'sell', conds: [{ type: 'profit', op: '>=', value: 10 }], size: { kind: 'pct', value: 50 }, maxRuns: 1 })],
  ['따라가는 손절', () => ({ side: 'sell', conds: [{ type: 'peakPct', op: '<=', value: -7 }], size: { kind: 'pct', value: 100 }, maxRuns: 1 })],
];
const newCond = (type) => (type === 'time' ? { type, from: 570, to: 900 } : type === 'days' ? { type, days: [1, 2, 3, 4, 5] } : { type, op: TC[type].op, value: TC[type].def ?? '', ...(TC[type].n ? { n: TC[type].n } : {}) });
function openRule(r) {
  const syms = [...new Set([...S.holdings.items.map((h) => h.symbol), ...S.watchlist])];
  if (!r && !syms.length) return alert('먼저 관심 종목을 추가해 주세요');
  ed = r ? structuredClone(r) : { name: '', symbol: syms[0], side: 'buy', match: 'all', conds: [newCond('price')], size: { kind: 'amount', value: '' }, type: 'market', maxRuns: 1, coolMin: 60 };
  if (!syms.includes(ed.symbol)) syms.push(ed.symbol);
  ed.syms = syms;
  drawRule();
}
const opt = (v, l, cur) => `<option value="${esc(v)}"${String(v) === String(cur) ? ' selected' : ''}>${esc(l)}</option>`;
const seg = (k, cur, list) => `<div class="tr-seg">${list.map(([v, l]) => `<button type="button" data-set="${k}" data-v="${v}" class="${cur === v ? 'on' : ''}" aria-pressed="${cur === v}">${l}</button>`).join('')}</div>`;
const inp = (k, v, mode = 'decimal', w = '') => `<input data-k="${k}" class="${w}" inputmode="${mode}" value="${v === '' || v == null || Number.isNaN(v) ? '' : esc(typeof v === 'number' ? v.toLocaleString('en-US', { maximumFractionDigits: 6 }) : v)}">`;
function condForm(x, i) {
  const t = TC[x.type], unit = t.unit === 'cur' ? (curOf(ed.symbol) === 'USD' ? '$' : '원') : t.unit;
  const px = S.quotes.get(ed.symbol)?.price;
  const body = x.type === 'time' ? `<input type="time" data-t="${i}.from" value="${hhmm(x.from)}"><span>~</span><input type="time" data-t="${i}.to" value="${hhmm(x.to)}">`
    : x.type === 'days' ? DAYS.map((d, n) => (n === 0 || n === 6 ? '' : `<button type="button" class="tr-day${x.days.includes(n) ? ' on' : ''}" aria-pressed="${x.days.includes(n)}" data-day="${i}.${n}">${d}</button>`)).join('')
    : `${t.n ? `${inp(`c.${i}.n`, x.n, 'numeric', 'sm')}<span>일</span>` : ''}${t.signed ? `<button type="button" class="tr-pm" data-pm="${i}" aria-label="부호 바꾸기">±</button>` : ''}${inp(`c.${i}.value`, x.value)}<span>${unit}</span><select data-k="c.${i}.op">${opt('>=', '이상', x.op)}${opt('<=', '이하', x.op)}</select>`;
  const hint = x.type === 'price' && px ? `지금 ${cash$(px, curOf(ed.symbol))}` : t.hint;
  return `<div class="tr-cond"><div class="tr-crow"><select data-ctype="${i}">${Object.entries(TC).filter(([k]) => curOf(ed.symbol) === 'KRW' || (k !== 'frgn' && k !== 'inst') || k === x.type).map(([k, v]) => opt(k, v.label, x.type)).join('')}</select>
    ${ed.conds.length > 1 ? `<button type="button" class="tr-del" data-cdel="${i}" aria-label="조건 지우기">✕</button>` : ''}</div>
    <div class="tr-crow">${body}</div>${hint ? `<div class="tr-hint">${esc(hint)}</div>` : ''}</div>`;
}
function drawRule() {
  const top = dlg.scrollTop, z = ed.size, buy = ed.side === 'buy', usd = curOf(ed.symbol) === 'USD';
  openDlg(`${dlgHead(ed.id ? '규칙 고치기' : '새 규칙')}
    ${ed.id ? '' : `<div class="tr-tpl"><span>예시로 시작</span>${TPL.map(([l], i) => `<button type="button" data-tpl="${i}">${l}</button>`).join('')}</div>`}
    <label>종목<select data-k="symbol">${ed.syms.map((s) => opt(s, nameOf(s), ed.symbol)).join('')}</select></label>
    ${seg('side', ed.side, [['buy', '매수'], ['sell', '매도']])}
    <h4>언제</h4>
    ${ed.conds.length > 1 ? seg('match', ed.match, [['all', '모두 맞으면'], ['any', '하나라도 맞으면']]) : ''}
    ${ed.conds.map(condForm).join('')}
    ${ed.conds.length < 8 ? '<button type="button" class="tr-more" data-cadd>+ 조건 추가</button>' : ''}
    <h4>얼마나</h4>
    ${seg('kind', z.kind, buy ? [['amount', '금액'], ['qty', '수량']] : [['pct', '보유 비율'], ['qty', '수량']])}
    <div class="tr-crow">${inp('size', z.value)}<span>${z.kind === 'qty' ? '주' : z.kind === 'pct' ? '%' : usd ? '달러어치' : '원어치'}</span></div>
    <div class="tr-hint">1주 단위로만 주문해요. 남는 금액이나 소수점 주식은 빼고 계산해요</div>
    ${seg('type', ed.type, [['market', '시장가'], ['limit', '지정가 (그때 가격)']])}
    <div class="tr-hint">${ed.type === 'limit' ? '조건이 맞은 순간의 가격으로 주문하고, 10분 안에 체결되지 않으면 취소해요. 가격이 급하게 움직이면 체결되지 않을 수 있어요' : '바로 체결되지만, 가격이 급하게 움직이면 예상과 다른 가격에 체결될 수 있어요'}</div>
    <h4>몇 번</h4>
    <div class="tr-crow"><span>최대</span>${inp('maxRuns', ed.maxRuns, 'numeric', 'sm')}<span>번, 한 번 실행하면</span>${inp('coolMin', ed.coolMin, 'numeric', 'sm')}<span>분 쉬기</span></div>
    <label>이름 (선택)<input data-k="name" maxlength="40" value="${esc(ed.name)}" placeholder="${esc(nameOf(ed.symbol))}"></label>
    <button type="submit" class="tr-go">저장</button>
    <div class="tr-hint">저장한 규칙은 꺼져 있어요. 목록에서 켜면 작동해요</div>
    ${ed.id ? '<button type="button" class="tr-rm" data-rm>규칙 지우기</button>' : ''}`,
  () => trPost('rule', ed));
  dlg.scrollTop = top;
}
// 입력값은 그대로 ed 에 담고, 최종 검사는 서버가 한다
dlg.addEventListener('input', (e) => {
  const k = e.target.dataset.k, tk = e.target.dataset.t;
  if (tk) { const [i, f] = tk.split('.'); const [h, m] = e.target.value.split(':').map(Number); ed.conds[i][f] = h * 60 + m; }
  if (!k) return;
  const v = e.target.value, p = k.split('.');
  if (p[0] === 'c') ed.conds[p[1]][p[2]] = p[2] === 'op' ? v : parseN(v);
  else if (k === 'size') ed.size.value = parseN(v);
  else if (k === 'maxRuns' || k === 'coolMin') ed[k] = parseN(v);
  else ed[k] = v;
});
dlg.addEventListener('change', (e) => {
  if (e.target.dataset.ctype) { ed.conds[e.target.dataset.ctype] = newCond(e.target.value); drawRule(); }
  else if (e.target.dataset.k === 'symbol') drawRule();
});
dlg.addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b || !ed) return;
  const d = b.dataset;
  if (d.set) {
    if (d.set === 'kind') ed.size = { kind: d.v, value: '' };
    else ed[d.set] = d.v;
    if (d.set === 'side') ed.size = d.v === 'buy' ? { kind: 'amount', value: '' } : { kind: 'pct', value: 100 };
  } else if (d.tpl) Object.assign(ed, TPL[d.tpl][1]());
  else if (d.cdel) ed.conds.splice(d.cdel, 1);
  else if ('cadd' in d) ed.conds.push(newCond('dayPct'));
  else if (d.pm) { const c = ed.conds[d.pm]; if (c.value) c.value = -c.value; }
  else if (d.day) { const [i, n] = d.day.split('.').map(Number), c = ed.conds[i]; c.days = c.days.includes(n) ? c.days.filter((x) => x !== n) : [...c.days, n]; }
  else if ('rm' in d) {
    if (!confirm('이 규칙을 지울까요?')) return;
    try { await trPost('delete', { id: ed.id }); dlg.close(); } catch (err) { alert(err.message); }
    return;
  } else return;
  drawRule();
});
