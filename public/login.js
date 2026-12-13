document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = document.getElementById('err');
  err.textContent = '';
  const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: document.getElementById('pw').value }) });
  if (r.ok) location.replace('/'); // 로그인 화면을 방문 기록에서 지워서 뒤로가기로 다시 안 나오게
  else err.textContent = (await r.json().catch(() => ({}))).error || '로그인 실패';
});

// 이미 로그인된 상태로 이 화면에 왔으면(뒤로가기·캐시 등) 바로 앱으로
async function backToApp() {
  try { if ((await fetch('/api/session', { cache: 'no-store' })).ok) location.replace('/'); } catch {}
}
addEventListener('pageshow', backToApp);
