// 방문자는 files.json 목록을 보고 받는다. 로그인하면 GitHub API로 파일과 목록을 한 커밋에 바꾼다.
const API = 'https://api.github.com';
const REPO = 'tangoo9/file-share';
const BRANCH = 'main';
const KEY = 'file-share-token';
const MAX_FILE = 100 * 1024 * 1024;
const MAX_TOTAL = 1024 * 1024 * 1024;

const $ = id => document.getElementById(id);
const say = text => { $('status').textContent = text; };
const el = (tag, text) => {
  const e = document.createElement(tag);
  if (text) e.textContent = text;
  return e;
};
const store = {
  get() { try { return localStorage.getItem(KEY) || ''; } catch { return ''; } },
  set(v) { try { v ? localStorage.setItem(KEY, v) : localStorage.removeItem(KEY); } catch { /* 저장 불가 환경 */ } },
};

let files = [];
let token = store.get();
let admin = false;
let busy = false;
// 파일 이름 -> 등록 시각. 관리자로 로그인했을 때만 채운다.
const times = new Map();

function size(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

const twoDigits = n => String(n).padStart(2, '0');

function dateText(d) {
  return `${d.getFullYear()}-${twoDigits(d.getMonth() + 1)}-${twoDigits(d.getDate())}`;
}

function timeText(d) {
  return `${twoDigits(d.getHours())}:${twoDigits(d.getMinutes())}:${twoDigits(d.getSeconds())}`;
}

function today() {
  return dateText(new Date());
}

function registeredText(f) {
  if (!admin || !times.has(f.name)) {
    return f.date;
  }
  const registered = new Date(times.get(f.name));
  // 같은 내용을 다시 올리면 저장 기록이 새로 생기지 않아 예전 시각이 온다. 날짜가 다르면 틀린 시각 대신 날짜만 보인다.
  if (dateText(registered) !== f.date) {
    return f.date;
  }
  return `${f.date} ${timeText(registered)}`;
}

const total = list => list.reduce((sum, f) => sum + f.size, 0);
const count = () => files.length ? `파일 ${files.length}개` : '아직 올라온 파일이 없습니다.';

// 업로드 진행률이 필요해 fetch 대신 XMLHttpRequest를 쓴다.
function api(method, path, body, { key = token, raw = false, progress } = {}) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open(method, `${API}/repos/${REPO}/${path}`);
    x.setRequestHeader('Authorization', 'Bearer ' + key);
    x.setRequestHeader('Accept', raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json');
    if (progress) x.upload.onprogress = e => e.lengthComputable && progress(e.loaded / e.total);
    x.onload = () => {
      let data = null;
      try { data = JSON.parse(x.responseText); } catch { /* 본문 없음 */ }
      if (x.status >= 200 && x.status < 300) resolve(data);
      else reject(Object.assign(new Error(data?.message || ''), { status: x.status }));
    };
    x.onerror = () => reject(Object.assign(new Error(), { status: 0 }));
    x.send(body instanceof Blob ? body : body ? JSON.stringify(body) : null);
  });
}

function why(e) {
  if (!('status' in e)) return e.message;
  if (e.status === 0) return '연결이 끊겼습니다. 인터넷 상태를 확인하고 다시 해 주세요.';
  if (e.status === 401) return '암호가 맞지 않거나 만료되었습니다.';
  if (e.status === 403 || e.status === 404) return '이 암호로는 파일을 올리거나 지울 수 없습니다.';
  return `처리하지 못했습니다. 잠시 후 다시 해 주세요. (오류 ${e.status})`;
}

const toBase64 = file => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result.slice(r.result.indexOf(',') + 1));
  r.onerror = () => reject(new Error('파일을 읽지 못했습니다.'));
  r.readAsDataURL(file);
});

