// 시황: 유튜브 요약기(별도 프로젝트)가 저장한 Markdown 요약 파일을 읽어서 목록·본문으로 제공
// 파일 형식: "# 제목" 다음 줄들에 "- 채널: …", "- 게시: YYYY-MM-DD HH:MM (KST)", "- 요약: …", "- 링크: …"
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class News {
  // channels: "채널A,채널B,긴채널이름TV=짧은이름" — 칩 순서, '원래이름=표시이름'
  constructor(dir, channels = '') {
    this.dir = dir ? path.resolve(dir) : '';
    this.order = [];
    this.alias = new Map();
    for (const part of String(channels).split(',')) {
      const [from, to] = part.split('=').map((x) => x.trim());
      if (!from) continue;
      if (to) this.alias.set(from, to);
      this.order.push(to || from);
    }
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
      const m = l.match(/^- (채널|게시|요약|링크):\s*(.*)$/);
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
      // 요약이 만들어진 시각. 라이브는 대기실이 열린 시각이 '게시'로 찍혀서, 목록은 이 시각 순으로 정렬
      arrived: kst(meta['요약']) || kst(meta['게시']),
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
    return out.sort((a, b) => b.arrived - a.arrived || b.published - a.published);
  }

  list() {
    return {
      enabled: this.enabled,
      channels: this.order,
      items: this.all().map(({ body, file, ...rest }) => rest),
    };
  }

  get(id) {
    const it = this.all().find((x) => x.id === id);
    if (!it) return null;
    const { file, ...rest } = it;
    return rest;
  }
}
