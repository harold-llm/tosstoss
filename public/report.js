'use strict';
// ---------------- 한눈에 보기 (자산 탭 맨 위) ----------------
// 문장과 판단 기준은 서버(lib/report.mjs)에 있다. 게스트는 보기만 한다.
let rpOpen = false, rf = null, rpShow = false; // rpShow: 리포트 펼침. 처음에는 접혀 있고, 고른 상태를 기기마다 기억한다
try { rpShow = localStorage.getItem('rpShow') === '1'; } catch {}
const RS = { in: '범위 안', near: '조금 벗어남', out: '크게 벗어남', none: '값 없음' };
const indN = (v, u = '') => (v == null ? '—' : v.toLocaleString('ko-KR', { maximumFractionDigits: v < 100 ? 2 : 0 }) + u);
const monthK = (m) => `${m.slice(0, 4)}년 ${+m.slice(5)}월`;
const rangeK = (c, u) => (c.lo != null && c.hi != null ? `${indN(c.lo)}~${indN(c.hi, u)}` : c.lo != null ? `${indN(c.lo, u)} 이상` : `${indN(c.hi, u)} 이하`);

function reportHtml(r) {
  if (!r) return '';
  const head = `<button class="rp-h" data-rp-show aria-expanded="${rpShow}"><b>한눈에 보기</b><span class="rp-st">${esc(r.stance)}</span><i aria-hidden="true"></i></button>`;
  if (!rpShow) return `<section class="rp shut">${head}</section>`;
  const ro = isGuest(), max = r.sectors[0]?.pct || 1, sec = r.sectors.length > 5 ? r.sectors.slice(0, 4) : r.sectors, rest = r.sectors.slice(sec.length);
  if (rest.length) sec.push({ name: `그 밖의 ${rest.length}개`, value: rest.reduce((a, x) => a + x.value, 0), pct: rest.reduce((a, x) => a + x.pct, 0) });
  const line = (k, html) => `<div class="rp-l"><span>${k}</span><p>${html}</p></div>`;
  const at = Math.max(0, ...r.ind.map((x) => x.at || 0));
  return `<section class="rp">${head}
    ${line('투자', `<b>${esc(r.mix)}</b>${r.drop10 ? `<br>주식이 10% 내리면 전체 자산은 약 ${man(r.drop10)} 줄어요` : ''}`)}
    ${line('시장', r.market ? `${esc(r.market)}이에요`.replace('오름세이에요', '오름세예요') + (r.fear ? `. ${esc(r.fear)}` : '') + (r.fit ? `<br>${esc(r.fit)}` : '') : '시장 지표를 받지 못했어요')}
    ${line('여유', r.reserve ? `현금 ${man(r.cash)}에서 남겨둘 ${man(r.reserve)}을 빼면 <b>${man(r.spare)}</b>까지 쓸 수 있어요${r.cash < r.reserve ? '. 남겨두기로 한 금액보다 적어요' : ''}` : `바로 쓸 수 있는 현금이 <b>${man(r.cash)}</b> 있어요`)
      .replace('</p>', ro ? '</p>' : ` <button data-rp-reserve>${r.reserve ? '남겨둘 금액 고치기' : '남겨둘 금액 정하기'}</button></p>`)}
    ${sec.length ? line('업종', `${r.top ? `가장 큰 종목: ${esc(r.top.name)} <b>${pc1(r.top.pct)}</b> (전체 자산에서)` : ''}<small>아래는 주식 안에서의 비중</small>`)
      + `<div class="rp-sec">${sec.map((s) => `<div><span>${esc(s.name)}</span><i><u style="width:${Math.min(100, (s.pct / Math.max(max, ...sec.map((x) => x.pct))) * 100)}%"></u></i><b class="num">${pc1(s.pct)}</b><small class="num">${man(s.value)}</small></div>`).join('')}</div>` : ''}
    ${r.plans.length || !ro ? `<div class="rp-ph">앞으로의 계획</div>${r.plans.map((p) => planHtml(p, r, ro)).join('')}${ro ? '' : `<button class="rp-add" data-rp-new>+ 계획 적기</button>`}` : ''}
    <details class="rp-more"${rpOpen ? ' open' : ''}><summary>시장 지표와 기준</summary>
      <div class="rp-ind">${r.ind.map((x) => `<div><span>${esc(x.name)}</span><b class="num">${indN(x.v, x.unit)}</b><small class="num">${x.v == null ? '' : `최고점보다 ${x.dd > -0.05 ? '0' : '−' + Math.abs(x.dd).toFixed(1)}%`}</small></div>`).join('')}</div>
      <p>성향은 전체 자산에서 주식의 비중으로만 정해요: 80% 이상 매우 공격적, 60% 이상 공격적인 편, 40% 이상 균형, 20% 이상 방어적인 편, 그 아래는 매우 방어적. 하락장은 1년 최고점보다 20% 넘게, 조정은 10% 넘게 내린 때예요.${at ? ` 지표는 ${esc(KST(at))} 기준이에요.` : ''} 상태를 알려줄 뿐 투자 권유는 아니에요.</p></details></section>`;
}
function planHtml(p, r, ro) {
  const bad = p.checks.filter((c) => c.s === 'out').length, near = p.checks.filter((c) => c.s === 'near').length, none = p.checks.filter((c) => c.s === 'none').length, n = p.checks.length;
  const sum = !n ? '' : bad ? `지표 ${n}개 중 ${bad}개가 예상에서 크게 벗어났어요` : near ? `지표 ${n}개 중 ${near}개가 조금 벗어났지만 큰 차이는 아니에요` : none ? `지표 ${none}개는 값을 받지 못했어요` : `지표 ${n}개가 모두 예상 범위 안이에요`;
  const now = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 7), tag = ro ? 'div' : 'button';
  return `<${tag} class="rp-plan"${ro ? '' : ` data-rp-edit="${esc(p.id)}"`}><span class="rp-pt"><b>${p.when ? monthK(p.when) + ' · ' : ''}${esc(p.what)} ${p.dir === 'up' ? '늘리기' : '줄이기'}</b><small class="num">지금 ${pc1(p.cur)}${p.pct != null ? ` → 목표 ${p.pct}%` : ''}</small></span>
    ${p.done ? '<span class="rp-ok">목표 비중에 도달했어요</span>' : p.when && p.when < now ? '<span class="rp-out">정한 시점이 지났어요</span>' : ''}
    ${sum ? `<span class="rp-${bad ? 'out' : near || none ? 'near' : 'ok'}">${sum}</span>` : ''}
    ${p.checks.map((c) => { const d = r.ind.find((x) => x.k === c.k); return `<span class="rp-c"><span>${esc(d.name)}</span><span class="num">${indN(c.v, d.unit)} <small>(예상 ${rangeK(c, d.unit)})</small></span><em class="rp-${c.s === 'in' ? 'ok' : c.s === 'none' ? 'near' : c.s}">${RS[c.s]}</em></span>`; }).join('')}
    ${p.note ? `<span class="rp-note">${esc(p.note)}</span>` : ''}</${tag}>`;
}

