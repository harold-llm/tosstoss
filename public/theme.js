// 저장된 테마를 화면 그리기 전에 적용 (CSP 때문에 인라인 대신 파일로)
if (localStorage.getItem('theme') === 'light') document.documentElement.dataset.theme = 'light';
function applyThemeColor() {
  const m = document.querySelector('meta[name="theme-color"]');
  if (m) m.content = document.documentElement.dataset.theme === 'light' ? '#f5f6f8' : '#0d0e12';
}
applyThemeColor();
