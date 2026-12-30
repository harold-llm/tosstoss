// 시황: 유튜브 요약기(별도 프로젝트)가 저장한 Markdown 요약 파일을 읽어서 목록·본문으로 제공
// 파일 형식: "# 제목" 다음 줄들에 "- 채널: …", "- 게시: YYYY-MM-DD HH:MM (KST)", "- 영상: …", "- 요약: …", "- 링크: …"
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class News {
  // channels: "채널A,채널B,긴채널이름TV=짧은이름" — 칩 순서, '원래이름=표시이름'
  // chips: "채널,채널,사람" — 시황 모아보기 칩. 채널 이름이 아니면 제목에 그 말이 들어간 요약을 모은다 (비우면 모든 채널)
  constructor(dir, channels = '', chips = '') {
    this.dir = dir ? path.resolve(dir) : '';
    this.order = [];
    this.alias = new Map();
    for (const part of String(channels).split(',')) {
      const [from, to] = part.split('=').map((x) => x.trim());
      if (!from) continue;
      if (to) this.alias.set(from, to);
      this.order.push(to || from);
    }
    // '사람+채널'이면 그 채널의 글도 함께 모은다 (예: 진행자 이름+그 사람의 채널)
    const cs = String(chips).split(',').map((x) => x.split('+').map((y) => y.trim()).filter(Boolean)).filter((x) => x.length);
    this.chips = cs.map((x) => x[0]);
    this.chipWith = Object.fromEntries(cs.map(([n, ...rest]) => [n, rest]));
    this.cache = new Map(); // 파일명 -> { mtime, item }
  }

  get enabled() {
    return !!this.dir && fs.existsSync(this.dir);
  }

  parse(file, text) {
    const lines = text.split('\n');
    const meta = {};
    let title = '', i = 0;
    for (; i < lines.length; i++) {
      const l = lines[i];
      if (!title && l.startsWith('# ')) { title = l.slice(2).trim(); continue; }
      const m = l.match(/^- (채널|게시|영상|요약|링크):\s*(.*)$/);
      if (m) { meta[m[1]] = m[2].trim(); continue; }
      if (l.startsWith('## ')) break;
    }
    const body = lines.slice(i).join('\n').trim();
    const one = body.match(/^## 한 줄 요약\s*\n+([^\n#][^\n]*)/m);
    const kst = (v) => {
      const m = (v || '').match(/(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})/);
      return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 9, +m[5]) : 0; // KST → UTC ms
    };
    // watch?v=ID · youtu.be/ID · /shorts/ID · /live/ID 모두 지원
    const vid = (meta['링크'] || '').match(/(?:[?&]v=|youtu\.be\/|\/(?:shorts|live|embed)\/)([\w-]{6,20})/);
    return {
      id: crypto.createHash('sha1').update(file).digest('base64url').slice(0, 16),
      file,
      title: title || file.replace(/\.md$/, ''),
      channel: this.alias.get(meta['채널'] || file.split('_')[1]) || meta['채널'] || file.split('_')[1] || '기타',
      published: kst(meta['게시']),
      // 영상 시각(라이브는 실제 방송 시작, 일반 영상은 업로드). 목록은 이 시각 순.
      // '게시'는 라이브면 대기실이 열린 시각이라 쓰지 않는다. '영상' 줄이 없는 예전 파일만 게시 시각으로
      aired: kst(meta['영상']) || kst(meta['게시']),
      arrived: kst(meta['요약']) || kst(meta['게시']), // 요약이 만들어진 시각 (읽음 기록 이전 글 처리용)
      url: /^https:\/\/(www\.)?(youtube\.com|youtu\.be)\//.test(meta['링크'] || '') ? meta['링크'] : '',
      videoId: vid ? vid[1] : '',
      oneLine: one ? one[1].trim() : '',
      body,
    };
  }

  // 디렉터리를 매번 훑되, 바뀐 파일만 다시 읽는다
  all() {
    if (!this.enabled) return [];
    const names = fs.readdirSync(this.dir).filter((f) => f.endsWith('.md'));
    const seen = new Set();
    const out = [];
    for (const f of names) {
      seen.add(f);
      let st;
      try { st = fs.statSync(path.join(this.dir, f)); } catch { continue; }
      if (!st.isFile()) continue;
      let c = this.cache.get(f);
      if (!c || c.mtime !== st.mtimeMs) {
        try { c = { mtime: st.mtimeMs, item: this.parse(f, fs.readFileSync(path.join(this.dir, f), 'utf8')) }; }
        catch { continue; }
        this.cache.set(f, c);
      }
      out.push(c.item);
    }
    for (const k of this.cache.keys()) if (!seen.has(k)) this.cache.delete(k);
    return out.sort((a, b) => b.aired - a.aired || b.arrived - a.arrived);
  }

  list() {
    return {
      enabled: this.enabled,
      channels: this.order,
      chips: this.chips.length ? this.chips : null,
      chipWith: this.chipWith,
      items: this.all().map(({ body, file, ...rest }) => rest),
    };
  }

  // 키워드 검색: 띄어쓴 단어가 모두 (제목·채널·한 줄 요약·본문 어디든) 들어간 요약. skip 은 지운 글 id
  search(q, skip = new Set()) {
    const words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    if (!words.length) return [];
    const out = [];
    for (const it of this.all()) {
      if (skip.has(it.id)) continue;
      const head = `${it.title}\n${it.channel}\n${it.oneLine}`.toLowerCase();
      const plain = it.body.replace(/[*#`]/g, '').replace(/\s+/g, ' ');
      const low = plain.toLowerCase();
      if (!words.every((w) => head.includes(w) || low.includes(w))) continue;
      // 제목·한 줄 요약에 없는 단어는 본문에서 앞뒤 문맥을 잘라 보여준다
      const w = words.find((x) => !head.includes(x));
      let snip = '';
      if (w) {
        const at = low.indexOf(w);
        const a = Math.max(0, at - 14), b = Math.min(plain.length, at + w.length + 90);
        snip = (a ? '…' : '') + plain.slice(a, b).trim() + (b < plain.length ? '…' : '');
      }
      out.push({ id: it.id, snip });
    }
    return out;
  }

  get(id) {
    const it = this.all().find((x) => x.id === id);
    if (!it) return null;
    const { file, ...rest } = it;
    return rest;
  }
}