// 최신 목록에 change를 적용하고 파일 변경과 함께 한 커밋으로 저장한다.
async function commit(message, tree, change) {
  for (let attempt = 0; ; attempt++) {
    const head = (await api('GET', `git/ref/heads/${BRANCH}?t=${Date.now()}`)).object.sha;
    const now = await api('GET', `contents/files.json?ref=${head}`, null, { raw: true });
    const next = change(now);
    if (total(next) > MAX_TOTAL && total(next) > total(now)) throw new Error('남은 저장 공간이 부족합니다.');
    const base = await api('GET', `git/commits/${head}`);
    const made = await api('POST', 'git/trees', {
      base_tree: base.tree.sha,
      tree: [...tree, { path: 'files.json', mode: '100644', type: 'blob', content: JSON.stringify(next, null, 1) + '\n' }],
    });
    const who = { name: 'tangoo9', email: '83110482+tangoo9@users.noreply.github.com' };
    const c = await api('POST', 'git/commits', { message, tree: made.sha, parents: [head], author: who, committer: who });
    try {
      await api('PATCH', `git/refs/heads/${BRANCH}`, { sha: c.sha });
      files = next;
      return c.committer.date;
    } catch (e) {
      if (e.status !== 422 || attempt >= 2) throw e;
    }
  }
}

// 목록에는 날짜만 있어, 이미 올린 파일의 시각은 저장 기록에서 읽는다.
async function loadTimes() {
  await Promise.all(files.map(async f => {
    try {
      const path = encodeURIComponent('files/' + f.name);
      const history = await api('GET', `commits?sha=${BRANCH}&path=${path}&per_page=1&t=${Date.now()}`);
      // 기다리는 동안 새로 올린 파일은 그때 기록한 시각이 더 정확하다.
      if (history.length && !times.has(f.name)) {
        times.set(f.name, history[0].commit.committer.date);
      }
    } catch (e) {
      // 시각은 보조 정보다. 못 읽어도 날짜만 보이고 올리기와 삭제는 그대로 된다.
      console.warn('등록 시각을 읽지 못했습니다.', e.status);
    }
  }));
  draw();
}

function showProgress(label, ratio, bytes) {
  const pct = Math.floor(ratio * 100);
  $('what').textContent = label;
  $('bar').value = pct;
  $('pct').textContent = pct + '%';
  $('sent').textContent = ratio < 1 ? `${size(Math.round(bytes * ratio))} / ${size(bytes)}` : '마무리하는 중입니다.';
}

async function upload(picked) {
  if (!admin || busy || !picked.length) return;
  const failed = [];
  const queue = picked.filter(f => {
    const name = f.name.normalize('NFC');
    if (f.size > MAX_FILE) { failed.push(name + ': 100MB를 넘는 파일입니다.'); return false; }
    return !files.some(x => x.name === name) || confirm(`${name}\n같은 이름의 파일이 있습니다. 새 파일로 바꿀까요?`);
  });
  busy = true; draw(); say('올리는 동안 이 화면을 닫지 마세요.');
  let done = 0;
  for (const [i, file] of queue.entries()) {
    const name = file.name.normalize('NFC');
    const label = queue.length > 1 ? `${name} (${i + 1}/${queue.length})` : name;
    showProgress(label, 0, file.size);
    $('work').hidden = false;
    try {
      const body = new Blob(['{"encoding":"base64","content":"', await toBase64(file), '"}'], { type: 'application/json' });
      const blob = await api('POST', 'git/blobs', body, { progress: v => showProgress(label, v, file.size) });
      const registered = await commit('Add file', [{ path: 'files/' + name, mode: '100644', type: 'blob', sha: blob.sha }],
        list => [{ name, size: file.size, date: today() }, ...list.filter(x => x.name !== name)]);
      times.set(name, registered);
      done++;
    } catch (e) { failed.push(`${name}: ${why(e)}`); }
  }
  busy = false; $('work').hidden = true; draw();
  say([done && `${done}개를 올렸습니다. 1~2분 뒤부터 받을 수 있습니다.`, ...failed].filter(Boolean).join(' / ') || count());
}

