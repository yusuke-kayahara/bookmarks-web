'use strict';
// ブックマークを、非公開のリポジトリの inbox/ に置き、たまったものを眺めるページ。中身を取るのはリポジトリの GitHub Actions（tools/enrich.py）。入口は ../README.md。
// 画面は 4 つ（hash で切り替え）: #/ 一覧 ・ #/item/<年>/<月>/<フォルダ> 1 件 ・ #/add 足す ・ #/setup 鍵
// - Android の共有メニュー（manifest の share_target）・PC のブックマークレットは ?url= / ?text= / ?title= 付きで開く → #/add ですぐ置く
//   共有メニューから来たときは、置けたらページを閉じて元のアプリに戻る（置けるまでに画面を触ったら閉じない）
//   メモ・タグはあとから同じ URL でもう 1 つ置く（Actions が 1 件にまとめる）
// - 送れなかったものは localStorage に残し、つながったら送り直す
// - 一覧は index.jsonl、1 件は items/.../index.md と画像を GitHub の API で読む（リポジトリが非公開なので鍵が要る）。画像は Cache Storage に持つ

const $ = (id) => document.getElementById(id);
const URL_RE = /https?:\/\/[^\s<>"'「」、。]+/;

// localStorage はドメイン（<自分>.github.io）ごとに 1 つで、同じドメインの別のページ（歌詞の iff-lyrics など）と共有になる。
// 名前を分けないと、よそのページの鍵とリポジトリを読んで、そこへ置いてしまう（2026-12-14 に iff-backup へ 2 件入った）
const NS = 'bookmark.';
const store = {
  get(key, fallback = null) { try { const v = localStorage.getItem(NS + key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; } },
  set(key, value) { localStorage.setItem(NS + key, JSON.stringify(value)); },
  remove(key) { localStorage.removeItem(NS + key); },
};
// config: { token, repo, api? }。api はテスト用（既定は GitHub）
const config = () => store.get('config');

// ---- GitHub ----------------------------------------------------------------------
class AuthError extends Error {}

async function gh(method, path, body, accept = 'application/vnd.github+json') {
  const c = config();
  const res = await fetch((c.api || 'https://api.github.com') + path, {
    method,
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${c.token}`,
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) throw new AuthError('token');
  return res;
}

// リポジトリの中のファイルを、そのまま（raw）で
const contentsPath = (path) => `/repos/${config().repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;
async function raw(path) {
  const res = await gh('GET', contentsPath(path), null, 'application/vnd.github.raw+json');
  if (!res.ok) throw new Error(String(res.status));
  return res;
}

function toBase64(text) {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// ---- 置く（送れなければ控えに積んで、あとで送り直す） ----------------------------------
const queue = () => store.get('queue', []);

function enqueue(entry) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  store.set('queue', [...queue(), { id, entry }]);
  return flush();
}

let flushing = null;
function flush() {
  if (!flushing) flushing = (async () => {
    try {
      for (const item of queue()) {
        const res = await gh('PUT', `/repos/${config().repo}/contents/inbox/${item.id}.json`, {
          message: `inbox: ${item.entry.url || 'text'}`,
          content: toBase64(JSON.stringify(item.entry, null, 1)),
        });
        // 422 = もう同じ名前がある（前に送れていた）
        if (!res.ok && res.status !== 422) throw new Error(String(res.status));
        store.set('queue', queue().filter((q) => q.id !== item.id));
      }
      setStatus('saved');
    } catch (error) {
      failed(error);
    } finally {
      flushing = null;
      showPending();
    }
  })();
  return flushing;
}

function failed(error) {
  if (error instanceof AuthError) { setStatus('token'); location.hash = '#/setup'; return; }
  setStatus(navigator.onLine ? `error ${error.message}` : 'offline');
}

// ---- 画面の切り替え ----------------------------------------------------------------
function setStatus(text) { $('status').textContent = text; }

const VIEWS = ['list', 'item', 'add', 'setup'];
let view = null;
let listScroll = 0;     // 一覧から 1 件を開いて戻ったとき、同じ所に戻す
let fromList = false;   // 1 件を一覧から開いたか（BACK で履歴を戻る）

function hasShared() {
  const q = new URLSearchParams(location.search);
  return ['url', 'text', 'title'].some((k) => q.has(k));
}

function route() {
  // 共有メニュー・ブックマークレットから来たら #/add へ（履歴を増やさない。増やすと窓を閉じられなくなる）
  if (config() && hasShared() && location.hash !== '#/add') history.replaceState(null, '', location.search + '#/add');
  const hash = location.hash.slice(1) || '/';
  const next = !config() || hash === '/setup' ? 'setup' : hash === '/add' ? 'add' : hash.startsWith('/item/') ? 'item' : 'list';
  if (view === 'list') listScroll = $('list').scrollTop;
  fromList = next === 'item' && view === 'list';
  view = next;
  for (const v of VIEWS) $(v).hidden = v !== view;
  $('settings').hidden = $('addKey').hidden = view !== 'list';
  $('back').hidden = view === 'list' || !config();
  $('where').textContent = config()?.repo.split('/')[1] || '';
  if (view === 'setup') return showSetup();
  if (view === 'add') { takeShared(); showPending(); return; }
  if (view === 'item') return showItem(decodeURIComponent(hash.slice('/item/'.length)));
  showList();
}

// ---- 足す ------------------------------------------------------------------------
// 共有メニュー・ブックマークレットから来た分。URL から query を消してから置く（読み直しで 2 重にならないように）
let current = null;   // いま画面に出している URL（メモはこれに付ける）
let touched = false;  // 共有で開いてから画面を触ったか（触ったらメモを書くつもりとみて閉じない）
for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, () => { touched = true; });
function takeShared() {
  const q = new URLSearchParams(location.search);
  if (![...q.keys()].some((k) => ['url', 'text', 'title'].includes(k))) return;
  history.replaceState(null, '', location.pathname + location.hash);
  const text = (q.get('text') || '').trim();
  const url = (q.get('url') || '').trim() || (text.match(URL_RE) || [''])[0];
  if (!url) { $('url').value = text; return; }
  const via = q.get('via') || (/Android/i.test(navigator.userAgent) ? 'android' : 'share');
  current = url;
  $('url').value = url;
  const shared = [q.get('title'), text].filter((s) => s && s.trim() && s.trim() !== url).join('\n');
  $('shared').textContent = shared;
  $('shared').hidden = !shared;
  const done = enqueue({ url, title: q.get('title') || '', text: shared, via, saved: now() });
  rows = null;  // 一覧を読み直す（inbox の数が変わる）
  if (via === 'pc') { $('memo').focus(); return; }
  // 共有メニューから: 置けたら閉じる。窓を閉じられるのは履歴が 1 つのときだけなので、閉じられなければそのまま残る
  touched = false;
  done.then(() => { if (!queue().length && !touched) window.close(); });
}

function now() {
  // 日本時間の ISO 8601（+09:00）
  const d = new Date(Date.now() + 9 * 3600e3);
  return d.toISOString().slice(0, 19) + '+09:00';
}

$('addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const url = $('url').value.trim();
  const memo = $('memo').value.trim();
  const tags = $('tags').value.split(/[\s,、#]+/).filter(Boolean);
  if (!url) return;
  if (!URL_RE.test(url)) { setStatus('no url'); return; }
  // 共有で置いた URL にメモ・タグを足すだけなら、メモ・タグが無ければ送らない
  if (url === current && !memo && !tags.length) return;
  enqueue({ url: url.match(URL_RE)[0], memo, tags, via: url === current ? 'memo' : (/Android/i.test(navigator.userAgent) ? 'android' : 'pc'), saved: now() });
  rows = null;
  current = null;
  $('url').value = $('memo').value = $('tags').value = '';
  $('shared').hidden = true;
});

function showPending() {
  const n = queue().length;
  $('pending').textContent = n ? `(${n} waiting)` : '';
}

// ---- 画像（非公開のリポジトリから鍵付きで読み、blob: で出す） ----------------------------
// Cache Storage の名前は sw.js が消す「bookmark-」で始めない
const IMAGE_CACHE = 'bookmark_images';
const images = new Map();   // path → Promise<object URL>
const imageQueue = [];
let imageActive = 0;

function imageURL(path) {
  if (!images.has(path)) {
    images.set(path, new Promise((resolve, reject) => { imageQueue.push({ path, resolve, reject }); pumpImages(); }));
    images.get(path).catch(() => images.delete(path));   // 失敗したら次に出すときに取り直す
  }
  return images.get(path);
}

function pumpImages() {
  while (imageActive < 4 && imageQueue.length) {
    const job = imageQueue.shift();
    imageActive++;
    loadImage(job.path).then(job.resolve, job.reject).finally(() => { imageActive--; pumpImages(); });
  }
}

async function loadImage(path) {
  const key = `https://bookmark.invalid/${config().repo}/${path}`;
  let cache = null;
  try { cache = await caches.open(IMAGE_CACHE); } catch { /* 使えない環境では毎回取る */ }
  let blob = cache && await cache.match(key).then((r) => r && r.blob()).catch(() => null);
  if (!blob) {
    blob = await (await raw(path)).blob();
    if (cache) cache.put(key, new Response(blob)).catch(() => {});
  }
  return URL.createObjectURL(blob);
}

// 画面に近づいたものから読む
const seen = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    seen.unobserve(e.target);
    const img = e.target;
    imageURL(img.dataset.path).then((u) => { img.src = u; }, () => { img.closest('.thumb, figure')?.classList.add('broken'); });
  }
}, { rootMargin: '800px 0px' });

function lazyImage(path, alt = '') {
  const img = document.createElement('img');
  img.alt = alt;
  img.dataset.path = path;
  img.decoding = 'async';
  seen.observe(img);
  return img;
}

// ---- 一覧 ------------------------------------------------------------------------
let rows = null;          // index.jsonl の行（新しい順）
let waiting = 0;          // まだ Actions がさばいていない inbox の数
let chip = 'all';         // all / src:<種類> / tag:<タグ>
const SOURCE = { x: 'x', instagram: 'ig', youtube: 'yt', web: 'web' };

async function loadIndex() {
  const [index, inbox] = await Promise.all([
    gh('GET', contentsPath('index.jsonl'), null, 'application/vnd.github.raw+json'),
    gh('GET', contentsPath('inbox')),
  ]);
  rows = index.ok ? (await index.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  waiting = inbox.ok ? (await inbox.json()).filter((f) => f.name.endsWith('.json')).length : 0;
}

async function showList(force = false) {
  showPending();
  // 開き直し（force）のときは、いま見ている所のまま
  const top = force ? $('list').scrollTop : listScroll;
  if (rows && !force) { renderList(); $('list').scrollTop = top; return; }
  try {
    await loadIndex();
    if (view !== 'list') return;
    renderList();
    $('list').scrollTop = top;
  } catch (error) {
    failed(error);
  }
}

const itemId = (path) => path.replace(/^items\//, '').replace(/\/index\.md$/, '');
const itemDir = (path) => path.replace(/index\.md$/, '');
const shortDate = (iso) => (iso || '').slice(5, 10).replace('-', '.');

function matches(r, words) {
  const hay = [r.author, r.title, r.excerpt, r.memo, (r.tags || []).join(' '), r.url, SOURCE[r.source] || r.source].join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}

function renderList() {
  $('inbox').textContent = waiting ? `inbox ${waiting}` : '';
  renderChips();
  const words = $('q').value.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = rows.filter((r) => (chip === 'all' || (chip.startsWith('src:') ? r.source === chip.slice(4) : (r.tags || []).includes(chip.slice(4)))) && matches(r, words));
  const grid = $('grid');
  grid.textContent = '';
  for (const r of shown) grid.append(card(r));
}

function renderChips() {
  const count = (pick) => rows.filter(pick).length;
  const sources = [...new Set(rows.map((r) => r.source))].sort((a, b) => count((r) => r.source === b) - count((r) => r.source === a));
  const tags = [...new Set(rows.flatMap((r) => r.tags || []))].sort();
  const items = [['all', 'ALL', rows.length]]
    .concat(sources.map((s) => [`src:${s}`, (SOURCE[s] || s).toUpperCase(), count((r) => r.source === s)]))
    .concat(tags.map((t) => [`tag:${t}`, `#${t}`, count((r) => (r.tags || []).includes(t))]));
  if (!items.some(([id]) => id === chip)) chip = 'all';
  const box = $('chips');
  box.textContent = '';
  for (const [id, text, n] of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip' + (id === chip ? ' on' : '');
    b.textContent = `${text} ${n}`;
    b.addEventListener('click', () => { chip = id; listScroll = 0; renderList(); $('list').scrollTop = 0; });
    box.append(b);
  }
}

function card(r) {
  const a = document.createElement('a');
  a.className = 'card' + (r.content === 'missing' ? ' missing' : '') + (r.thumb ? '' : ' text');
  a.href = '#/item/' + itemId(r.path).split('/').map(encodeURIComponent).join('/');
  if (r.thumb) {
    const box = document.createElement('div');
    box.className = 'thumb';
    box.append(lazyImage(itemDir(r.path) + r.thumb));
    a.append(box);
  }
  const meta = document.createElement('span');
  meta.className = 'meta';
  meta.textContent = `${shortDate(r.saved)} ${SOURCE[r.source] || r.source}`;
  const who = document.createElement('span');
  who.className = 'who';
  who.textContent = r.author || hostOf(r.url);
  const ttl = document.createElement('span');
  ttl.className = 'ttl';
  ttl.textContent = (r.thumb ? r.title : r.excerpt || r.title) || r.url;
  a.append(meta, who, ttl);
  if (r.memo || (r.tags || []).length) {
    const memo = document.createElement('span');
    memo.className = 'memo';
    memo.textContent = [(r.tags || []).map((t) => '#' + t).join(' '), r.memo.replace(/^\d{4}-\d\d-\d\d /, '')].filter(Boolean).join(' ');
    a.append(memo);
  }
  return a;
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

$('q').addEventListener('input', () => { listScroll = 0; renderList(); });

// ---- 1 件 ------------------------------------------------------------------------
const texts = new Map();   // path → index.md の中身

async function showItem(id) {
  const path = `items/${id}/index.md`;
  const box = $('detail');
  box.textContent = '';
  $('item').scrollTop = 0;
  try {
    if (!texts.has(path)) texts.set(path, await (await raw(path)).text());
    if (view === 'item') renderItem(path, texts.get(path));
  } catch (error) {
    failed(error);
  }
}

// index.md → { fm: 頭の項目, sections: { メモ, 本文, 共有されたときの文 } }。enrich.py の read_item と同じ区切り
function parseItem(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  const fm = {};
  for (const line of (m ? m[1] : '').split('\n')) {
    const i = line.indexOf(': ');
    if (i < 0) continue;
    const v = line.slice(i + 2);
    try { fm[line.slice(0, i)] = JSON.parse(v); } catch { fm[line.slice(0, i)] = v; }
  }
  const sections = {};
  let name = null;
  for (const line of (m ? text.slice(m[0].length) : text).split('\n')) {
    const h = line.match(/^## (メモ|本文|共有されたときの文)$/);
    if (h) { name = h[1]; sections[name] = []; continue; }
    if (name) sections[name].push(line);
  }
  for (const k of Object.keys(sections)) sections[k] = sections[k].join('\n').trim();
  return { fm, sections };
}

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

function renderItem(path, text) {
  const { fm, sections } = parseItem(text);
  const box = $('detail');
  box.textContent = '';
  const stats = fm.stats && typeof fm.stats === 'object'
    ? Object.entries(fm.stats).filter(([k]) => ['likes', 'views'].includes(k)).map(([k, v]) => `${Number(v).toLocaleString('en')} ${k}`) : [];
  box.append(el('div', 'label', [SOURCE[fm.source] || fm.source, fm.posted, ...stats].filter(Boolean).join('  ')));
  box.append(el('h2', 'author', fm.author || hostOf(fm.url)));
  // X・Instagram の題は本文の 1 行目なので出さない
  if (fm.title && ['youtube', 'web'].includes(fm.source)) box.append(el('h3', 'headline', fm.title));
  const open = el('a', 'key link', 'OPEN');
  open.href = fm.url;
  open.target = '_blank';
  open.rel = 'noopener noreferrer';
  box.append(open);
  const tags = (fm.tags || []).map((t) => '#' + t).join(' ');
  if (sections['メモ'] || tags) {
    const memo = el('div', 'note');
    if (tags) memo.append(el('div', 'tags', tags));
    for (const line of (sections['メモ'] || '').split('\n').filter(Boolean)) memo.append(el('div', '', line.replace(/^- /, '')));
    box.append(memo);
  }
  box.append(renderBody(sections['本文'] || '', itemDir(path)));
  if (sections['共有されたときの文']) box.append(el('div', 'shared', sections['共有されたときの文']));
}

const IMAGE_LINE = /^\s*!\[([^\]]*)\]\(([^)\s]+)\)\s*$/;
const INLINE = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s<>"'「」、。)]+)/g;

// 本文（Markdown のごく一部）を組む。中身は外から取ったものなので、文字はすべて textContent で入れる
function renderBody(text, dir) {
  const body = el('div', 'body');
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (IMAGE_LINE.test(line)) {
      const group = [];
      while (i < lines.length && IMAGE_LINE.test(lines[i])) group.push(lines[i++].match(IMAGE_LINE));
      body.append(gallery(group, dir));
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const h = line.match(/^#{2,4} (.*)$/);
    if (h) { body.append(el('h4', '', h[1])); i++; continue; }
    if (line.startsWith('>')) {
      const q = el('blockquote');
      const buf = [];
      while (i < lines.length && lines[i].startsWith('>')) buf.push(lines[i++].replace(/^> ?/, ''));
      q.append(inline(buf.join('\n')));
      body.append(q);
      continue;
    }
    const buf = [];
    while (i < lines.length && lines[i].trim() && !IMAGE_LINE.test(lines[i]) && !/^#{2,4} /.test(lines[i]) && !lines[i].startsWith('>')) buf.push(lines[i++]);
    const p = el('p');
    p.append(inline(buf.join('\n')));
    body.append(p);
  }
  return body;
}

function inline(text) {
  const frag = document.createDocumentFragment();
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    frag.append(text.slice(last, m.index));
    const a = el('a', '', m[1] || m[3]);
    a.href = m[2] || m[3];
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    frag.append(a);
    last = m.index + m[0].length;
  }
  frag.append(text.slice(last));
  return frag;
}

// 続けて並んだ画像。動画から切り出したもの（題が 0:14、YouTube の自動の静止画は「約 1/4」の形）は小さく並べて時刻を添える
function gallery(group, dir) {
  const frames = group.every((m) => /^(\d+:\d\d|約 \d\/\d)$/.test(m[1]));
  const g = el('div', 'gallery ' + (frames ? 'frames' : group.length === 1 ? 'single' : 'multi'));
  for (const [, alt, src] of group) {
    const fig = el('figure');
    if (/^https?:/.test(src)) {
      const a = el('a', '', alt || src);
      a.href = src;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      fig.append(a);
    } else {
      const img = lazyImage(dir + src, alt);
      fig.append(img);
      fig.addEventListener('click', () => zoom(img));
      if (frames) fig.append(el('figcaption', '', alt));
    }
    g.append(fig);
  }
  return g;
}

// 画像を押すと、画面いっぱいに。もう一度押すと閉じる
function zoom(img) {
  if (!img.src) return;
  $('zoomImg').src = img.src;
  $('zoom').hidden = false;
}
$('zoom').addEventListener('click', () => { $('zoom').hidden = true; $('zoomImg').removeAttribute('src'); });

// ---- 鍵 ------------------------------------------------------------------------
function showSetup() {
  const c = config() || {};
  $('token').value = c.token || '';
  $('repo').value = c.repo || ($('repo').dataset.default || '');
  // PC のブックマークバーに引いて置く。開いているページ（と選んでいる文）をこのページに渡す
  const here = location.origin + location.pathname;
  $('bookmarklet').href = `javascript:(()=>{const s=String(getSelection());open('${here}?via=pc&url='+encodeURIComponent(location.href)+'&title='+encodeURIComponent(document.title)+(s?'&text='+encodeURIComponent(s):''))})()`;
}

$('setupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const next = { ...(config() || {}), token: $('token').value.trim(), repo: $('repo').value.trim() };
  $('setupStatus').textContent = 'checking';
  const old = config();
  store.set('config', next);
  try {
    const res = await gh('GET', `/repos/${next.repo}`);
    if (!res.ok) throw new Error(String(res.status));
    $('setupStatus').textContent = '';
    rows = null;
    location.hash = '#/';
    route();
    flush();
  } catch (error) {
    if (old) store.set('config', old); else store.remove('config');
    $('setupStatus').textContent = error instanceof AuthError ? 'token' : `error ${error.message}`;
  }
});
$('bookmarklet').addEventListener('click', (e) => e.preventDefault());

// ---- 起動 ------------------------------------------------------------------------
$('repo').dataset.default = 'yusuke-kayahara/bookmarks'.startsWith('__') ? '' : 'yusuke-kayahara/bookmarks';
$('settings').addEventListener('click', () => { location.hash = '#/setup'; });
$('addKey').addEventListener('click', () => { location.hash = '#/add'; });
$('back').addEventListener('click', () => { if (fromList) history.back(); else location.hash = '#/'; });
window.addEventListener('hashchange', route);
window.addEventListener('online', () => { if (config()) flush(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !config()) return;
  if (hasShared()) return route();
  if (queue().length) flush();
  if (view === 'list') showList(true);
});

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
route();
if (config() && queue().length) flush();