// ---- 입력 창 (주인만) ----
const rpDlg = $('#rp-dlg');
const rOpts = (list, v) => list.map(([k, l]) => `<option value="${esc(k)}"${k === v ? ' selected' : ''}>${esc(l)}</option>`).join('');
function openPlan(p) {
  rf = p ? { ...p, pct: p.pct ?? '', checks: p.checks.map((c) => ({ k: c.k, lo: c.lo ?? '', hi: c.hi ?? '' })) } : { what: '주식 전체', dir: 'up', pct: '', when: '', note: '', checks: [] };
  drawPlan(); rpDlg.showModal(); rpDlg.scrollTop = 0;
}
function drawPlan() {
  const r = S.assets.report, d0 = new Date(), months = [['', '아직 안 정했어요']];
  for (let i = 0; i < 60; i++) { const d = new Date(d0.getFullYear(), d0.getMonth() + i, 1), k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; months.push([k, monthK(k)]); }
  if (rf.when && !months.some(([k]) => k === rf.when)) months.splice(1, 0, [rf.when, monthK(rf.when)]);
  rpDlg.innerHTML = `<form class="tr-form">${dlgHead(rf.id ? '계획 고치기' : '계획 적기')}
    <label>언제<select data-r="when">${rOpts(months, rf.when)}</select></label>
    <label>무엇을<select data-r="what">${rOpts(r.targets.map((x) => [x, x]), rf.what)}</select></label>
    ${seg('dir', rf.dir, [['up', '늘리기'], ['down', '줄이기']])}
    <label>목표 비중 (전체 자산의 %, 선택)<input data-r="pct" inputmode="decimal" value="${esc(rf.pct)}" placeholder="예: 70"></label>
    <h4>확인할 지표와 예상 범위</h4><div class="tr-hint">이 범위에 있으면 계획대로 가고 있다고 보여줘요. 한쪽만 넣어도 돼요</div>
    ${rf.checks.map((c, i) => { const d = r.ind.find((x) => x.k === c.k); return `<div class="tr-cond"><div class="tr-crow"><select data-c="${i}" data-ck="k" aria-label="지표" style="flex:1">${rOpts(r.ind.map((x) => [x.k, x.name]), c.k)}</select><button type="button" class="tr-del" data-cdel="${i}" aria-label="지표 빼기">✕</button></div>
      <div class="tr-crow"><input data-c="${i}" data-ck="lo" inputmode="decimal" value="${esc(c.lo)}" placeholder="최소" aria-label="최소"><span>~</span><input data-c="${i}" data-ck="hi" inputmode="decimal" value="${esc(c.hi)}" placeholder="최대" aria-label="최대"></div><div class="tr-hint">지금 ${indN(d.v, d.unit)}</div></div>`; }).join('')}
    ${rf.checks.length < 8 ? '<button type="button" class="tr-more" data-cadd>+ 지표 추가</button>' : ''}
    <label>메모 (선택)<input data-r="note" maxlength="300" value="${esc(rf.note)}" placeholder="예: 금리가 내리기 시작하면 나눠서 사기"></label>
    <div class="tr-err" role="alert"></div><button type="submit" class="tr-go">저장</button>${rf.id ? '<button type="button" class="tr-rm" data-pdel>지우기</button>' : ''}</form>`;
  $('form', rpDlg).onsubmit = (e) => {
    e.preventDefault();
    const n = (v) => { const t = String(v).trim(); if (!t) return null; const x = parseN(t); return Number.isNaN(x) ? 'x' : x; };
    sendRp('plan', { ...rf, pct: n(rf.pct), checks: rf.checks.map((c) => ({ k: c.k, lo: n(c.lo), hi: n(c.hi) })) });
  };
}
function openReserve() {
  const v = S.assets.report.reserve;
  rpDlg.innerHTML = `<form class="tr-form">${dlgHead('꼭 남겨둘 현금')}<label>금액 (원)<input id="rp-res" value="${v ? krw.format(v) : ''}" placeholder="예: 1000만" autocomplete="off"></label>
    <div class="tr-hint">비상금처럼 투자에 쓰지 않을 돈이에요. 현금에서 이만큼 빼고 여유 금액을 보여줘요. 비우면 전부 여유로 봐요</div>
    <div class="tr-err" role="alert"></div><button type="submit" class="tr-go">저장</button></form>`;
  $('form', rpDlg).onsubmit = (e) => { e.preventDefault(); const n = parseKrw($('#rp-res').value); sendRp('reserve', { krw: Number.isNaN(n) ? 'x' : n === '' ? null : n }); };
  rpDlg.showModal();
}
async function sendRp(what, body) {
  const err = $('.tr-err', rpDlg), btn = $('[type=submit]', rpDlg);
  btn.disabled = true; err.textContent = '';
  try { S.assets = await api('/api/assets/' + what, { method: 'POST', body }); rpDlg.close(); renderAssets(); }
  catch (x) { err.textContent = x.message || '저장하지 못했어요'; }
  btn.disabled = false;
}
const rpInput = (e) => { const t = e.target, d = t.dataset; if (d.r) rf[d.r] = t.value; else if (d.c) { rf.checks[d.c][d.ck] = t.value; if (d.ck === 'k' && e.type === 'change') drawPlan(); } };
rpDlg.addEventListener('input', rpInput); rpDlg.addEventListener('change', rpInput);
rpDlg.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const d = b.dataset;
  if ('x' in d) return rpDlg.close();
  if (d.set) rf[d.set] = d.v;
  else if ('cadd' in d) rf.checks.push({ k: S.assets.report.ind.find((x) => !rf.checks.some((c) => c.k === x.k)).k, lo: '', hi: '' });
  else if (d.cdel) rf.checks.splice(d.cdel, 1);
  else if ('pdel' in d) { if (confirm('이 계획을 지울까요?')) sendRp('plan-delete', { id: rf.id }); return; }
  else return;
  drawPlan();
});
$('#alloc').addEventListener('click', (e) => {
  const d = e.target.closest('button')?.dataset; if (!d) return;
  if ('rpShow' in d) { rpShow = !rpShow; try { localStorage.setItem('rpShow', rpShow ? '1' : '0'); } catch {} asDown = false; renderAssets(); $('[data-rp-show]').focus({ preventScroll: true }); return; }
  if (isGuest()) return;
  if ('rpNew' in d) openPlan(); else if (d.rpEdit) openPlan(S.assets.report.plans.find((p) => p.id === d.rpEdit)); else if ('rpReserve' in d) openReserve();
});