async function remove(f) {
  if (busy || !confirm(`${f.name}\n이 파일을 삭제할까요?`)) return;
  busy = true; draw(); say('삭제하는 중입니다.');
  try {
    await commit('Remove file', [{ path: 'files/' + f.name, mode: '100644', type: 'blob', sha: null }],
      list => list.filter(x => x.name !== f.name));
    say('삭제했습니다. 1~2분 뒤에 반영됩니다.');
  } catch (e) { say(why(e)); }
  busy = false; draw();
}

function draw() {
  const q = $('search').value.normalize('NFC').trim().toLowerCase();
  const shown = files.filter(f => f.name.toLowerCase().includes(q));
  $('up').hidden = !admin || busy;
  $('room').textContent = `파일당 100MB까지 · ${size(total(files))} / 1GB 사용 중`;
  $('admin').disabled = busy;
  $('admin').textContent = admin ? '로그아웃' : '로그인';
  $('search').hidden = files.length < 6;
  $('list').hidden = !shown.length;
  $('list').replaceChildren(...shown.map(f => {
    const li = el('li'), info = el('div'), a = el('a', '다운로드');
    info.append(el('strong', f.name), el('small', `${size(f.size)} · ${registeredText(f)}`));
    a.href = 'files/' + encodeURIComponent(f.name);
    a.download = f.name;
    a.setAttribute('aria-label', f.name + ' 다운로드');
    li.append(info);
    if (admin) {
      const b = el('button', '삭제');
      b.type = 'button'; b.className = 'del'; b.disabled = busy; b.onclick = () => remove(f);
      b.setAttribute('aria-label', f.name + ' 삭제');
      li.append(b);
    }
    li.append(a);
    return li;
  }));
}

// 쓰기 권한은 작은 blob을 만들어 확인한다. 커밋하지 않으므로 사이트에는 남지 않는다.
async function enter(key) {
  await api('POST', 'git/blobs', { content: 'ok', encoding: 'utf-8' }, { key });
  files = await api('GET', `contents/files.json?ref=${BRANCH}&t=${Date.now()}`, null, { key, raw: true });
  token = key; admin = true; store.set(key);
  draw(); say(count());
  loadTimes();
}

// 브라우저 비밀번호 관리자에 저장을 제안한다. 지원하지 않으면 브라우저 기본 동작에 맡긴다.
function remember(key) {
  if (!window.PasswordCredential) return;
  navigator.credentials.store(new PasswordCredential({ id: $('user').value, password: key })).catch(() => {});
}

$('admin').onclick = () => {
  if (admin) {
    token = ''; admin = false; store.set('');
    times.clear();
    draw(); say(count());
  } else {
    $('msg').textContent = '';
    $('box').showModal();
    $('token').focus();
  }
};
$('cancel').onclick = () => $('box').close();
$('login').onsubmit = async e => {
  e.preventDefault();
  const key = $('token').value.trim();
  if (!/^[\x21-\x7e]+$/.test(key)) { $('msg').textContent = '암호가 맞지 않습니다.'; return; }
  $('msg').textContent = ''; $('ok').disabled = true;
  try {
    await enter(key);
    $('box').close(); $('token').value = '';
    remember(key);
  } catch (err) { $('msg').textContent = why(err); }
  $('ok').disabled = false;
};
$('pick').onchange = e => { const l = [...e.target.files]; e.target.value = ''; upload(l); };
for (const type of ['dragover', 'dragleave', 'drop']) $('up').addEventListener(type, e => {
  e.preventDefault();
  $('up').classList.toggle('over', type === 'dragover');
  if (type === 'drop') upload([...e.dataTransfer.files]);
});
$('search').oninput = draw;
addEventListener('beforeunload', e => { if (busy) e.preventDefault(); });

(async () => {
  try {
    const r = await fetch('files.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error(r.status);
    files = await r.json();
    say(count());
  } catch { say('목록을 불러오지 못했습니다. 잠시 후 새로고침해 주세요.'); }
  draw();
  if (token) try { await enter(token); } catch (e) { say(why(e)); }
})();
