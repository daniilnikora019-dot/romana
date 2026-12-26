/* Тренажёр языка. Язык задаётся в config.js, данные: data/*.json, озвучка: audio/<voice>/<hash>.mp3 */
'use strict';

const LS_KEY = `${L.key}_progress_v1`;
const THEME_KEY = `${L.key}_theme`;
const SESSION_KEY = `${L.key}_session_v1`;
const LEARN_KEY = `${L.key}_learn_v1`;      // прерванная порция новых слов
const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1'];
// интервалы SRS: после 5-го верного ответа слово считается выученным
const STEPS = [10 * 60e3, 6 * 3600e3, 24 * 3600e3, 3 * 864e5, 7 * 864e5];
const MASTER_REPS_DEFAULT = 5;
const masterReps = () => (S.prog && S.prog.set.masterReps) || MASTER_REPS_DEFAULT;

const S = {
  words: [], byId: new Map(), cats: [], alphabet: [], audio: {},
  prog: null, route: 'home', session: null, audioEl: null, grammar: [], topic: 0,
};

/* ---------------- прогресс ---------------- */
const dateKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = () => dateKey(new Date());   // местная дата, а не UTC: занятия после полуночи — это новый день

function defaultProgress() {
  return {
    w: {},                       // id -> {s,r,d,lr,e}
    days: {},                    // 'YYYY-MM-DD' -> {rev,new,known}
    streak: 0, best: 0, lastActive: null, onboarded: false, les: {},
    set: {
      cats: ['greetings', 'phrases', 'numbers', 'pronouns', 'questions', 'verbs',
             'adjectives', 'family', 'food', 'time', 'adverbs'],
      levels: ['A1', 'A2', 'B1'],
      voice: 'f', autoplay: true, translit: true, refresh: true,
      speed: 1, invertSwipe: false, reviewScope: 'selected', masterReps: 5,
      newPerDay: 12,
      reviewMode: 'choose',        // choose — выбираешь способ сам; recall / choice / mix — фиксированные
    },
  };
}

/* Слова, взятые в изучение, но ни разу не названные верно в первом повторении.
   Хранится в прогрессе, а не в сессии: раньше выход из первого повторения на полпути
   оставлял такие слова в пустоте — новыми они больше не предлагались, на
   повторение ещё не пришли, а сессия с ними терялась. */
/* Норма — план на день, а не потолок: размер порции выбирается вручную и может
   её перекрыть. Дробь «11 из 10» при этом читается как ошибка, поэтому сверх
   нормы показываем прибавкой, а не невозможным знаменателем. */
function goalText(done, goal) {
  return done > goal ? `${goal} + ${done - goal} сверх` : `${done} / ${goal}`;
}

function pendingDrill() {
  const ids = S.prog.pend || [];
  // слова вне выбранных категорий и уровней не навязываем: после смены темы
  // «доведение начатого» не должно возвращать старую тему (они вернутся с её выбором)
  return ids.map(id => S.byId.get(id)).filter(w => w && wp(w.id).s === 'learning' && !(wp(w.id).r > 0) && inScope(w));
}
function markPending(id, on) {
  const ids = new Set(S.prog.pend || []);
  on ? ids.add(id) : ids.delete(id);
  S.prog.pend = [...ids];
  saveProgress();
}

function loadProgress() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      p.set = Object.assign(defaultProgress().set, p.set || {});
      p.w = p.w || {}; p.days = p.days || {}; p.pend = p.pend || []; p.les = p.les || {};
      return p;
    }
  } catch (e) { console.warn('прогресс не прочитан', e); }
  return defaultProgress();
}
let saveTimer = null;
/* Номер формата прогресса. Меняется, когда меняется устройство данных: по нему
   и приложение, и сервер понимают, как читать сохранённую копию. */
const PROGRESS_VERSION = 1;
function writeProgress() {
  saveTimer = null;
  S.prog.ver = PROGRESS_VERSION;
  try { localStorage.setItem(LS_KEY, JSON.stringify(S.prog)); }
  catch (e) { toast('Не удалось сохранить прогресс'); }
  syncSoon();
}
function saveProgress() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeProgress, 250);
}
/* Записать отложенное сейчас. Запись ждёт четверть секунды, и если приложение
   закрывали сразу после нажатия, последнее слово терялось: порция его помнила,
   а прогресс — нет, и норма дня недосчитывалась на одно слово. */
function flushProgress() {
  if (saveTimer) { clearTimeout(saveTimer); writeProgress(); }
}
addEventListener('pagehide', flushProgress);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushProgress(); });

function wp(id) {                                   // состояние слова
  return S.prog.w[id] || { s: 'new', r: 0, d: 0, lr: null, e: 0 };
}
/* у каждого слова — время последнего изменения: когда устройств станет несколько,
   их прогресс сливается по словам, а не «последний файл затирает всё» */
function setWp(id, v) { v.t = Date.now(); S.prog.w[id] = v; saveProgress(); }

function dayRec(d) {
  if (!S.prog.days[d]) S.prog.days[d] = { rev: 0, new: 0, known: 0, started: 0, drilled: 0, ans: 0 };
  if (S.prog.days[d].started === undefined) S.prog.days[d].started = 0;
  if (S.prog.days[d].drilled === undefined) S.prog.days[d].drilled = 0;
  return S.prog.days[d];
}
/* сколько новых слов ещё осталось до дневной нормы */
function newLeftToday() {
  return Math.max(0, S.prog.set.newPerDay - dayRec(today()).started);
}
/* День занятий — день, когда был хотя бы один ответ на слово: в повторении или
   в закреплении. Взять слово в работу или отметить «знаю» — ещё не занятие:
   иначе одно слово, взятое мимоходом перед полуночью, продлевало серию на день.
   По этому правилу считаются и серия, и кружки недели, и «слов в активный день».
   В записях, сделанных до появления счётчика ответов, ответ виден по повторениям,
   закреплённым и выученным словам — все они бывают только после ответа. */
function dayActive(rec) {
  return !!rec && !!(rec.ans || rec.rev || rec.drilled || rec.new);
}
/* Серия — дни занятий подряд, считая от сегодня, а если сегодня ещё не
   занимались — от вчера. Считается по записям дней при каждом показе, поэтому
   пропущенный день обнуляет её сразу, а не при следующем ответе. */
function streakNow() {
  const d = new Date();
  if (!dayActive(S.prog.days[dateKey(d)])) d.setDate(d.getDate() - 1);
  let n = 0;
  while (dayActive(S.prog.days[dateKey(d)])) { n++; d.setDate(d.getDate() - 1); }
  return n;
}
function touchStreak() {
  S.prog.streak = streakNow();
  S.prog.best = Math.max(S.prog.best || 0, S.prog.streak);
  S.prog.lastActive = today();
}

/* ---------------- выборки ---------------- */
function inScope(w) {
  const st = S.prog.set;
  return w.cats.some(c => st.cats.includes(c)) && st.levels.includes(w.lvl);
}
function poolWords() { return S.words.filter(inScope); }

function newQueue() {
  return poolWords().filter(w => w.q && wp(w.id).s === 'new')
    .sort((a, b) => LEVELS.indexOf(a.lvl) - LEVELS.indexOf(b.lvl) || b.f - a.f);
}
const REFRESH_FIRST = 30 * 864e5;      // первая проверка выученного слова — через месяц
const REFRESH_NEXT = 90 * 864e5;       // дальше — раз в три месяца

function dueQueue() {
  const now = Date.now();
  const refresh = S.prog.set.refresh !== false;
  const onlySelected = S.prog.set.reviewScope !== 'all';
  return S.words.filter(w => {
    if (onlySelected && !inScope(w)) return false;
    const p = wp(w.id);
    if (p.s === 'learning') return p.d <= now;
    if (p.s === 'mastered' && refresh) return p.d && p.d <= now;   // поддерживающее повторение
    return false;
  }).sort((a, b) => wp(a.id).d - wp(b.id).d);
}
function counts() {
  let learning = 0, mastered = 0, known = 0;
  for (const id in S.prog.w) {
    if (!S.byId.has(id)) continue;                  // слово убрали из словаря — прогресс хранится, но не считается
    const s = S.prog.w[id].s;
    if (s === 'learning') learning++; else if (s === 'mastered') mastered++; else if (s === 'known') known++;
  }
  return { learning, mastered, known, total: S.words.length, due: dueQueue().length, fresh: newQueue().length };
}

/* ---------------- озвучка ---------------- */
function audioUrl(text) {
  const h = S.audio[text];
  // у некоторых языков доступен всего один голос — выбора нет, папка всегда одна
  const voice = L.voice.single ? 'f' : S.prog.set.voice;
  return h ? `audio/${voice}/${h}.mp3` : null;
}
function speak(text) {
  const url = audioUrl(text);
  if (!url) {
    toast(Object.keys(S.audio).length ? `Нет озвучки для «${text}»` : 'Озвучка ещё не загрузилась');
    return;
  }
  if (S.audioEl) { S.audioEl.pause(); }
  const a = new Audio(url);
  a.playbackRate = S.prog.set.speed || 1;
  S.audioEl = a;
  // Сообщаем только то, с чем человек может что-то сделать: нет сети. Отказы
  // браузера играть без касания (автоозвучка), обрыв звука следующим словом и
  // прочие технические ошибки ничего ему не говорят — о них молчим.
  a.onerror = () => { if (!navigator.onLine) toast('Нет интернета — озвучка этого слова не загрузилась'); };
  a.play().catch(() => {});
}

/* ---------------- озвучка на телефоне ----------------
   Все файлы выбранного голоса складываются в тот же кэш, из которого sw.js
   отдаёт звук. Недостающее каждый раз считается заново по кэшу, поэтому обрыв
   ничего не портит: следующий запуск докачает только то, чего нет.
   В памяти устройства помним { voice, done }: незаконченное скачивание само
   продолжается при запуске, а у законченного докачиваются новые слова. */
const AUDIO_CACHE = `${L.key}-audio-v1`;       // то же имя - в sw.js
const OFFLINE_KEY = `${L.key}_audio_offline_v1`;
const TOPUP_MAX = 500;                         // больше - значит, iOS очистила память: без спроса не качаем
const AD = { run: null, have: 0, total: 0, note: '' };

const audioOfflineOk = () => !!(window.caches && navigator.serviceWorker);
const curVoice = () => (L.voice.single ? 'f' : S.prog.set.voice);
function offlineMark() {
  try { return JSON.parse(localStorage.getItem(OFFLINE_KEY)); } catch (e) { return null; }
}
function setOfflineMark(m) {
  try { m ? localStorage.setItem(OFFLINE_KEY, JSON.stringify(m)) : localStorage.removeItem(OFFLINE_KEY); } catch (e) {}
}

async function audioMissing(voice) {
  const cache = await caches.open(AUDIO_CACHE);
  const saved = new Set((await cache.keys()).map(r => new URL(r.url).pathname));
  const all = [...new Set(Object.values(S.audio))].map(h => new URL(`audio/${voice}/${h}.mp3`, document.baseURI));
  return { cache, total: all.length, miss: all.filter(u => !saved.has(u.pathname)).map(u => u.href) };
}

/* Состояние - в строку настроек, если она сейчас на экране. */
async function paintOffline() {
  if (!$('#s-off')) return;
  if (!AD.run) {
    try {
      const { total, miss } = await audioMissing(curVoice());
      if (!AD.run) { AD.total = total; AD.have = total - miss.length; }
    } catch (e) { AD.note = 'Память приложения недоступна'; }
  }
  const btn = $('#s-off'), txt = $('#s-off-st');
  if (!btn || !txt) return;
  const full = AD.total > 0 && AD.have >= AD.total;
  btn.hidden = !AD.run && (full || !AD.total);
  btn.textContent = AD.run ? 'Остановить' : AD.have ? 'Докачать' : 'Скачать';
  txt.textContent = AD.run ? `Скачиваю: ${AD.have} из ${AD.total}. Не закрывайте приложение`
    : full ? 'Вся озвучка этого голоса скачана, интернет не нужен'
    : `${AD.note ? AD.note + '. ' : ''}На телефоне ${AD.have} из ${AD.total}, весь голос - около ${L.voice.mb} МБ`;
}

function stopOffline() {
  if (AD.run) AD.run.abort();
  AD.run = null;
}

async function downloadAudio() {
  if (AD.run) return;
  const run = AD.run = new AbortController(), voice = curVoice();
  const live = () => AD.run === run;
  let lock = null, painted = 0;
  AD.note = '';
  // без этого экран гаснет, и iOS замораживает скачивание
  const keepAwake = async () => {
    try { if (live() && !document.hidden) lock = await navigator.wakeLock.request('screen'); } catch (e) {}
  };
  document.addEventListener('visibilitychange', keepAwake);
  keepAwake();
  try {
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    let left = Infinity;
    // проходов несколько: сервер может отказать отдельным файлам или попросить паузу
    for (let pass = 0; pass < 5 && live(); pass++) {
      const { cache, total, miss } = await audioMissing(voice);
      if (!live()) return;
      left = miss.length;
      AD.total = total; AD.have = total - left;
      paintOffline();
      if (!left) break;
      if (pass) await new Promise(r => setTimeout(r, 1500 * pass));
      let next = 0, bad = 0, full = false;
      await Promise.all(Array.from({ length: 24 }, async () => {
        while (live() && !full && bad < 20 && next < miss.length) {
          const url = miss[next++];
          let res;
          try {
            res = await fetch(url, { headers: { 'x-save': '1' }, signal: run.signal });
            if (res.status !== 200) throw new Error(res.status);
            res = new Response(await res.arrayBuffer(), { headers: { 'Content-Type': 'audio/mpeg' } });
          } catch (e) { bad++; continue; }
          try { await cache.put(url, res); } catch (e) { full = true; AD.note = 'На телефоне не хватает места'; break; }
          if (!live()) break;
          AD.have++; left--;
          if (Date.now() - painted > 250) { painted = Date.now(); paintOffline(); }
        }
      }));
      if (full) break;
    }
    if (!live()) return;
    if (!left) { setOfflineMark({ voice, done: true }); toast('Озвучка скачана'); }
    else if (!AD.note) AD.note = navigator.onLine ? 'Скачалось не всё' : 'Нет интернета';
  } catch (e) {
    if (live()) AD.note = 'Не получилось скачать';
  } finally {
    document.removeEventListener('visibilitychange', keepAwake);
    if (lock) lock.release().catch(() => {});
    if (live()) AD.run = null;
    paintOffline();
  }
}

async function resumeOffline() {
  const m = offlineMark();
  if (!m || AD.run || !audioOfflineOk() || !navigator.onLine || m.voice !== curVoice()) return;
  try {
    const { miss } = await audioMissing(m.voice);
    if (miss.length && (!m.done || miss.length <= TOPUP_MAX)) downloadAudio();
  } catch (e) {}
}

/* ---------------- утилиты ---------------- */
const el = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.random() * (i + 1) | 0;[a[i], a[j]] = [a[j], a[i]]; } return a; };
const pick = (a, n) => shuffle(a.slice()).slice(0, n);
const catName = (id) => (S.cats.find(c => c.id === id) || { name: id }).name;
/* Значок раздела словаря — цветной, из открытого набора Fluent Emoji (Microsoft,
   лицензия MIT), файлы лежат в icons/cat. Разделы у всех языков одни и те же,
   поэтому файл называется по идентификатору раздела и общий код обходится без
   таблицы соответствий. */
const catIcon = (id) => `<img class="cat-ic" src="icons/cat/${encodeURIComponent(id)}.svg" alt="" loading="lazy">`;
const plural = (n, a, b, c) => { const m = n % 100, k = n % 10; return n + ' ' + (m > 10 && m < 20 ? c : k === 1 ? a : k > 1 && k < 5 ? b : c); };

function toast(msg) {
  $$('.toast').forEach(t => t.remove());
  const t = el(`<div class="toast">${esc(msg)}</div>`);
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2200);
}

/* ---------------- значки ----------------
   Свой набор вместо эмодзи: эмодзи рисует система, они разные на разных
   устройствах и выдают чужой стиль. Здесь один язык формы: сетка 24×24,
   только контур, скруглённые концы, ничего лишнего. Цвет наследуется от
   текста, поэтому значок сам подстраивается под тему и под акцент. */
const ICONS = {
  play:    '<path d="M8.5 5.6v12.8L19 12z"/>',
  pause:   '<path d="M9.3 5.5v13M14.7 5.5v13"/>',
  eye:     '<path d="M2.6 12S6.2 6.2 12 6.2 21.4 12 21.4 12 17.8 17.8 12 17.8 2.6 12 2.6 12z"/><circle cx="12" cy="12" r="2.7"/>',
  keyboard:'<rect x="2.6" y="6" width="18.8" height="12" rx="2.4"/><path d="M6.4 10h.01M9.8 10h.01M13.2 10h.01M16.6 10h.01M6.4 13.4h.01M9.8 13.4h.01M13.2 13.4h.01M16.6 13.4h.01M8.6 16.4h6.8"/>',
  grid:    '<rect x="3.2" y="3.2" width="7.6" height="7.6" rx="1.6"/><rect x="13.2" y="3.2" width="7.6" height="7.6" rx="1.6"/><rect x="3.2" y="13.2" width="7.6" height="7.6" rx="1.6"/><rect x="13.2" y="13.2" width="7.6" height="7.6" rx="1.6"/>',
  bulb:    '<path d="M12 3a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.2 1.1 2h5a2.6 2.6 0 0 1 1.1-2A6 6 0 0 0 12 3z"/><path d="M9.8 19h4.4M10.7 21.3h2.6"/>',
  check:   '<path d="M4.8 12.6 9.6 17.4 19.2 6.9"/>',
  cross:   '<path d="M6.4 6.4 17.6 17.6M17.6 6.4 6.4 17.6"/>',
  right:   '<path d="M4.5 12h14.2M12.8 6.1 18.7 12l-5.9 5.9"/>',
  left:    '<path d="M19.5 12H5.3M11.2 6.1 5.3 12l5.9 5.9"/>',
  again:   '<path d="M20.4 12a8.4 8.4 0 1 1-2.5-6"/><path d="M20.8 3.8v5.6h-5.6"/>',
  moon:    '<path d="M20.2 14.6A8.6 8.6 0 0 1 9.4 3.8a8.6 8.6 0 1 0 10.8 10.8z"/>',
  sun:     '<circle cx="12" cy="12" r="4.2"/><path d="M12 2.4v2.3M12 19.3v2.3M4.2 4.2l1.6 1.6M18.2 18.2l1.6 1.6M2.4 12h2.3M19.3 12h2.3M4.2 19.8l1.6-1.6M18.2 5.8l1.6-1.6"/>',
  cap:     '<path d="M12 4 2.6 8.9 12 13.8l9.4-4.9z"/><path d="M6.6 11.2v4.5c0 1.7 2.4 3 5.4 3s5.4-1.3 5.4-3v-4.5"/>',
  book:    '<path d="M4 4.6h5.4A2.6 2.6 0 0 1 12 7.2v12.6a2.1 2.1 0 0 0-2.1-1.6H4z"/><path d="M20 4.6h-5.4A2.6 2.6 0 0 0 12 7.2v12.6a2.1 2.1 0 0 1 2.1-1.6H20z"/>',
  sliders: '<path d="M3 7h9M16 7h5M3 12h13M20 12h1M3 17h5M12 17h9"/><circle cx="14" cy="7" r="2"/><circle cx="18" cy="12" r="2"/><circle cx="10" cy="17" r="2"/>',
  folder:  '<path d="M3.2 7.4a2 2 0 0 1 2-2h3.6l2 2.6h8a2 2 0 0 1 2 2v7.6a2 2 0 0 1-2 2H5.2a2 2 0 0 1-2-2z"/>',
  spark:   '<path d="M10.2 3.2 12 8.4l5.2 1.8-5.2 1.8-1.8 5.2-1.8-5.2L3.2 10.2 8.4 8.4z"/><path d="M17.8 15.2l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/>',
  refresh: '<path d="M20.4 11.2A8.4 8.4 0 0 0 5.9 6.4M3.6 12.8a8.4 8.4 0 0 0 14.5 4.8"/><path d="M20.8 5.4v5.8h-5.8M3.2 18.6v-5.8H9"/>',
  shuffle: '<path d="M4 8.6h11.6a3.6 3.6 0 0 1 0 7.2H7.6"/><path d="M6.6 6 4 8.6 6.6 11.2M10.2 13.2 7.6 15.8l2.6 2.6"/>',
  target:  '<circle cx="12" cy="12" r="8.4"/><circle cx="12" cy="12" r="4.4"/><circle cx="12" cy="12" r=".9"/>',
  done:    '<circle cx="12" cy="12" r="8.4"/><path d="M8.3 12.3l2.6 2.6 4.9-5.4"/>',
  trophy:  '<path d="M7.6 4.6h8.8v4.6a4.4 4.4 0 0 1-8.8 0z"/><path d="M7.6 6.2H5.1v1.5a3.2 3.2 0 0 0 2.9 3.2M16.4 6.2h2.5v1.5a3.2 3.2 0 0 1-2.9 3.2"/><path d="M12 13.6v3.4M8.4 19.6h7.2"/>',
  clip:    '<path d="M9 4.6H7a2 2 0 0 0-2 2v12.4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V6.6a2 2 0 0 0-2-2h-2"/><rect x="9" y="2.6" width="6" height="4" rx="1.3"/>',
  translate: '<path d="M3.8 5.6h8.4M8 3.6v2M5.6 5.6c.7 2.9 2.7 5.1 5.6 6.3M10.4 5.6c-.7 2.9-2.7 5.1-5.6 6.3"/><path d="M12.6 20.4l3.9-9 3.9 9M14 17.2h5"/>',
  copy:    '<rect x="8.6" y="8.6" width="11" height="11" rx="2.2"/><path d="M15.4 8.6V6.6a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2.2"/>',
  chart:   '<path d="M4.4 19.6h15.2M7.6 16.4v-4.8M12 16.4V7.2M16.4 16.4V9.9"/>',
  abc:     '<path d="M2.8 16.4 6.4 7.2l3.6 9.2M4 13.6h4.8"/><path d="M13.6 7.2h3.5a2.3 2.3 0 0 1 0 4.6h-3.5zM13.6 11.8h4a2.3 2.3 0 0 1 0 4.6h-4z"/>',
  burst:   '<circle cx="12" cy="12" r="3.2"/><path d="M12 2.6v3.2M12 18.2v3.2M2.6 12h3.2M18.2 12h3.2M5.3 5.3l2.3 2.3M16.4 16.4l2.3 2.3M18.7 5.3l-2.3 2.3M7.6 16.4l-2.3 2.3"/>',
  leaf:    '<path d="M20.4 3.8c0 9.2-5.6 13.4-11.2 13.4a6.1 6.1 0 0 1 0-12.2c4.1 0 6.1-1 11.2-1.2z"/><path d="M4.4 20.2C7 15.4 11.2 12.2 15.8 10.2"/>',
  thumb:   '<path d="M7.2 10.6H5a1.6 1.6 0 0 0-1.6 1.6v6.6A1.6 1.6 0 0 0 5 20.4h2.2z"/><path d="M7.2 10.6 11.4 3.4a2.2 2.2 0 0 1 2.2 2.2v3.6h4.7a2 2 0 0 1 2 2.4l-1.4 6.4a2 2 0 0 1-2 1.6H7.2z"/>',
  fire:    '<path d="M12 21c3.6 0 6.4-2.7 6.4-6 0-4.6-4.4-6.6-3.9-11-2.6 1.5-4.1 4-4.1 6.1 0 1.5-1 2-1.6 1.2-.7-1-.9-2-.9-2.9C6.3 9.9 5.6 12.2 5.6 15c0 3.3 2.8 6 6.4 6z"/>',
  down:    '<path d="M12 3.6v11.2M8 10.8l4 4 4-4"/><path d="M4.6 16.2v2.2a2 2 0 0 0 2 2h10.8a2 2 0 0 0 2-2v-2.2"/>',
  up:      '<path d="M12 14.8V3.6M8 7.6l4-4 4 4"/><path d="M4.6 16.2v2.2a2 2 0 0 0 2 2h10.8a2 2 0 0 0 2-2v-2.2"/>',
  search:  '<circle cx="10.8" cy="10.8" r="6.4"/><path d="M15.6 15.6l4.8 4.8"/>',
  sort:    '<path d="M4 6.5h10M4 12h7M4 17.5h4"/><path d="M18 5.5v13M14.8 15.3l3.2 3.2 3.2-3.2"/>',
  warn:    '<path d="M12 3.6 21 19.6H3z"/><path d="M12 9.8v4.2M12 17h.01"/>',
  clock:   '<circle cx="12" cy="12" r="8.6"/><path d="M12 6.8V12l3.4 2"/>',
  info:    '<circle cx="12" cy="12" r="8.6"/><path d="M12 11.2v5M12 7.9h.01"/>',
  cloud:   '<path d="M7.2 18.6h10a4.2 4.2 0 0 0 .7-8.35A6 6 0 0 0 6.4 9.3a4.7 4.7 0 0 0 .8 9.3z"/>',
};
/* значок вставляется в разметку строкой; размер задаётся из CSS кеглем места,
   куда он попал, поэтому один и тот же значок годится и для кнопки, и для строки */
const ico = (n, cls) => `<svg class="icn${cls ? ' ' + cls : ''}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n] || ''}</svg>`;

/* ---------------- роутер ---------------- */
const ROUTES = {};
/* нижняя панель: три раздела, остальные экраны — вложенные в них */
const TAB_OF = {
  home: 'home', learn: 'home', review: 'home', mixed: 'home', browse: 'home',
  cats: 'home', welcome: 'home', grammar: 'home', lessons: 'home', lesson: 'home',
  dict: 'dict', dictcat: 'dict',
  menu: 'menu', settings: 'menu', alphabet: 'menu', stats: 'menu', about: 'menu',
};
function go(route) {
  S.route = route; S.session = null;
  if (route !== 'lesson') S.quiz = null;
  const tab = TAB_OF[route] || 'home';
  $$('.tab').forEach(b => b.classList.toggle('on', b.dataset.go === tab));
  window.scrollTo(0, 0);
  render();
}
function render() {
  closeCopyMenu();
  const main = $('#main');
  main.innerHTML = '';
  main.appendChild(ROUTES[S.route]());
  if (!S.backAnim) main.firstElementChild.classList.add('fade');
  S.backAnim = false;
  const c = counts();
  const badge = $('#b-due');
  if (badge) badge.hidden = !(c.due || c.fresh);
}

/* шапка вложенного раздела: возврат туда, откуда пришли */
/* Заголовок вложенного экрана. Значок передаётся отдельным доводом и вставляется
   как есть: сам заголовок всегда экранируется, поэтому склеивать их в одну строку
   нельзя — разметка значка напечаталась бы текстом. */
function subHead(title, back, mark) {
  return `<div class="sub-head">
    <button class="back-link" data-back="${back || 'home'}">‹ Назад</button>
    <h1>${mark ? mark + ' ' : ''}${esc(title)}</h1></div>`;
}
function bindSubHead(box) {
  const b = box.querySelector('[data-back]');
  if (b) b.onclick = () => go(b.dataset.back);
}

/* ---------------- меню ---------------- */
ROUTES.menu = function () {
  // Подписи остались только там, где они показывают состояние (автоозвучка, тема):
  // пересказ названия пункта ничего не добавлял.
  const box = el(`<div>
    <div class="page-head"><div><h1>Меню</h1></div></div>

    <div class="menu-card">
      <button class="menu-row" data-go="settings">
        <span class="mi">${ico('sliders')}</span>
        <span class="mt"><b>Настройки</b></span>
        <span class="ma">›</span></button>
      <button class="menu-row" data-go="stats">
        <span class="mi accent">${ico('chart')}</span>
        <span class="mt"><b>Подробная статистика</b></span>
        <span class="ma">›</span></button>
      <button class="menu-row" data-go="alphabet">
        <span class="mi gold">${ico('abc')}</span>
        <span class="mt"><b>Алфавит</b></span>
        <span class="ma">›</span></button>
    </div>

    <div class="menu-card" style="margin-top:16px">
      <button class="menu-row" id="m-sound">
        <span class="mi">${ico(S.prog.set.autoplay ? 'play' : 'pause')}</span>
        <span class="mt"><b>Автоозвучка</b>
          <i>${S.prog.set.autoplay ? 'слово произносится при показе' : 'выключена, кнопка проигрывания работает'}</i></span>
        <span class="ma">${S.prog.set.autoplay ? 'вкл' : 'выкл'}</span></button>
      <button class="menu-row" data-go="about">
        <span class="mi">ℹ️</span>
        <span class="mt"><b>Источники и лицензии</b></span>
        <span class="ma">›</span></button>
      <button class="menu-row" id="m-theme">
        <span class="mi">${ico(document.documentElement.dataset.theme === 'dark' ? 'moon' : 'sun')}</span>
        <span class="mt"><b>Тема</b><i>${themePref() === 'system' ? 'как в системе' : themePref() === 'dark' ? 'тёмная' : 'светлая'}</i></span>
        <span class="ma">›</span></button>
    </div>

    <p class="sub" style="margin-top:20px;text-align:center">
      Словарь: ${S.words.length} лексем, ${S.trainable.length} в тренировках · озвучка Microsoft ${L.ttsTag}
    </p>
  </div>`);
  $$('[data-go]', box).forEach(b => b.onclick = () => go(b.dataset.go));
  box.querySelector('#m-sound').onclick = () => {
    S.prog.set.autoplay = !S.prog.set.autoplay;
    saveProgress(); render();
    toast(S.prog.set.autoplay ? 'Автоозвучка включена' : 'Автоозвучка выключена');
  };
  box.querySelector('#m-theme').onclick = () => {
    const order = ['system', 'dark', 'light'];
    const next = order[(order.indexOf(themePref()) + 1) % order.length];
    localStorage.setItem(THEME_KEY, next);
    applyTheme(); render();
  };
  return box;
};

/* ---------------- источники ---------------- */
ROUTES.about = function () {
  const core = S.words.filter(w => w.src === 'core').length;
  const box = el(`<div>
    ${subHead('Источники и лицензии', 'menu')}
    <div class="card" style="line-height:1.6;font-size:14px">
      <h2>Словарь</h2>
      <p class="sub" style="margin-bottom:14px">${S.words.length} лексем. Из них ${core} написаны вручную
      для этого приложения, остальные извлечены из русского Викисловаря и переработаны:
      отобраны по употребимости, очищены от узкой терминологии и имён собственных,
      разложены по темам и уровням.</p>
      <p class="sub" style="margin-bottom:14px">Материалы Викисловаря распространяются по лицензии
      <a href="https://creativecommons.org/licenses/by-sa/4.0/deed.ru" target="_blank" rel="noopener">CC BY-SA 4.0</a>
      — с указанием авторства и сохранением условий. Источник:
      <a href="https://ru.wiktionary.org" target="_blank" rel="noopener">ru.wiktionary.org</a>.
      Извлечение выполнено через <a href="https://kaikki.org" target="_blank" rel="noopener">kaikki.org</a>.
      Этот словарь — производная работа и распространяется на тех же условиях.</p>

      <h2>Частотность и уровни</h2>
      <p class="sub" style="margin-bottom:14px">Уровни A1–C1 расставлены по тому, насколько часто слово
      встречается в живом языке. Использованы корпуса
      <a href="https://wortschatz.uni-leipzig.de" target="_blank" rel="noopener">Leipzig Corpora Collection</a>
      ${L.about.corpus}</p>

      ${L.about.tts}

      <h2>Значки и шрифт</h2>
      <p class="sub">Значки разделов словаря и картинки азбуки — из открытого набора
      Fluent Emoji (Microsoft, лицензия MIT). Остальные значки интерфейса нарисованы
      для этого приложения. Надпись на заставке построена по шрифту Noto
      (Google, лицензия SIL Open Font License 1.1).</p>

      <h2>Проверка</h2>
      <p class="sub">${L.about.check}</p>
    </div>
  </div>`);
  bindSubHead(box);
  return box;
};

/* ---------------- первый запуск: дневная норма ---------------- */
ROUTES.welcome = function () {
  const total = S.trainable.length;
  const plans = [
    [5,  'Спокойно',   'по 10–15 минут в день'],
    [10, 'Обычный темп', 'около 20 минут в день'],
    [15, 'Интенсивно', 'примерно полчаса в день'],
    [20, 'Быстро',     '40 минут и больше'],
    [30, 'Максимум',   'час в день, для отпуска или подготовки'],
  ];
  const months = (n) => {
    const m = Math.round(total / n / 30);
    return m < 12 ? plural(m, 'месяц', 'месяца', 'месяцев')
                  : (total / n / 365).toFixed(1).replace('.', ',') + ' года';
  };
  const box = el(`<div class="trainer" style="max-width:720px">
    <div style="text-align:center;margin-bottom:26px">
      <div style="font-size:46px" class="${L.script}">${L.name}</div>
      <h1 style="margin:10px 0 6px">Сколько новых слов учить в день?</h1>
      <p class="sub">В словаре ${total} слов и выражений с озвучкой. Норму можно поменять в любой момент в настройках.</p>
    </div>
    <div class="cats-grid" style="grid-template-columns:repeat(auto-fill,minmax(200px,1fr))">
      ${plans.map(([n, name, hint]) => `
        <button class="cat-card" data-n="${n}" style="text-align:left">
          <div class="top"><span class="ic" style="font-size:26px;font-weight:750;color:var(--accent)">${n}</span>
            <div><div class="nm">${name}</div><div class="cnt">${hint}</div></div></div>
          <div class="cat-legend"><span>весь словарь за ${months(n)}</span></div>
        </button>`).join('')}
    </div>
    <div class="card" style="margin-top:16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap">
      <span style="font-size:14px">Свой вариант:</span>
      <input type="number" id="own" min="1" max="200" value="12" style="width:90px">
      <span class="sub" style="margin:0">слов в день</span>
      <button class="btn primary" id="own-go" style="margin-left:auto">Начать</button>
    </div>
  </div>`);
  const start = (n) => {
    S.prog.set.newPerDay = Math.max(1, Math.min(200, n));
    S.prog.onboarded = true;
    saveProgress();
    toast(`Дневная норма: ${plural(S.prog.set.newPerDay, 'слово', 'слова', 'слов')}`);
    go('home');
  };
  $$('[data-n]', box).forEach(b => b.onclick = () => start(+b.dataset.n));
  $('#own-go', box).onclick = () => start(+$('#own', box).value || 12);
  $('#own', box).onkeydown = (e) => { if (e.key === 'Enter') start(+e.target.value || 12); };
  return box;
};

/* ---------------- главная ---------------- */
ROUTES.home = function () {
  const c = counts(), t = dayRec(today());
  const goalNew = S.prog.set.newPerDay;
  const unfinished = pendingDrill().length;         // взяли, но ещё ни разу не ответили верно
  const portion = loadLearn();                      // прерванная порция новых слов
  const inIntro = portion && portion.phase === 'intro' && portion.i < portion.queue.length;
  /* У слова три статуса: изучается, выучено, уже знаю. Не знаешь слово — значит,
     оно изучается, поэтому в цель дня идёт каждое новое слово, взятое в изучение.
     Одними нажатиями «учить» день всё равно не засчитать: серия и день занятий
     считаются только по ответам. */
  const donePct = goalNew ? Math.min(100, Math.round(t.started / goalNew * 100)) : 0;

  // кружки текущей недели
  const mon = startOfWeek(new Date());
  const week = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map((nm, i) => {
    const d = new Date(mon); d.setDate(d.getDate() + i);
    const key = dateKey(d), rec = S.prog.days[key];
    return { nm, key, active: dayActive(rec),
             today: key === today(), future: d > new Date() };
  });

  const box = el(`<div>
    <div class="home-grid">
      <div>
        <h2 class="sect">Интервальное повторение</h2>
        <div class="menu-card">
          <button class="menu-row" data-go="cats">
            <span class="mi">${ico('folder')}</span>
            <span class="mt"><b>Выбрано ${plural(S.prog.set.cats.length, 'категория', 'категории', 'категорий')}</b>
              <i>${poolWords().length} слов в работе · уровни ${S.prog.set.levels.join(' ')}</i></span>
            <span class="ma">›</span></button>
          <button class="menu-row" data-act="learn">
            <span class="mi accent">${ico('spark')}</span>
            <span class="mt"><b>${inIntro ? 'Продолжить порцию' : unfinished ? 'Продолжить начатое' : 'Учить новые слова'}</b>
              <i>${inIntro
                ? `Новое слово ${portion.toTrain.length + 1} из ${portion.target}`
                : unfinished
                ? `${plural(unfinished, 'новое слово ждёт', 'новых слова ждут', 'новых слов ждут')} первого повторения`
                : `Взято сегодня: ${goalText(t.started, goalNew)}`}</i></span>
            <span class="ma">${inIntro ? portion.target - portion.toTrain.length : unfinished || newLeftToday() || ''} ›</span></button>
          <button class="menu-row" data-act="review">
            <span class="mi gold">${ico('refresh')}</span>
            <span class="mt"><b>Повторить слова</b>
              <i>Слов для повторения: ${c.due}${t.rev ? ` · сегодня повторено ${t.rev}` : ''}</i></span>
            <span class="ma">${c.due || ''} ›</span></button>
          <button class="menu-row" data-act="mixed">
            <span class="mi green">${ico('bulb')}</span>
            <span class="mt"><b>Смешанный режим</b>
              <i>Новые слова и повторение вперемешку</i></span>
            <span class="ma">›</span></button>
          ${S.grammar.length ? `<button class="menu-row" data-go="grammar">
            <span class="mi slate">${ico('book')}</span>
            <span class="mt"><b>Грамматика</b>
              <i>Пройдено ${S.grammar.reduce((n, t) => n + lessonsDone(t), 0)} из ${S.grammar.reduce((n, t) => n + t.lessons.length, 0)} уроков</i></span>
            <span class="ma">›</span></button>` : ''}
        </div>

        <h2 class="sect">Дополнительно <i>не влияет на статистику</i></h2>
        <div class="menu-card">
          <button class="menu-row" data-act="browse">
            <span class="mi">${ico('shuffle')}</span>
            <span class="mt"><b>Пролистать слова</b><i>Просмотр карточек без оценок</i></span>
            <span class="ma">›</span></button>
        </div>
      </div>

      <div>
        <div class="card">
          <div class="ring-wrap">
            <div class="ring">
              <svg width="106" height="106" viewBox="0 0 106 106">
                <circle cx="53" cy="53" r="45" fill="none" stroke="var(--surface-2)" stroke-width="9"/>
                <circle cx="53" cy="53" r="45" fill="none" stroke="var(--accent)" stroke-width="9" stroke-linecap="round"
                  stroke-dasharray="${(2 * Math.PI * 45).toFixed(1)}"
                  stroke-dashoffset="${(2 * Math.PI * 45 * (1 - donePct / 100)).toFixed(1)}"/>
              </svg>
              <div class="val" title="В цель идёт каждое новое слово, взятое в изучение">
                <b class="num">${donePct}%</b><span>цель дня</span></div>
            </div>
            <div class="goal-list">
              <div class="goal-row"><span>Взято в изучение</span><b>${goalText(t.started, goalNew)}</b></div>
              <div class="goal-row"><span>Выучено</span><b>${t.new}</b></div>
              <div class="goal-row"><span>Уже знаю</span><b>${t.known}</b></div>
            </div>
          </div>
          <div class="week">${week.map(d => `
            <div class="wd ${d.active ? 'on' : ''} ${d.today ? 'now' : ''} ${d.future ? 'future' : ''}">
              <span>${d.nm}</span></div>`).join('')}</div>
          <div class="tiles">
            <div class="tile"><b class="num">${plural(streakNow(), 'день', 'дня', 'дней')}</b><span>вы учите слова</span></div>
            <div class="tile"><b class="num">${plural(Math.max(S.prog.best || 0, streakNow()), 'день', 'дня', 'дней')}</b><span>рекорд подряд</span></div>
          </div>
        </div>
      </div>
    </div>

    <div class="grid stats-grid" style="margin:16px 0">
      <div class="stat green"><div class="n num">${c.mastered}</div><div class="l">Выучено</div>
        <div class="bar"><i style="width:${(c.mastered / c.total * 100).toFixed(1)}%"></i></div></div>
      <div class="stat orange"><div class="n num">${c.learning}</div><div class="l">Изучается</div>
        <div class="bar"><i style="width:${(c.learning / c.total * 100).toFixed(1)}%"></i></div></div>
      <div class="stat purple"><div class="n num">${c.known}</div><div class="l">Уже знаю</div>
        <div class="bar"><i style="width:${(c.known / c.total * 100).toFixed(1)}%"></i></div></div>
      <div class="stat blue"><div class="n">${c.learning + c.mastered + c.known}<small>/ ${c.total}</small></div>
        <div class="l">Охвачено из словаря</div>
        <div class="bar"><i style="width:${((c.learning + c.mastered + c.known) / c.total * 100).toFixed(1)}%"></i></div></div>
    </div>

    <div class="chart-card">
      <h3>Активность за 14 дней</h3>
      <p class="cap">Сколько слов за день перешло в каждый статус · листается вбок</p>
      <div class="chart-scroll"><canvas id="home-chart" height="158"></canvas></div>
      <div class="legend">
        <span><i class="dot" style="background:var(--gold)"></i>Взято в изучение</span>
        <span><i class="dot" style="background:var(--green)"></i>Выучено</span>
        <span><i class="dot" style="background:var(--slate)"></i>Уже знаю</span>
      </div>
    </div>
  </div>`);
  $$('[data-act]', box).forEach(b => b.onclick = () => { S.session = null; go(b.dataset.act); });
  $$('[data-go]', box).forEach(b => b.onclick = () => go(b.dataset.go));
  setTimeout(() => drawActivity($('#home-chart'), statsBuckets('day', 14)), 0);
  return box;
};

/* ---------------- незаконченное повторение ----------------
   Сессия повторения жила только в памяти вкладки. iOS выгружает приложение,
   пока оно в фоне, и после возвращения счётчик начинался заново, хотя слова
   были не пройдены: со стороны это выглядело как обнуление на ровном месте
   (особенно заметно ночью — приложение стоит открытым, а утром оно уже другое).
   Сами слова при этом не терялись: оценка каждого сохраняется сразу.
   Здесь сохраняется только ход сессии — очередь и счётчики. */
function saveSession(s) {
  if (!s || s.kind !== 'review') return;
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify({
      kind: s.kind, ids: s.queue.map(w => w.id), i: s.i, right: s.right, wrong: s.wrong,
      total: s.total, words: s.words, left: [...s.left], missed: [...s.missed], at: Date.now(),
    }));
  } catch (e) { /* переполненное хранилище не должно ломать занятие */ }
}
function dropSession() { try { localStorage.removeItem(SESSION_KEY); } catch (e) {} }
function loadSession(kind) {
  let d;
  try { d = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch (e) { return null; }
  // Через полсуток продолжать уже нечего: слова успели уйти на новый срок,
  // и человек возвращается не к прерванному занятию, а к новому.
  if (!d || d.kind !== kind || Date.now() - d.at > 12 * 3600e3) return null;
  const queue = d.ids.map(id => S.byId.get(id)).filter(Boolean);
  if (d.i >= queue.length) return null;              // сессия и так была пройдена
  return { kind, queue, i: d.i, right: d.right, wrong: d.wrong, total: d.total, words: d.words,
           left: new Set(d.left), missed: new Set(d.missed), method: null, hist: [] };
}

/* Порция новых слов тоже жила только в памяти. Стоило iOS выгрузить приложение
   или открыть «Словарь» — и при возвращении вместо оставшихся слов порции сразу
   начиналось первое повторение уже взятых: порция из двадцати обрывалась на
   пятом слове. Теперь ход порции сохраняется, и она продолжается с того же места. */
function saveLearn(s) {
  if (!s || s.kind !== 'learn') return;
  flushProgress();                         // порция и прогресс записываются вместе
  try {
    localStorage.setItem(LEARN_KEY, JSON.stringify({
      phase: s.phase, ids: s.queue.map(w => w.id), i: s.i, target: s.target,
      took: s.toTrain.map(w => w.id), at: Date.now(),
    }));
  } catch (e) { /* переполненное хранилище не должно ломать занятие */ }
}
function dropLearn() { try { localStorage.removeItem(LEARN_KEY); } catch (e) {} }
function loadLearn() {
  let d;
  try { d = JSON.parse(localStorage.getItem(LEARN_KEY) || 'null'); } catch (e) { return null; }
  if (!d || Date.now() - d.at > 12 * 3600e3) return null;
  const get = (ids) => (ids || []).map(id => S.byId.get(id)).filter(Boolean);
  const took = get(d.took);
  if (d.phase === 'intro') {
    // ещё не показанные слова должны оставаться новыми: их могли взять в словаре
    const all = get(d.ids);
    const queue = all.slice(0, d.i).concat(all.slice(d.i).filter(w => wp(w.id).s === 'new'));
    const inQueue = new Set(queue.map(w => w.id));
    return { kind: 'learn', phase: 'intro', queue, i: d.i, target: d.target, toTrain: took,
             pool: newQueue().filter(w => !inQueue.has(w.id)), poolIdx: 0, hist: [] };
  }
  // первое повторение: остаются слова порции, ещё не названные верно
  const wait = new Set(pendingDrill().map(w => w.id));
  const left = took.filter(w => wait.has(w.id));
  if (!left.length) return null;
  return { kind: 'learn', phase: 'drill', queue: [], i: 0, target: d.target, toTrain: took,
           drill: shuffle(left), pending: new Set(left.map(w => w.id)), hist: [] };
}

/* ---------------- шаг назад: снимок состояния и откат ---------------- */
function snapshot(w) {
  const t = today();
  return {
    id: w.id,
    prev: S.prog.w[w.id] ? JSON.parse(JSON.stringify(S.prog.w[w.id])) : null,
    day: JSON.parse(JSON.stringify(dayRec(t))),
    pend: [...(S.prog.pend || [])],        // иначе шаг назад снова терял недозакреплённое слово
    date: t,
    streak: S.prog.streak, lastActive: S.prog.lastActive,
  };
}
function restore(snap) {
  if (snap.prev) S.prog.w[snap.id] = snap.prev; else delete S.prog.w[snap.id];
  S.prog.days[snap.date] = snap.day;
  if (snap.pend) S.prog.pend = [...snap.pend];
  S.prog.streak = snap.streak; S.prog.lastActive = snap.lastActive;
  saveProgress();
}
/* шапка тренажёра: прогресс, подпись и кнопка возврата к предыдущему слову */
function trainerHead(o) {
  const can = S.session && S.session.hist && S.session.hist.length;
  return `<div class="progress-line"><i style="width:${o.progress * 100}%"></i></div>
    <div class="trainer-head">
      <button class="btn ghost sm back-btn" ${can ? '' : 'disabled'} title="Backspace">← Назад</button>
      <p class="sub">${esc(o.title)}</p>
      <span class="head-spacer"></span>
    </div>`;
}
function bindBack(box) {
  const b = box.querySelector('.back-btn');
  if (b) b.onclick = () => stepBack();
}
function stepBack() {
  const s = S.session;
  if (!s || !s.hist || !s.hist.length) return;
  const h = s.hist.pop();
  restore(h.snap);
  s.method = null;
  s.i = h.i;
  if (h.phase) s.phase = h.phase;
  if (h.tookAt != null && s.toTrain) s.toTrain.splice(h.tookAt, 1);
  if (h.topUp && s.queue && s.poolIdx) { s.queue.pop(); s.poolIdx--; }
  if (h.phase === 'drill' && s.pending && s.drill && s.drill[h.i]) s.pending.add(s.drill[h.i].id);
  if (h.right) s.right--;
  if (h.wrong) s.wrong--;
  if (h.newDone && s.newDone) s.newDone--;
  if (s.left && h.leftHad !== undefined) h.leftHad ? s.left.add(h.snap.id) : s.left.delete(h.snap.id);
  if (s.missed && h.missedHad !== undefined) h.missedHad ? s.missed.add(h.snap.id) : s.missed.delete(h.snap.id);
  saveSession(s); saveLearn(s);
  render();
}

/* Свайпы по карточке: вправо — знаю/вспомнил, влево — не знаю/учить.
   Мышью работает тоже, но основной сценарий — телефон. */
function bindSwipe(card, o) {
  if (!card) return;
  card.querySelectorAll(':scope > .swipe-badge').forEach(b => b.remove());
  card.style.transform = ''; card.style.opacity = '';
  const badge = el('<div class="swipe-badge"></div>');
  card.appendChild(badge);
  let x0 = 0, y0 = 0, dx = 0, active = false, fired = false;
  const start = (x, y) => { x0 = x; y0 = y; dx = 0; active = true; card.style.transition = 'none'; };
  const move = (x, y) => {
    if (!active || fired) return;
    dx = x - x0;
    if (Math.abs(y - y0) > Math.abs(dx) + 12) return;      // вертикальная прокрутка — не мешаем
    card.style.transform = `translateX(${dx}px) rotate(${dx / 45}deg)`;
    badge.textContent = dx > 0 ? o.rightLabel : o.leftLabel;
    badge.className = 'swipe-badge ' + (dx > 0 ? 'right' : 'left');
    badge.style.opacity = String(Math.min(1, Math.abs(dx) / 90));
  };
  const end = () => {
    if (!active || fired) return;
    active = false;
    card.style.transition = 'transform .25s ease, opacity .25s ease';
    if (Math.abs(dx) > 70) {
      fired = true;
      if (S.prog.set.invertSwipe) dx = -dx;
      card.style.transform = `translateX(${dx > 0 ? 520 : -520}px) rotate(${dx > 0 ? 14 : -14}deg)`;
      card.style.opacity = '0';
      const go = dx > 0 ? o.onRight : o.onLeft;
      setTimeout(go, 150);
    } else {
      card.style.transform = '';
      badge.style.opacity = '0';
    }
  };
  card.addEventListener('touchstart', (e) => start(e.touches[0].clientX, e.touches[0].clientY), { passive: true });
  card.addEventListener('touchmove', (e) => move(e.touches[0].clientX, e.touches[0].clientY), { passive: true });
  card.addEventListener('touchend', end);
  card.addEventListener('touchcancel', end);
  card.addEventListener('mousedown', (e) => { start(e.clientX, e.clientY); e.preventDefault(); });
  window.addEventListener('mousemove', (e) => active && move(e.clientX, e.clientY));
  window.addEventListener('mouseup', end);
}

/* Что происходит после ответа.

   Переход только по явному нажатию. Автопереход уводил с экрана раньше, чем
   человек успевал заметить, верным был ответ или нет, — а именно в этот момент
   и запоминается слово. Смахивание здесь тоже убрано: случайный жест смахивал
   красный ответ, не дав его разглядеть.

   При верном ответе кнопка называется «Я запомнил» — это осознанное
   подтверждение, а не просто перелистывание. При неверном есть только
   «Повторить ещё раз»: слово в любом случае вернётся в этой же сессии.
   В карточке повторения этой панели нет: там вердикт всегда за человеком,
   и после проверки остаётся та же пара кнопок «вспомнил / не вспомнил». */
function afterAnswer(box, card, ok, w, done) {
  const panel = el(`<div class="after-answer ${ok ? 'ok' : 'no'}">
    ${ok
      ? `<button class="btn ghost" data-a="again">↺ Показать ещё раз</button>
         <button class="btn success" data-a="next">${ico('check')} Я запомнил</button>`
      : `<button class="btn primary block" data-a="again">↺ Повторить ещё раз</button>`}
  </div>`);
  const go = (again) => { panel.remove(); done(again); };
  const next = panel.querySelector('[data-a=next]');
  if (next) next.onclick = () => go(false);
  // при ошибке слово возвращается само, просить об этом ещё раз не нужно
  panel.querySelector('[data-a=again]').onclick = () => go(ok);
  box.appendChild(panel);
  S.session.keys = (e) => {
    if (e.key === 'Enter' || e.code === 'Space') { e.preventDefault(); go(ok ? false : false); }
  };
}

/* ---------------- общие элементы тренировок ---------------- */
function wordCardHTML(w, opts = {}) {
  const tr = S.prog.set.translit ? `<div class="word-tr">${esc(w.tr)}</div>` : '';
  return `<div class="word-card">
    <span class="lvl">${w.lvl}</span>
    <span class="cat">${catIcon(w.cats[0])} ${esc(catName(w.cats[0]))}</span>
    <div class="word-ka ka">${opts.hideKa ? '•••' : esc(w.ka)}</div>
    ${opts.hideKa ? '' : tr}
    <button class="speak ${opts.bigSpeak ? 'lg' : ''}" title="Произношение (пробел)">${ico('play')}</button>
    ${opts.ru ? `<div class="word-ru">${esc(w.ru)}</div>` : ''}
  </div>`;
}
/* Ассоциация для запоминания: подсказка по созвучию. Необязательный слой —
   если для слова её нет, тренировка работает ровно как раньше. */
function mnemoHTML(w) {
  if (!hasMnemo(w)) return '';           // нет ассоциации — нет и кнопки
  return `<div class="mnemo-wrap">
    <button class="btn ghost sm mnemo-btn">${ico('bulb')} Ассоциация</button>
    <div class="mnemo" hidden></div>
  </div>`;
}
function bindMnemo(root, w) {
  const btn = root.querySelector('.mnemo-btn');
  if (!btn) return;
  const box = root.querySelector('.mnemo');
  btn.onclick = () => {
    const text = (S.mnemo || {})[w.ka];
    box.hidden = false;
    box.innerHTML = `${ico('bulb')} ${esc(text)}`;
    btn.disabled = true;
  };
}
function hasMnemo(w) { return !!(S.mnemo || {})[w.ka]; }

/* Перевод под глазком. Карточка должна сперва дать шанс вспомнить слово самому:
   если перевод виден сразу, проверки знания не получается — глаз читает его раньше,
   чем успеваешь вспомнить. Тот же приём, что глазок в режиме повторения. */
function revealHTML(text, label = 'Показать перевод') {
  return `<div class="reveal">
    <button class="btn ghost sm reveal-btn">${ico('eye')} ${label}</button>
    <div class="word-ru reveal-text" hidden>${esc(text)}</div>
  </div>`;
}
/* Примеры употребления. В карточке знакомства их до трёх: столько, сколько
   нашлось живых предложений с этим словом. У каждого своя озвучка и свой
   перевод, свёрнутый до нажатия — иначе глаз читает русский раньше, чем
   разбирает само предложение. */
function examplesHTML(w) {
  const list = (S.examples || {})[w.id];
  if (!list || !list.length) return '';
  const mark = (t) => esc(t).replace(esc(w.ka), `<b>${esc(w.ka)}</b>`);
  return `<div class="examples">${list.map((p, i) => `
    <div class="ex">
      <button class="ex-toggle" data-i="${i}"><i></i><span>${mark(p[0])}</span></button>
      ${audioUrl(p[0]) ? `<button class="ex-play" data-i="${i}" title="Послушать">${ico('play')}</button>` : ''}
      <div class="ex-ru" hidden>${esc(p[1])}</div>
    </div>`).join('')}</div>`;
}
function bindExamples(root, w) {
  const list = (S.examples || {})[w.id] || [];
  $$('.ex-toggle', root).forEach(b => b.onclick = () => {
    const box = b.parentElement.querySelector('.ex-ru');
    box.hidden = !box.hidden;
    b.classList.toggle('open', !box.hidden);
  });
  $$('.ex-play', root).forEach(b => b.onclick = (e) => {
    e.stopPropagation();
    speak(list[+b.dataset.i][0]);
  });
}

/* Примеры после ответа — во всех упражнениях, не только при знакомстве со словом.
   Встают под карточкой, чтобы не сдвигать кнопки оценки, и появляются только
   после ответа: до него предложение с переводом подсказало бы значение. */
function appendExamples(box, w) {
  if (box.querySelector('.examples-after')) return;
  const html = examplesHTML(w);
  if (!html) return;
  const wrap = el(`<div class="examples-after"><div class="examples-title">Примеры</div>${html}</div>`);
  box.appendChild(wrap);
  bindExamples(wrap, w);
}

function bindReveal(root, after) {
  const btn = root.querySelector('.reveal-btn');
  if (!btn) return () => {};
  const open = () => {
    if (btn.hidden) return;
    btn.hidden = true;
    root.querySelector('.reveal-text').hidden = false;
    if (after) after();
  };
  btn.onclick = open;
  return open;
}


function bindSpeak(root, text) {
  const b = root.querySelector('.speak');
  if (b) b.onclick = () => speak(text);
}

/* Звук не должен выдавать ответ. Если на карточке показано русское слово, а вспомнить
   нужно изучаемое, то произнести его вслух — то же самое, что показать: и автоозвучка,
   и кнопка проигрывания, и пробел молчат, пока ответ не открыт. */
/* Варианты ответа. Если они на изучаемом языке, у каждого своя кнопка проигрывания:
   послушать все четыре полезно и до ответа — на слух слова и путаются чаще
   всего, — а какой из них верный, звук не выдаёт. Для русских переводов
   кнопки нет: озвучки для них не существует. */
function optionsHTML(options, field, numbered) {
  const playable = field === 'ka';
  return `<div class="options">${options.map((x, i) => {
    const label = numbered ? `${i + 1}. ${esc(x[field])}` : esc(x[field]);
    const btn = `<button class="opt ${playable ? 'ka' : ''}" data-i="${i}">${label}</button>`;
    if (!playable || !audioUrl(x.ka)) return btn;
    return `<div class="opt-row">${btn}` +
           `<button class="opt-play" data-p="${i}" title="Послушать">${ico('play')}</button></div>`;
  }).join('')}</div>`;
}
/* Долгое нажатие на вариант после ответа (или правый клик мышью) — всплывает
   плашка, как в мессенджерах: «Скопировать» кладёт слово с варианта в буфер,
   «Перевести» показывает под вариантом его перевод. Так можно разобрать и
   неверные варианты — что они значили. До ответа плашки нет: нажатие на
   вариант — это сам ответ. */
function bindOptionCopy(root, options, field) {
  $$('.opt', root).forEach(b => {
    let timer = null, x0 = 0, y0 = 0;
    const open = () => {
      const x = options[+b.dataset.i];
      openOptionMenu(b, x[field], b.querySelector('.opt-sub') ? null : () => showOptionTranslation(b, x, field));
    };
    const cancel = () => { clearTimeout(timer); timer = null; };
    b.addEventListener('pointerdown', (e) => {
      if (!b.classList.contains('done')) return;
      x0 = e.clientX; y0 = e.clientY;
      cancel();
      timer = setTimeout(() => { timer = null; open(); }, 450);
    });
    b.addEventListener('pointermove', (e) => {
      if (timer && Math.hypot(e.clientX - x0, e.clientY - y0) > 10) cancel();   // это прокрутка
    });
    b.addEventListener('pointerup', cancel);
    b.addEventListener('pointercancel', cancel);
    b.addEventListener('contextmenu', (e) => {
      if (!b.classList.contains('done')) return;
      e.preventDefault(); cancel(); open();
    });
  });
}
function showOptionTranslation(b, x, field) {
  const sub = field === 'ka'
    ? `<span class="opt-sub">${esc(x.ru)}</span>`
    : `<span class="opt-sub ${L.script}">${esc(x.ka)}${S.prog.set.translit ? ` · <i>${esc(x.tr)}</i>` : ''}</span>`;
  b.insertAdjacentHTML('beforeend', sub);
}

let copyMenu = null;
function closeCopyMenu() {
  if (!copyMenu) return;
  copyMenu.remove(); copyMenu = null;
  document.removeEventListener('pointerdown', copyOutside, true);
  window.removeEventListener('scroll', closeCopyMenu, true);
}
function copyOutside(e) { if (copyMenu && !copyMenu.contains(e.target)) closeCopyMenu(); }
function openOptionMenu(anchor, text, onTranslate) {
  closeCopyMenu();
  copyMenu = el(`<div class="copy-menu" role="menu">
    <button type="button" data-a="copy">${ico('copy')}<span>Скопировать</span></button>
    ${onTranslate ? `<button type="button" data-a="tr">${ico('translate')}<span>Перевести</span></button>` : ''}
  </div>`);
  document.body.appendChild(copyMenu);
  const r = anchor.getBoundingClientRect(), w = copyMenu.offsetWidth, h = copyMenu.offsetHeight;
  copyMenu.style.left = Math.min(Math.max(12, r.right - w - 8), window.innerWidth - w - 12) + 'px';
  // над плашкой, а если сверху нет места — под ней
  copyMenu.style.top = (r.top - h - 8 > 12 ? r.top - h - 8 : r.bottom + 8) + 'px';
  $('[data-a=copy]', copyMenu).onclick = () => {
    copyText(text).then(
      () => toast(`Скопировано: ${text.length > 40 ? text.slice(0, 40) + '…' : text}`),
      () => toast('Не удалось скопировать'));
    closeCopyMenu();
  };
  const tr = $('[data-a=tr]', copyMenu);
  if (tr) tr.onclick = () => { onTranslate(); closeCopyMenu(); };
  setTimeout(() => {                                   // не ловим то же касание, что открыло плашку
    document.addEventListener('pointerdown', copyOutside, true);
    window.addEventListener('scroll', closeCopyMenu, true);
  });
}
function copyText(t) {
  if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(t);
  return new Promise((ok, fail) => {                   // старые WebView без Clipboard API
    const ta = el('<textarea readonly style="position:fixed;opacity:0"></textarea>');
    ta.value = t; document.body.appendChild(ta); ta.select();
    const done = document.execCommand && document.execCommand('copy');
    ta.remove(); done ? ok() : fail();
  });
}

/* Слово, транслитерация и перевод в карточке: долгое нажатие (на ПК — правая
   кнопка) открывает то же меню «Скопировать». Выделять текст в карточке нельзя:
   её смахивают, и выделение перебивало бы жест. Заглушки не копируются. */
const WORD_COPY = '.word-card .word-ka, .word-card .word-ru, .word-card .word-tr';
const NO_COPY = new Set(['•••', 'Послушайте слово']);
(function bindWordCopy() {
  let timer = null, x0 = 0, y0 = 0;
  const target = (e) => {
    const t = e.target.closest && e.target.closest(WORD_COPY);
    const s = t && t.textContent.trim();
    return s && !NO_COPY.has(s) ? t : null;
  };
  const open = (t) => openOptionMenu(t, t.textContent.trim());
  const cancel = () => { clearTimeout(timer); timer = null; };
  document.addEventListener('pointerdown', (e) => {
    cancel();
    const t = target(e);
    if (!t) return;
    x0 = e.clientX; y0 = e.clientY;
    timer = setTimeout(() => { timer = null; open(t); }, 450);
  });
  document.addEventListener('pointermove', (e) => {
    if (timer && Math.hypot(e.clientX - x0, e.clientY - y0) > 10) cancel();   // это смахивание
  });
  document.addEventListener('pointerup', cancel);
  document.addEventListener('pointercancel', cancel);
  document.addEventListener('contextmenu', (e) => {
    const t = target(e);
    if (!t) return;
    e.preventDefault(); cancel(); open(t);
  });
})();

function bindOptionPlay(root, options) {
  $$('.opt-play', root).forEach(b => b.onclick = (e) => {
    e.stopPropagation();
    speak(options[+b.dataset.p].ka);
  });
}

function holdAudio(box) {
  const b = box.querySelector('.speak');
  if (b) b.hidden = true;
}
function releaseAudio(box) {
  const b = box.querySelector('.speak');
  if (b) b.hidden = false;
}
/* Значимые корни перевода — чтобы не подсунуть синоним правильного ответа */
function ruStems(text) {
  return new Set(String(text).toLowerCase().replace(/[^а-яёa-z]+/g, ' ').split(' ')
    .filter(x => x.length > 3).map(x => x.slice(0, 5)));
}

/* Подбор похожих, но однозначно неверных вариантов:
   та же тема → близкий уровень → та же часть речи → похожая длина и употребимость. */
function distractors(w, field, n = 3) {
  const targetStems = ruStems(w.ru);
  const lvl = LEVELS.indexOf(w.lvl);
  const usable = (x) => {
    if (x.id === w.id || !x.q) return false;
    if (x[field] === w[field] || x.ru === w.ru || x.ka === w.ka) return false;
    for (const st of ruStems(x.ru)) if (targetStems.has(st)) return false;  // синонимы отсекаем
    return true;
  };
  const multi = w.ka.includes(' ');
  const score = (x) =>
      -Math.abs(LEVELS.indexOf(x.lvl) - lvl) * 10
      + (x.pos && w.pos && x.pos === w.pos ? 14 : 0)
      + (x.ka.includes(' ') === multi ? 12 : 0)      // слово к слову, фраза к фразе
      - Math.abs(x.ru.length - w.ru.length) * 0.25
      - Math.abs(Math.log10(x.f || 0.3) - Math.log10(w.f || 0.3)) * 4
      + Math.random() * 9;                       // лёгкая случайность: варианты не повторяются

  // 1) своя тема, 2) свой уровень, 3) весь тренируемый словарь — каскад до заполнения
  const seen = new Set([w.id]);
  let cands = [];
  for (const c of w.cats) for (const x of (S.byCat.get(c) || [])) {
    if (!seen.has(x.id) && usable(x)) { seen.add(x.id); cands.push(x); }
  }
  if (cands.length < n * 4) {
    for (const x of S.trainable) {
      if (x.lvl === w.lvl && !seen.has(x.id) && usable(x)) { seen.add(x.id); cands.push(x); }
      if (cands.length >= n * 6) break;
    }
  }
  if (cands.length < n) {
    for (const x of S.trainable) {
      if (!seen.has(x.id) && usable(x)) { seen.add(x.id); cands.push(x); }
      if (cands.length >= n * 4) break;
    }
  }
  cands.sort((a, b) => score(b) - score(a));
  const best = cands.slice(0, Math.max(n, Math.min(10, cands.length)));
  const out = shuffle(best).slice(0, n);
  // страховка: вариантов всегда ровно n
  if (out.length < n) {
    for (const x of shuffle(S.trainable.slice())) {
      if (out.length >= n) break;
      if (!out.includes(x) && x.id !== w.id && x[field] !== w[field]) out.push(x);
    }
  }
  return out;
}
function answerGrade(w, ok, drill) {
  const p = Object.assign({}, wp(w.id));
  const t = today();
  // Закрепление — это первое знакомство, а не повторение: считать его повторением
  // значило бы показывать «сегодня повторено 6», когда режим повторения не открывали.
  if (p.lr !== t && !drill) { dayRec(t).rev++; p.lr = t; }
  if (p.s === 'mastered') {
    // слово уже выучено: это поддерживающая проверка, а не путь к освоению
    if (ok) { p.d = Date.now() + REFRESH_NEXT; }
    else { p.s = 'learning'; p.r = Math.max(2, masterReps() - 2); p.d = Date.now() + 10 * 60e3; p.e = (p.e || 0) + 1; }
  } else if (ok) {
    p.r = (p.r || 0) + 1;
    if (p.r >= masterReps()) { p.s = 'mastered'; p.d = Date.now() + REFRESH_FIRST; dayRec(t).new++; }
    else { p.s = 'learning'; p.d = Date.now() + STEPS[Math.min(p.r, STEPS.length - 1)]; }
  } else {
    p.e = (p.e || 0) + 1;
    p.r = Math.max(0, (p.r || 0) - 1);
    p.s = 'learning'; p.d = Date.now() + 10 * 60e3;
  }
  dayRec(t).ans = (dayRec(t).ans || 0) + 1;
  touchStreak(); setWp(w.id, p);
  return p;
}

/* ---------------- новые слова ---------------- */
ROUTES.learn = function () {
  if (!S.session || S.session.kind !== 'learn') {
    S.session = loadLearn();              // прерванная порция — с того же слова
    if (S.session) return S.session.phase === 'intro' ? learnIntro() : learnDrill();
    const unfinished = pendingDrill();
    if (unfinished.length) {              // сначала доводим до конца начатое
      S.session = { kind: 'learn', queue: [], i: 0, toTrain: unfinished.slice(), phase: 'drill',
                    drill: shuffle(unfinished), hist: [],
                    pending: new Set(unfinished.map(w => w.id)) };
      saveLearn(S.session);
      return learnDrill();
    }
    const q = newQueue();
    if (!q.length) return emptyScreen(ico('spark'), 'Новых слов нет',
      'В выбранных категориях и уровнях всё уже пройдено. Добавьте категории или уровни — и новые слова появятся.',
      'Выбрать категории', () => go('cats'));
    const left = newLeftToday();
    if (left <= 0 && !S.extraNew) {
      return emptyScreen(ico('target'), 'Дневная норма выполнена',
        `Сегодня взято в изучение ${plural(dayRec(today()).started, 'новое слово', 'новых слова', 'новых слов')}. ` +
        'Можно повторить пройденное или продолжить сверх нормы.',
        'Повторять', () => go('review'),
        'Учить сверх нормы', () => { S.extraNew = true; S.batch = null; go('learn'); });
    }
    // Размер порции спрашиваем каждый раз: дневная норма — это план на день,
    // а сколько слов взять прямо сейчас, зависит от того, сколько есть времени.
    if (!S.batch) return batchPicker(q.length, left);
    const size = Math.min(q.length, Math.max(1, S.batch));
    S.batch = null;
    // В порции считаются слова, которые вы будете учить. Отмеченное «уже знаю»
    // места в ней не занимает — на его место подставляется следующее из запаса,
    // иначе порция из десяти знакомых слов заканчивалась, не начав ничего учить.
    S.session = { kind: 'learn', queue: q.slice(0, size), pool: q, poolIdx: size,
                  target: size, i: 0, toTrain: [], phase: 'intro' };
    saveLearn(S.session);
  }
  const s = S.session;
  if (s.phase === 'intro') return learnIntro();
  return learnDrill();
};

/* Сколько новых слов взять прямо сейчас. По умолчанию предлагается остаток
   дневной нормы, но человек волен взять меньше или больше — норма остаётся
   планом на день, а не ограничением на один заход. */
function batchPicker(available, left) {
  const suggested = Math.max(1, Math.min(left > 0 ? left : 10, available));
  const sizes = [...new Set([5, 10, 15, 20, suggested])]
    .filter(n => n >= 1 && n <= available).sort((a, b) => a - b);
  const done = dayRec(today()).started;
  const box = el(`<div class="trainer" style="max-width:560px">
    ${subHead('Новая порция', 'home')}
    <div style="text-align:center;margin:6px 0 22px">
      <h1 style="margin:0 0 6px">Сколько слов возьмём?</h1>
      <p class="sub">По дневной норме взято ${goalText(done, S.prog.set.newPerDay)} ·
        доступно ${plural(available, 'новое слово', 'новых слова', 'новых слов')}</p>
    </div>
    <div class="cats-grid" style="grid-template-columns:repeat(auto-fill,minmax(150px,1fr))">
      ${sizes.map(n => `
        <button class="cat-card" data-n="${n}" style="text-align:left">
          <div class="top"><span class="ic" style="font-size:26px;font-weight:750;color:var(--accent)">${n}</span>
            <div><div class="nm">${n === suggested ? 'Как по норме' : 'слов'}</div>
              <div class="cnt">${n === suggested ? 'остаток на сегодня' : '&nbsp;'}</div></div></div>
        </button>`).join('')}
    </div>
    <div class="card" style="margin-top:16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap">
      <span style="font-size:14px">Своё число:</span>
      <input type="number" id="own" min="1" max="${available}" value="${suggested}" style="width:90px">
      <button class="btn primary" id="own-go" style="margin-left:auto">Начать</button>
    </div>
  </div>`);
  const start = (n) => { S.batch = Math.max(1, Math.min(available, n || suggested)); render(); };
  bindSubHead(box);
  $$('[data-n]', box).forEach(b => b.onclick = () => start(+b.dataset.n));
  $('#own-go', box).onclick = () => start(+$('#own', box).value);
  $('#own', box).onkeydown = (e) => { if (e.key === 'Enter') start(+e.target.value); };
  return box;
}

function learnIntro() {
  const s = S.session, w = s.queue[s.i];
  if (!w) {
    if (!s.toTrain.length) { S.session = null; dropLearn(); return ROUTES.learn(); }
    s.phase = 'drill'; s.i = 0; s.drill = shuffle(s.toTrain.slice()); s.hist = [];
    saveLearn(s);
    return learnDrill();
  }
  const taken = s.toTrain.length;
  return newWordCard(w, {
    progress: taken / s.target,
    title: `Новое слово ${taken + 1} из ${s.target}`,
    onPick: (a) => {
      const snap = snapshot(w);
      s.hist = s.hist || [];
      // если слово знакомо, дотягиваем очередь следующим из запаса
      const short = s.toTrain.length + (s.queue.length - s.i - 1) < s.target;
      const topUp = a === 'known' && short && s.poolIdx < s.pool.length;
      // индекс, по которому слово встанет в список на закрепление, — чтобы шаг назад
      // мог его оттуда убрать; раньше откат вставлял слово повторно и оно задваивалось
      s.hist.push({ snap, i: s.i, phase: 'intro', topUp,
                    tookAt: a === 'learn' ? s.toTrain.length : null });
      applyNewWordChoice(w, a);
      if (a === 'learn') s.toTrain.push(w);
      if (topUp) s.queue.push(s.pool[s.poolIdx++]);
      s.i++; saveLearn(s); render();
    },
  });
}

/* что происходит с новым словом после выбора */
function applyNewWordChoice(w, a) {
  if (a === 'known') {
    setWp(w.id, { s: 'known', r: 0, d: 0, lr: today(), e: 0 });
    dayRec(today()).known++;
  } else {
    setWp(w.id, { s: 'learning', r: 0, d: Date.now() + STEPS[0], lr: null, e: 0 });
    dayRec(today()).started++;
    markPending(w.id, true);
  }
  saveProgress();
}

/* Карточка знакомства со словом: только «уже знаю» или «учить». */
function newWordCard(w, o) {
  const box = el(`<div class="trainer">
    ${trainerHead(o)}
    <div class="word-card new-card">
      <div class="rep-label"><i class="new"></i>новое слово
        <span class="cat">${catIcon(w.cats[0])} ${esc(catName(w.cats[0]))}</span></div>
      <div class="word-ka ka">${esc(w.ka)}</div>
      ${S.prog.set.translit ? `<div class="word-tr">${esc(w.tr)}</div>` : ''}
      <button class="speak" title="Произношение (пробел)">${ico('play')}</button>
      ${revealHTML(w.ru)}
      <div id="ex-slot" hidden>${examplesHTML(w)}</div>
      ${mnemoHTML(w)}
      <div class="grade-row">
        <button data-a="known"><b>Уже знаю</b><span>больше не показывать</span></button>
        <button data-a="learn"><b>Учить это слово</b><span>вернётся на повторение</span></button>
      </div>
    </div>
  </div>`);
  bindSpeak(box, w.ka);
  bindMnemo(box, w);
  bindBack(box);
  const exSlot = $('#ex-slot', box);
  // примеры открываются вместе с переводом: до него они подсказали бы значение
  const reveal = bindReveal(box, () => {
    if (exSlot && exSlot.firstElementChild) { exSlot.hidden = false; bindExamples(exSlot, w); }
  });
  if (S.prog.set.autoplay) setTimeout(() => speak(w.ka), 180);
  // Второе касание двойного тапа попадало уже в следующую карточку и брало
  // слово, которое человек даже не увидел. Первые полсекунды карточка глуха.
  let used = false;
  const born = Date.now();
  const act = (a) => { if (used || Date.now() - born < 500) return; used = true; o.onPick(a); };
  box.querySelector('[data-a=known]').onclick = () => act('known');
  box.querySelector('[data-a=learn]').onclick = () => act('learn');
  bindSwipe(box.querySelector('.word-card'), {
    rightLabel: 'Учить', leftLabel: 'Уже знаю',
    onRight: () => act('learn'), onLeft: () => act('known'),
  });
  S.session.keys = (e) => {
    if (e.key === '1') act('known');
    else if (e.key === '2') act('learn');
    else if (e.key === 'Enter') { e.preventDefault(); reveal(); }
    else if (e.key === 'Backspace') { e.preventDefault(); stepBack(); }
    else if (e.code === 'Space') { e.preventDefault(); speak(w.ka); }
  };
  return box;
}

function learnDrill() {
  const s = S.session, w = s.drill[s.i];
  if (!s.pending) s.pending = new Set(s.drill.map(x => x.id));
  if (!w) {
    const n = s.toTrain.length;
    S.session = null; dropLearn();
    return emptyScreen(ico('burst'), 'Порция пройдена!',
      `Взято в изучение: ${plural(n, 'слово', 'слова', 'слов')}. Они вернутся на повторение по расписанию.`,
      'Следующая порция', () => { S.batch = null; go('learn'); }, 'На главную', () => go('home'));
  }
  // чередуем направления: изучаемый → русский, затем русский → изучаемый
  const mode = s.i % 2 === 0 ? 'ka2ru' : 'ru2ka';
  const left = s.pending.size;
  return exerciseChoice(w, mode, {
    title: `Первое повторение · осталось ${plural(left, 'слово', 'слова', 'слов')} · ` +
           `${mode === 'ka2ru' ? 'выберите перевод' : L.ask.choice}`,
    progress: (s.drill.length - left) / s.drill.length,
    onDone: (ok, again) => {
      s.hist = s.hist || [];
      s.hist.push({ snap: snapshot(w), i: s.i, phase: 'drill' });
      answerGrade(w, ok, true);
      // Первый верный ответ снимает отметку «ждёт первого повторения»: слово больше
      // не предлагается кнопкой «Продолжить начатое». Отдельным статусом или
      // счётчиком это не считается — слово как было, так и остаётся «изучается».
      if (ok && (S.prog.pend || []).includes(w.id)) markPending(w.id, false);
      // первое повторение не заканчивается, пока каждое слово не будет названо верно
      if (ok) s.pending.delete(w.id); else s.drill.push(w);
      if (again && ok) { s.drill.push(w); s.pending.add(w.id); }
      s.i++; saveLearn(s); render();
    },
  });
}

/* ---------------- повторение ---------------- */
ROUTES.review = function () {
  if (!S.session || S.session.kind !== 'review') {
    S.session = loadSession('review');               // продолжаем прерванное занятие
  }
  if (!S.session) {
    dropSession();
    // берём всё, что пора повторить: ограничивать заход смысла нет —
    // выйти можно в любой момент, прерванное занятие продолжится с того же места
    const q = dueQueue();
    if (!q.length) {
      const c = counts();
      const nextDue = S.words.map(w => wp(w.id)).filter(p => p.s === 'learning' && p.d > Date.now())
        .sort((a, b) => a.d - b.d)[0];
      const when = nextDue ? formatIn(nextDue.d - Date.now()) : null;
      return emptyScreen(ico('refresh'), 'Повторять пока нечего',
        when ? `Ближайшее повторение через ${when}. Пока можно взять новые слова.`
             : 'Возьмите новые слова — и они появятся здесь на повторение.',
        c.fresh ? 'Учить новые слова' : 'К категориям', () => go(c.fresh ? 'learn' : 'cats'));
    }
    // Считаем слова, а не карточки: слово с ошибкой выходит несколько раз,
    // и «15 из 19» читалось бы как девятнадцать слов, которых не было.
    S.session = { kind: 'review', queue: shuffle(q), i: 0, right: 0, wrong: 0, total: q.length, method: null,
                  words: q.length, left: new Set(q.map(w => w.id)), missed: new Set() };
  }
  const s = S.session, w = s.queue[s.i];
  if (!w) {
    const words = s.words, missed = s.missed.size;
    S.session = null; dropSession();
    return emptyScreen(ico(missed ? 'done' : 'trophy'), 'Повторение завершено',
      `Повторено ${plural(words, 'слово', 'слова', 'слов')}` +
      (missed ? ` · сразу вспомнили ${words - missed}, с ошибкой ${missed}`
              : ' — все с первого раза'),
      'Ещё повторять', () => go('review'), 'На главную', () => go('home'));
  }
  const p = wp(w.id);
  const rep = p.r || 0;
  const opts = {
    title: s.left.size < s.words
      ? `Повторено ${s.words - s.left.size} из ${plural(s.words, 'слова', 'слов', 'слов')}`
      : `К повторению: ${plural(s.words, 'слово', 'слова', 'слов')}`,
    progress: (s.words - s.left.size) / s.words,
    backwards: rep % 2 === 1,            // чередуем: изучаемый→русский, затем русский→изучаемый
    reps: rep,
    onDone: (ok, again) => {
      s.hist = s.hist || [];
      s.hist.push({ snap: snapshot(w), i: s.i, right: ok, wrong: !ok,
                    leftHad: s.left.has(w.id), missedHad: s.missed.has(w.id) });
      const res = answerGrade(w, ok);
      ok ? s.right++ : s.wrong++;
      ok ? s.left.delete(w.id) : s.missed.add(w.id);
      if (res.s === 'mastered') toast(`«${w.ka}» выучено полностью!`);
      // Слово не покидает сессию, пока не будет названо верно: иначе повторение
      // заканчивалось с неотработанными ошибками — ровно то же правило, что в
      // закреплении новых слов. Возвращается в конец очереди, а не сразу.
      if (!ok || again) { s.queue.push(w); s.total++; }
      s.i++; saveSession(s); render();
    },
  };
  const setting = S.prog.set.reviewMode || 'choose';
  opts.mastered = p.s === 'mastered';
  if (setting === 'choose') return exerciseReview(w, opts);
  const useRecall = setting === 'recall' || (setting === 'mix' && s.i % 2 === 0);
  if (useRecall) return exerciseRecall(w, opts);
  const mode = ['ka2ru', 'ru2ka', 'listen', 'ka2ru', 'build'][Math.min(rep, 4)];
  return mode === 'build' ? exerciseBuild(w, opts) : exerciseChoice(w, mode, opts);
};

/* ---------------- смешанный режим ---------------- */
ROUTES.mixed = function () {
  const st = S.prog.set;
  if (!S.session || S.session.kind !== 'mixed') {
    const left = S.extraNew ? st.newPerDay : newLeftToday();
    const fresh = newQueue().slice(0, Math.max(0, Math.min(left, st.newPerDay)));
    const due = dueQueue();
    if (!fresh.length && !due.length) {
      return emptyScreen(ico('leaf'), 'На сегодня всё',
        'Новых слов по норме больше нет, и повторять пока нечего. Возвращайтесь позже — или добавьте категории.',
        'К категориям', () => go('cats'), 'На главную', () => go('home'));
    }
    // вперемешку: новое слово примерно на каждые три повторения
    const queue = [];
    const R = due.slice(), N = fresh.slice();
    while (R.length || N.length) {
      for (let k = 0; k < 3 && R.length; k++) queue.push({ type: 'review', w: R.shift() });
      if (N.length) queue.push({ type: 'new', w: N.shift() });
    }
    S.session = { kind: 'mixed', queue, i: 0, right: 0, wrong: 0, total: queue.length, hist: [],
                  newWords: fresh.length, words: due.length, newDone: 0,
                  left: new Set(due.map(w => w.id)), missed: new Set() };
  }
  const s = S.session, item = s.queue[s.i];
  if (!item) {
    const { newWords, words, missed } = { ...s, missed: s.missed.size };
    S.session = null;
    return emptyScreen(ico('done'), 'Занятие завершено',
      (() => {
        const parts = [newWords ? `новых слов: ${newWords}` : '',
                       words ? `повторено: ${plural(words, 'слово', 'слова', 'слов')}` : '',
                       missed ? `с ошибкой: ${missed}` : ''].filter(Boolean).join(' · ');
        return parts.charAt(0).toUpperCase() + parts.slice(1);
      })(),
      'Ещё', () => go('mixed'), 'На главную', () => go('home'));
  }
  const w = item.w;
  // прогресс по словам: карточек больше, чем слов, — слово с ошибкой выходит снова
  const allWords = s.newWords + s.words;
  const doneWords = s.newDone + (s.words - s.left.size);
  const head = { progress: allWords ? doneWords / allWords : 0,
                 title: `Пройдено ${doneWords} из ${plural(allWords, 'слова', 'слов', 'слов')}` };
  if (item.type === 'new') {
    return newWordCard(w, Object.assign({}, head, {
      onPick: (a) => {
        s.hist.push({ snap: snapshot(w), i: s.i, newDone: true });
        applyNewWordChoice(w, a);
        s.newDone++;
        s.i++; render();
      },
    }));
  }
  const p = wp(w.id), rep = p.r || 0;
  return exerciseReview(w, Object.assign({}, head, {
    reps: rep, backwards: rep % 2 === 1, mastered: p.s === 'mastered',
    onDone: (ok, again) => {
      s.hist.push({ snap: snapshot(w), i: s.i, right: ok, wrong: !ok,
                    leftHad: s.left.has(w.id), missedHad: s.missed.has(w.id) });
      const res = answerGrade(w, ok);
      ok ? s.right++ : s.wrong++;
      ok ? s.left.delete(w.id) : s.missed.add(w.id);
      if (res.s === 'mastered') toast(`«${w.ka}» выучено полностью!`);
      if (!ok || again) { s.queue.push({ type: 'review', w }); s.total++; }
      s.i++; render();
    },
  }));
};

/* ---------------- раздел грамматики ----------------
   Грамматика — список тем (L.grammar), у каждой свой файл с уроками. Уроки лежат
   в данных, а не в коде: общий код не знает, о каком языке они и сколько их.
   Тема появляется в списке, только когда её уроки готовы: пустые пункты «скоро»
   человеку ничего не дают. Порядок вопросов и вариантов задан при сборке файла,
   поэтому урок выглядит одинаково при каждом открытии — это его свойство,
   а не случайность: к вопросу можно вернуться и увидеть тот же вопрос.
   Прогресс живёт в общем объекте прогресса, значит попадает и в резервную копию. */
const lessonProg = (id) => S.prog.les[id] || { read: 0, best: 0, tries: 0 };
const lessonDone = (id) => lessonProg(id).best >= LESSON_PASS;
const LESSON_PASS = 8;                       // сколько верных из десяти считается сдачей

function lessonsDone(topic) {
  return (topic ? topic.lessons : []).filter(l => lessonDone(l.id)).length;
}
const curTopic = () => S.grammar[S.topic] || null;

ROUTES.grammar = function () {
  if (!S.grammar.length) { go('home'); return el('<div></div>'); }
  const rows = S.grammar.map((t, i) => {
    const done = lessonsDone(t), total = t.lessons.length;
    return `<button class="les-row${done === total ? ' done' : ''}" data-topic="${i}">
      <span class="les-n">${done === total ? ico('check') : i + 1}</span>
      <span class="les-t"><b>${esc(t.title)}</b><i>Пройдено ${done} из ${total} уроков</i></span>
      <span class="ma">›</span></button>`;
  }).join('');
  const box = el(`<div>
    ${subHead('Грамматика', 'home')}
    <div class="menu-card">${rows}</div>
  </div>`);
  bindSubHead(box);
  $$('[data-topic]', box).forEach(b => b.onclick = () => { S.topic = +b.dataset.topic; go('lessons'); });
  return box;
};

ROUTES.lessons = function () {
  const data = curTopic();
  if (!data) { go('grammar'); return el('<div></div>'); }
  const total = data.lessons.length, done = lessonsDone(data);
  const rows = data.lessons.map((l) => {
    const p = lessonProg(l.id);
    const ok = lessonDone(l.id);
    const state = ok ? `пройден · ${p.best} из 10`
                     : p.tries ? `лучший результат ${p.best} из 10`
                     : p.read ? 'прочитан, тест не сдан' : 'не начат';
    return `<button class="les-row${ok ? ' done' : ''}" data-les="${esc(l.id)}">
      <span class="les-n">${ok ? ico('check') : l.n}</span>
      <span class="les-t"><b>${esc(l.title)}</b><i>${esc(l.short)} · ${state}</i></span>
      <span class="ma">›</span></button>`;
  }).join('');
  const box = el(`<div>
    ${subHead(data.title, 'grammar')}
    <p class="sub" style="margin:-4px 2px 16px">${esc(data.lead)}</p>
    <div class="les-total">
      <div class="bar"><i style="width:${total ? done / total * 100 : 0}%"></i></div>
      <span>Пройдено ${done} из ${total}</span>
    </div>
    <div class="menu-card">${rows}</div>
  </div>`);
  bindSubHead(box);
  $$('[data-les]', box).forEach(b => b.onclick = () => { S.lessonId = b.dataset.les; go('lesson'); });
  return box;
};

function lessonBlocks(l) {
  return l.blocks.map(([kind, body]) => {
    if (kind === 'h') return `<h3 class="les-h">${esc(body)}</h3>`;
    if (kind === 'p') return `<p class="les-p">${esc(body)}</p>`;
    if (kind === 'note') return `<div class="les-note">${esc(body)}</div>`;
    if (kind === 'ex') return `<div class="les-ex">${body.map(([ka, tr, ru], i) => `
      <div class="lex">
        <div class="lex-ka">
          <b class="${L.script}">${esc(ka)}</b>
          ${audioUrl(ka) ? `<button class="lex-play" data-p="${i}" title="Послушать">${ico('play')}</button>` : ''}
        </div>
        ${S.prog.set.translit ? `<div class="lex-tr">${esc(tr)}</div>` : ''}
        <div class="lex-ru">${esc(ru)}</div>
      </div>`).join('')}</div>`;
    if (kind === 't') {
      const [head, rows] = body;
      return `<div class="les-table"><table>
        <thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead>
        <tbody>${rows.map(r => `<tr>${r.map(([c, native]) => `<td class="${native ? L.script : ''}">${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table></div>`;
    }
    return '';
  }).join('');
}

ROUTES.lesson = function () {
  const data = curTopic();
  const l = data && data.lessons.find(x => x.id === S.lessonId);
  if (!l) { go('lessons'); return el('<div></div>'); }
  if (S.quiz && S.quiz.id === l.id) return lessonQuiz(l);
  const p = lessonProg(l.id);
  const box = el(`<div>
    ${subHead(`${l.n}. ${l.title}`, 'lessons')}
    <div class="les-body">${lessonBlocks(l)}</div>
    <div class="les-foot">
      <p class="sub">${p.tries ? `Вы уже проходили тест, лучший результат — ${p.best} из 10.`
                               : 'Дальше десять вопросов по этому уроку. Их можно перепроходить.'}</p>
      <button class="btn primary big" id="les-go">${p.tries ? 'Пройти тест ещё раз' : 'Проверить себя'}</button>
    </div>
  </div>`);
  bindSubHead(box);
  // сам факт открытия урока запоминается: список отличает прочитанное от нетронутого
  if (!p.read) { S.prog.les[l.id] = Object.assign({}, p, { read: 1 }); saveProgress(); }
  const ex = [];
  l.blocks.forEach(([kind, body]) => { if (kind === 'ex') ex.push(body); });
  $$('.les-ex', box).forEach((zone, zi) => {
    $$('.lex-play', zone).forEach(b => b.onclick = () => speak(ex[zi][+b.dataset.p][0]));
  });
  $('#les-go', box).onclick = () => { S.quiz = { id: l.id, i: 0, right: 0, answered: null }; render(); };
  return box;
};

function lessonQuiz(l) {
  const q = S.quiz;
  if (q.i >= l.quiz.length) {
    const right = q.right, ok = right >= LESSON_PASS;
    const prev = lessonProg(l.id);
    S.prog.les[l.id] = { read: 1, best: Math.max(prev.best || 0, right), tries: (prev.tries || 0) + 1 };
    saveProgress();
    S.quiz = null;
    return emptyScreen(ico(ok ? 'trophy' : 'refresh'),
      ok ? 'Урок пройден' : 'Ещё не сдан',
      `Верных ответов: ${right} из ${l.quiz.length}.` +
      (ok ? '' : ` Для зачёта нужно ${LESSON_PASS}.`),
      ok ? 'К списку уроков' : 'Пройти ещё раз',
      ok ? () => go('lessons') : () => { S.quiz = { id: l.id, i: 0, right: 0, answered: null }; render(); },
      ok ? 'Перечитать урок' : 'Перечитать урок',
      () => { S.quiz = null; render(); });
  }
  const item = l.quiz[q.i];
  const box = el(`<div class="trainer">
    ${trainerHead({ progress: q.i / l.quiz.length, title: `Вопрос ${q.i + 1} из ${l.quiz.length}` })}
    <div class="word-card quiz-card">
      <div class="rep-label"><i class="two"></i>${esc(l.title)}</div>
      <div class="quiz-q">${esc(item.q)}</div>
      <div class="options" id="qopts">${item.o.map(([o, native], i) => `
        <button class="opt${native ? ' ' + L.script : ''}" data-i="${i}">${esc(o)}</button>`).join('')}</div>
      <div class="quiz-why" id="qwhy" hidden></div>
    </div>
  </div>`);
  // кнопка «назад» шапки в тесте не нужна: шага назад здесь нет
  const back = box.querySelector('.back-btn');
  if (back) { back.disabled = false; back.onclick = () => { S.quiz = null; render(); }; }
  $$('.opt', box).forEach(b => b.onclick = () => {
    if (q.answered !== null) return;
    q.answered = +b.dataset.i;
    const ok = q.answered === item.a;
    if (ok) q.right++;
    $$('.opt', box).forEach((x, i) => {
      x.classList.add('done');
      if (i === item.a) x.classList.add('right');
      else if (x === b) x.classList.add('wrong');
    });
    const why = $('#qwhy', box);
    why.hidden = false;
    why.className = 'quiz-why ' + (ok ? 'ok' : 'no');
    why.innerHTML = `<b>${ok ? 'Верно' : 'Неверно'}</b><span>${esc(item.why)}</span>
      <button class="btn primary block" id="q-next">${q.i + 1 < l.quiz.length ? 'Дальше →' : 'Итог'}</button>`;
    $('#q-next', why).onclick = () => { q.i++; q.answered = null; render(); };
    why.scrollIntoView({ block: 'end', behavior: 'smooth' });
  });
  return box;
}

/* ---------------- пролистать слова (без влияния на прогресс) ---------------- */
ROUTES.browse = function () {
  if (!S.session || S.session.kind !== 'browse') {
    const pool = poolWords().filter(w => w.q);
    if (!pool.length) return emptyScreen(ico('folder'), 'Нет слов для просмотра',
      'Выберите категории и уровни — и слова появятся здесь.', 'К категориям', () => go('cats'));
    S.session = { kind: 'browse', queue: shuffle(pool.slice()), i: 0, hist: [] };
  }
  const s = S.session, w = s.queue[s.i % s.queue.length];
  const p = wp(w.id);
  const box = el(`<div class="trainer">
    ${trainerHead({ progress: (s.i % s.queue.length) / s.queue.length, title: `Просмотр · слово ${s.i + 1}` })}
    <div class="word-card">
      <div class="rep-label"><i class="${p.s === 'mastered' ? 'five' : p.s === 'learning' ? 'two' : 'new'}"></i>
        ${p.s === 'mastered' ? 'выучено' : p.s === 'learning' ? 'изучается' : p.s === 'known' ? 'уже знаю' : 'новое'}
        <span class="cat">${catIcon(w.cats[0])} ${esc(catName(w.cats[0]))}</span></div>
      <div class="word-ka ka">${esc(w.ka)}</div>
      ${S.prog.set.translit ? `<div class="word-tr">${esc(w.tr)}</div>` : ''}
      <button class="speak lg" title="Произношение">${ico('play')}</button>
      ${revealHTML(w.ru)}
      ${mnemoHTML(w)}
    </div>
    <div class="answer-actions">
      <button class="btn ghost" data-a="prev">← Назад</button>
      <button class="btn primary" data-a="next">Дальше →</button>
    </div>
  </div>`);
  bindSpeak(box, w.ka);
  bindMnemo(box, w);
  const revealBrowse = bindReveal(box);
  if (S.prog.set.autoplay) setTimeout(() => speak(w.ka), 180);
  const step = (d) => { s.i = Math.max(0, s.i + d); render(); };
  box.querySelector('[data-a=next]').onclick = () => step(1);
  box.querySelector('[data-a=prev]').onclick = () => step(-1);
  bindSwipe(box.querySelector('.word-card'), {
    rightLabel: '→ дальше', leftLabel: '← назад',
    onRight: () => step(1), onLeft: () => step(-1),
  });
  S.session.keys = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); revealBrowse(); }
    else if (e.key === 'ArrowRight') step(1);
    else if (e.key === 'ArrowLeft') step(-1);
    else if (e.code === 'Space') { e.preventDefault(); speak(w.ka); }
  };
  return box;
};

function formatIn(ms) {
  const m = Math.round(ms / 60e3);
  if (m < 60) return plural(m, 'минуту', 'минуты', 'минут');
  const h = Math.round(m / 60);
  if (h < 24) return plural(h, 'час', 'часа', 'часов');
  return plural(Math.round(h / 24), 'день', 'дня', 'дней');
}

/* ---------------- упражнение: выбор варианта ---------------- */
function exerciseChoice(w, mode, o) {
  const askKa = mode === 'ru2ka';
  const field = askKa ? 'ka' : 'ru';
  const options = shuffle([w, ...distractors(w, field, 3)]);
  const promptHTML = mode === 'listen'
    ? `<div class="word-card"><span class="lvl">${w.lvl}</span>
         <div class="word-ka" style="font-size:30px;color:var(--muted)">Послушайте слово</div>
         <button class="speak lg" title="Повторить">${ico('play')}</button></div>`
    : askKa
      ? `<div class="word-card"><span class="lvl">${w.lvl}</span>
           <span class="cat">${catIcon(w.cats[0])} ${esc(catName(w.cats[0]))}</span>
           <div class="word-ka" style="font-size:30px">${esc(w.ru)}</div>
           <div class="word-tr">${L.ask.choiceTr}</div></div>`
      : wordCardHTML(w, {});
  const box = el(`<div class="trainer">
    ${trainerHead(o)}
    ${promptHTML}
    ${optionsHTML(options, field, true)}
  </div>`);
  bindSpeak(box, w.ka);
  bindOptionPlay(box, options);
  bindOptionCopy(box, options, field);
  if (askKa) holdAudio(box);                      // ответ — изучаемое слово, озвучка назвала бы его
  else if (S.prog.set.autoplay || mode === 'listen') setTimeout(() => speak(w.ka), 200);

  let answered = false;
  const born = Date.now();                        // то же против двойного касания
  const answer = (idx) => {
    if (answered || Date.now() - born < 500) return;
    answered = true;
    const ok = options[idx].id === w.id;
    $$('.opt', box).forEach((b, i) => {
      b.classList.add('done');                     // не отключаем: кнопка ещё должна звучать
      if (options[i].id === w.id) b.classList.add('right');
      else if (i === idx) b.classList.add('wrong');
    });
    releaseAudio(box);                            // ответ открыт — слово можно и нужно услышать
    speak(w.ka);                                  // ровно один раз: два вызова подряд обрывали друг друга
    if (!ok) {
      box.appendChild(el(`<div class="word-card" style="margin-top:14px;padding:18px">
        <div class="word-ka ka" style="font-size:26px;margin:0">${esc(w.ka)}</div>
        <div class="word-tr">${esc(w.tr)}</div>
        <div class="word-ru" style="font-size:17px;margin-top:8px">${esc(w.ru)}</div></div>`));
    }
    afterAnswer(box, null, ok, w, (again) => o.onDone(ok, again));
    appendExamples(box, w);
  };
  $$('.opt', box).forEach(b => b.onclick = () => answer(+b.dataset.i));
  bindBack(box);
  S.session.keys = (e) => {
    if (/^[1-4]$/.test(e.key)) answer(+e.key - 1);
    else if (e.key === 'Backspace') { e.preventDefault(); stepBack(); }
    else if (e.code === 'Space' && !(askKa && !answered)) { e.preventDefault(); speak(w.ka); }
  };
  return box;
}

/* ---------------- упражнение: вспомнил / не вспомнил ---------------- */
function exerciseRecall(w, o) {
  const backwards = o.backwards;                       // true: показываем русский, вспоминаем изучаемый
  const front = backwards
    ? `<div class="word-ka" style="font-size:30px">${esc(w.ru)}</div>
       <div class="word-tr">${L.ask.recall}</div>`
    : `<div class="word-ka ka">${esc(w.ka)}</div>
       ${S.prog.set.translit ? `<div class="word-tr">${esc(w.tr)}</div>` : ''}`;
  const box = el(`<div class="trainer">
    ${trainerHead(o)}
    <div class="word-card">
      <span class="lvl">${w.lvl}</span>
      <span class="cat">${catIcon(w.cats[0])} ${esc(catName(w.cats[0]))}</span>
      ${front}
      <button class="speak lg" title="Произношение (пробел)">${ico('play')}</button>
      <div id="answer" hidden>
        <div class="word-ru">${esc(backwards ? w.ka : w.ru)}</div>
        ${backwards && S.prog.set.translit ? `<div class="word-tr">${esc(w.tr)}</div>` : ''}
        ${backwards ? '' : `<div class="word-tr" style="margin-top:6px">${esc(w.cats.map(catName).join(' · '))}</div>`}
      </div>
    </div>
    <div class="answer-actions" id="stage-show">
      <button class="btn primary block big" data-a="show">Показать ответ</button>
    </div>
    <div id="mnemo-slot" hidden>${mnemoHTML(w)}</div>
    <div class="answer-actions" id="stage-grade" hidden>
      <button class="btn ghost" data-a="no" style="color:var(--clay);border-color:var(--clay)">${ico('cross')} Не вспомнил</button>
      <button class="btn success" data-a="yes">${ico('check')} Вспомнил</button>
    </div>
  </div>`);
  const speakWord = () => speak(w.ka);
  box.querySelector('.speak').onclick = speakWord;
  if (backwards) holdAudio(box);                  // показано русское, вспомнить надо изучаемое
  else if (S.prog.set.autoplay) setTimeout(speakWord, 180);

  let shown = false, done = false;
  const show = () => {
    if (shown) return;
    shown = true;
    $('#answer', box).hidden = false;
    $('#stage-show', box).hidden = true;
    $('#stage-grade', box).hidden = false;
    const slot = $('#mnemo-slot', box);
    if (slot && hasMnemo(w)) { slot.hidden = false; bindMnemo(slot, w); }
    releaseAudio(box);
    if (backwards || !S.prog.set.autoplay) speakWord();
    appendExamples(box, w);
  };
  const grade = (ok) => {
    if (!shown || done) return;
    done = true;
    $$('#stage-grade .btn', box).forEach(b => b.disabled = true);
    o.onDone(ok);
  };
  box.querySelector('[data-a=show]').onclick = show;
  box.querySelector('[data-a=yes]').onclick = () => grade(true);
  box.querySelector('[data-a=no]').onclick = () => grade(false);
  bindSwipe(box.querySelector('.word-card'), {
    rightLabel: '✓ Вспомнил', leftLabel: '✗ Не вспомнил',
    // свайп сразу оценивает, но ответ успевает показаться — чтобы было видно, верно ли вспомнил
    onRight: () => { show(); setTimeout(() => grade(true), 700); },
    onLeft: () => { show(); setTimeout(() => grade(false), 1400); },
  });
  bindBack(box);
  S.session.keys = (e) => {
    if (e.code === 'Space' && !(backwards && !shown)) { e.preventDefault(); speakWord(); }
    else if (e.key === 'Backspace') { e.preventDefault(); stepBack(); }
    else if (!shown && (e.key === 'Enter' || e.key === '3')) show();
    else if (shown && e.key === '1') grade(false);
    else if (shown && e.key === '2') grade(true);
  };
  return box;
}

/* ---------------- упражнение: ввести слово руками ---------------- */
const normalizeAnswer = (x) => String(x).toLowerCase().replace(/[\s'’`-]/g, '');

function exerciseTyping(w, o) {
  const box = el(`<div class="trainer">
    ${trainerHead(o)}
    <div class="word-card">
      <span class="lvl">${w.lvl}</span>
      <span class="cat">${catIcon(w.cats[0])} ${esc(catName(w.cats[0]))}</span>
      <div class="word-ka" style="font-size:27px">${esc(w.ru)}</div>
      <div class="word-tr">${L.ask.type}</div>
      <button class="speak lg" title="Произношение">${ico('play')}</button>
      <div class="typing">
        <input type="text" id="ans" autocomplete="off" autocorrect="off" autocapitalize="off"
               spellcheck="false" placeholder="напишите слово">
        <div class="typing-verdict" hidden></div>
      </div>
    </div>
    <div class="answer-actions">
      <button class="btn ghost" data-a="skip">Не помню</button>
      <button class="btn primary" data-a="check">Проверить</button>
    </div>
  </div>`);
  bindSpeak(box, w.ka);
  const input = $('#ans', box), verdict = $('.typing-verdict', box);
  setTimeout(() => input.focus(), 120);
  let done = false;
  const finish = (ok, typed) => {
    if (done) return;
    done = true;
    input.disabled = true;
    input.classList.add(ok ? 'ok' : 'no');
    verdict.hidden = false;
    verdict.className = 'typing-verdict ' + (ok ? 'ok' : 'no');
    verdict.innerHTML = ok
      ? `${ico('check')} Верно — <b class="ka">${esc(w.ka)}</b> <span>${esc(w.tr)}</span>`
      : `${ico('cross')} Правильно так: <b class="ka">${esc(w.ka)}</b> <span>${esc(w.tr)}</span>` +
        (typed ? `<br><span class="was">вы написали: ${esc(typed)}</span>` : '');
    speak(w.ka);
    $$('.answer-actions .btn', box).forEach(b => b.disabled = true);
    afterAnswer(box, null, ok, w, (again) => o.onDone(ok, again));
    appendExamples(box, w);
  };
  const check = () => {
    const typed = input.value.trim();
    if (!typed) return;
    const t = normalizeAnswer(typed);
    finish(t === normalizeAnswer(w.ka) || t === normalizeAnswer(w.tr), typed);
  };
  box.querySelector('[data-a=check]').onclick = check;
  box.querySelector('[data-a=skip]').onclick = () => finish(false, '');
  input.onkeydown = (e) => { if (e.key === 'Enter') check(); };
  bindBack(box);
  S.session.keys = () => {};                      // ввод занимает клавиатуру целиком
  return box;
}

/* ---------------- экран повторения ----------------
   Слово, три способа проверить себя (написать / посмотреть / выбрать)
   и две оценки внизу. Свайп вправо — вспомнил, влево — нет. */
function exerciseReview(w, o) {
  const backwards = o.backwards;
  const askKa = !backwards;                       // показываем изучаемое слово, вспоминаем перевод
  const front = askKa ? w.ka : w.ru;
  const answer = askKa ? w.ru : w.ka;
  const repNo = (o.reps || 0) + 1;
  const repClass = o.mastered ? 'done' : ['one', 'two', 'three', 'four', 'five'][Math.min(o.reps || 0, 4)];
  const box = el(`<div class="trainer">
    ${trainerHead(o)}
    <div class="word-card review-card">
      <div class="rep-label"><i class="${repClass}"></i>
        ${o.mastered ? 'проверка выученного' : `${repNo}-е повторение`}
        <span class="cat">${catIcon(w.cats[0])} ${esc(catName(w.cats[0]))}</span></div>
      <div class="word-ka ${askKa ? 'ka' : ''}" style="${askKa ? '' : 'font-size:30px'}">${esc(front)}</div>
      ${askKa && S.prog.set.translit ? `<div class="word-tr">${esc(w.tr)}</div>` : ''}
      <button class="speak" title="Произношение (пробел)">${ico('play')}</button>
      <div class="reveal" id="reveal" hidden>
        <div class="word-ru ${askKa ? '' : 'ka'}">${esc(answer)}</div>
        ${!askKa && S.prog.set.translit ? `<div class="word-tr">${esc(w.tr)}</div>` : ''}
      </div>
      <div class="zone" id="zone" hidden></div>
      <div id="mnemo-slot" hidden>${mnemoHTML(w)}</div>
      <div class="tools" id="tools">
        <button data-t="type" title="Написать слово">${ico('keyboard')}</button>
        <button data-t="look" title="Посмотреть ответ">${ico('eye')}</button>
        <button data-t="pick" title="Выбрать из четырёх">${ico('grid')}</button>
      </div>
      <div class="grade-row" id="grade">
        <button data-g="no"><b>Я не вспомнил</b><span>это слово</span></button>
        <button data-g="yes"><b>Я вспомнил</b><span>это слово</span></button>
      </div>
    </div>
  </div>`);
  bindSpeak(box, w.ka);
  if (!askKa) holdAudio(box);                     // на лицевой стороне русское слово
  else if (S.prog.set.autoplay) setTimeout(() => speak(w.ka), 180);

  const zone = $('#zone', box), reveal = $('#reveal', box), tools = $('#tools', box);
  let done = false, checked = false;
  // Вердикт всегда за человеком: автопроверка только показывает ответ и
  // подсвечивает выбранный вариант, а засчитывает слово та же пара кнопок,
  // что и без проверки. Угадать вариант наугад и честно нажать «не вспомнил»
  // должно быть можно, поэтому отдельной кнопки «Дальше» здесь нет.
  const born = Date.now();                        // двойное касание не должно оценить следующее слово
  const grade = (ok) => { if (done || Date.now() - born < 500) return; done = true; o.onDone(ok, false); };
  const finish = (ok) => {
    if (checked) return;
    checked = true;
    reveal.hidden = false;
    releaseAudio(box);
    showMnemo();
    speak(w.ka);
    appendExamples(box, w);
    // Инструменты проверки после ответа не нужны, а место занимают: убираем их,
    // чтобы карточка вместе с оценкой помещалась на экран без прокрутки.
    tools.hidden = true;
    // Если у вариантов есть свои кнопки звука, верхняя их дублирует —
    // убираем и её, это ещё сорок с лишним пикселей в пользу строки оценки.
    if (zone.querySelector('.opt-play')) {
      const top = box.querySelector('.review-card > .speak');
      if (top) top.hidden = true;
    }
    const card = box.querySelector('.review-card');
    card.classList.add(ok ? 'said-yes' : 'said-no');
    // Высота карточки гуляет от длины слова, названия категории и наличия
    // ассоциации, поэтому не подгоняем пиксели, а подводим строку оценки
    // под глаз: искать кнопки прокруткой пользователю не приходится.
    // Подводим дважды: сразу и после того, как раскрытый ответ и ассоциация
    // достроятся — иначе первая подводка целится по ещё не сложившейся вёрстке.
    const row = $('#grade', box);
    const bring = () => row.scrollIntoView({ block: 'end', behavior: 'smooth' });
    setTimeout(bring, 60);
    setTimeout(bring, 450);
  };

  // глазок только открывает ответ; произнести — отдельная кнопка, она тут же появляется
  // ассоциация открывается вместе с ответом: подсказка по созвучию имеет смысл,
  // когда слово уже перед глазами, а до ответа она его выдала бы
  const showMnemo = () => {
    const slot = $('#mnemo-slot', box);
    if (slot && slot.hidden && hasMnemo(w)) { slot.hidden = false; bindMnemo(slot, w); }
  };
  // Глазок работает в обе стороны: нажал — открыл, нажал ещё раз — закрыл.
  // Вместе с ответом прячется и озвучка, если на лицевой стороне русское слово,
  // иначе закрытый ответ можно было бы просто послушать.
  const closeReveal = () => {
    reveal.hidden = true;
    const ex = box.querySelector('.examples-after');   // примеры выдали бы закрытый ответ
    if (ex) ex.remove();
    if (!askKa) holdAudio(box);
    tools.querySelector('[data-t=look]').classList.remove('used');
  };
  const look = () => {
    if (!reveal.hidden) { closeReveal(); return; }
    reveal.hidden = false; releaseAudio(box); showMnemo(); appendExamples(box, w);
    tools.querySelector('[data-t=look]').classList.add('used');
  };

  const typing = () => {
    if (zone.dataset.mode === 'type') return;
    closeReveal();                                 // проверять себя с открытым ответом бессмысленно
    zone.dataset.mode = 'type'; zone.hidden = false;
    zone.innerHTML = `<div class="typing">
      <input type="text" id="ans" autocomplete="off" autocorrect="off" autocapitalize="off"
             spellcheck="false" placeholder="${askKa ? 'перевод по-русски' : L.ask.placeholder}">
      <button class="btn primary sm" id="check">Проверить</button>
    </div>`;
    const input = $('#ans', zone);
    setTimeout(() => input.focus(), 80);
    const check = () => {
      const typed = input.value.trim();
      if (!typed) return;
      const t = normalizeAnswer(typed);
      const ok = askKa
        ? w.ru.split(/[;,]/).some(x => normalizeAnswer(x) === t)
        : (t === normalizeAnswer(w.ka) || t === normalizeAnswer(w.tr));
      input.classList.add(ok ? 'ok' : 'no');
      finish(ok);
    };
    $('#check', zone).onclick = check;
    input.onkeydown = (e) => { if (e.key === 'Enter') check(); };
    S.session.keys = () => {};
  };

  const picking = () => {
    if (zone.dataset.mode === 'pick') return;
    closeReveal();                                 // иначе верный вариант виден прямо над списком
    zone.dataset.mode = 'pick'; zone.hidden = false;
    const field = askKa ? 'ru' : 'ka';
    const options = shuffle([w, ...distractors(w, field, 3)]);
    zone.innerHTML = optionsHTML(options, field, false);
    bindOptionPlay(zone, options);
    bindOptionCopy(zone, options, field);
    let picked = false;
    $$('.opt', zone).forEach(b => b.onclick = () => {
      // после ответа нажатие на другой вариант ничего не красит: раньше он
      // становился «неверным», хотя ответ уже был дан
      if (picked) return;
      picked = true;
      const ok = options[+b.dataset.i].id === w.id;
      $$('.opt', zone).forEach((x, i) => {
        x.classList.add('done');
        if (options[i].id === w.id) x.classList.add('right');
        else if (x === b) x.classList.add('wrong');
      });
      finish(ok);
    });
  };

  $$('#tools button', box).forEach(b => b.onclick = () => {
    const t = b.dataset.t;
    if (t === 'look') look(); else if (t === 'type') typing(); else picking();
  });
  $('#grade', box).querySelector('[data-g=yes]').onclick = () => grade(true);
  $('#grade', box).querySelector('[data-g=no]').onclick = () => grade(false);
  bindSwipe(box.querySelector('.review-card'), {
    rightLabel: '✓ Вспомнил', leftLabel: '✗ Не вспомнил',
    onRight: () => grade(true), onLeft: () => grade(false),
  });
  bindBack(box);
  S.session.keys = (e) => {
    if (e.key === '1') typing();
    else if (e.key === '2') look();
    else if (e.key === '3') picking();
    else if (e.key === 'Backspace') { e.preventDefault(); stepBack(); }
    else if (e.code === 'Space' && !(!askKa && reveal.hidden)) { e.preventDefault(); speak(w.ka); }
  };
  return box;
}

/* ---------------- упражнение: собрать слово ---------------- */
function exerciseBuild(w, o) {
  const target = w.ka;
  const chars = shuffle(target.replace(/\s/g, '').split(''));
  let built = '';
  const box = el(`<div class="trainer">
    ${trainerHead(o)}
    <div class="word-card">
      <span class="lvl">${w.lvl}</span>
      <div class="word-ka" style="font-size:26px">${esc(w.ru)}</div>
      <div class="word-tr">соберите слово по буквам${S.prog.set.translit ? ' · ' + esc(w.tr) : ''}</div>
      <button class="speak lg">${ico('play')}</button>
      <div class="slot ka" id="slot"></div>
      <div class="letters ka">${chars.map((c, i) => `<button data-c="${esc(c)}" data-i="${i}">${esc(c)}</button>`).join('')}</div>
    </div>
    <div class="answer-actions">
      <button class="btn ghost" data-a="back">← Стереть</button>
      <button class="btn ghost" data-a="skip">Не помню</button>
    </div>
  </div>`);
  bindSpeak(box, w.ka);
  holdAudio(box);                                 // слово собирают по буквам — звук назвал бы ответ
  const slot = $('#slot', box);
  let shown = false;
  const finish = (ok) => {
    shown = true;
    slot.classList.add(ok ? 'ok' : 'no');
    releaseAudio(box);
    if (ok) speak(w.ka);
    else { slot.textContent = target; speak(w.ka); }
    $$('.letters button', box).forEach(b => b.disabled = true);
    $$('.answer-actions .btn', box).forEach(b => b.disabled = true);   // ответ уже показан — не даём его стереть
    afterAnswer(box, null, ok, w, (again) => o.onDone(ok, again));
    appendExamples(box, w);
  };
  const redraw = () => { slot.textContent = built || '…'; };
  redraw();
  $$('.letters button', box).forEach(b => b.onclick = () => {
    b.style.visibility = 'hidden';
    built += b.dataset.c;
    redraw();
    const flat = target.replace(/\s/g, '');
    if (built.length === flat.length) finish(built === flat);
    else if (!flat.startsWith(built)) finish(false);
  });
  box.querySelector('[data-a=back]').onclick = () => {
    if (!built) return;
    const last = built.slice(-1); built = built.slice(0, -1);
    const btn = $$('.letters button', box).reverse().find(b => b.dataset.c === last && b.style.visibility === 'hidden');
    if (btn) btn.style.visibility = '';
    redraw();
  };
  box.querySelector('[data-a=skip]').onclick = () => finish(false);
  bindBack(box);
  S.session.keys = (e) => {
    if (e.code === 'Space' && shown) { e.preventDefault(); speak(w.ka); }
    else if (e.key === 'Backspace') { e.preventDefault(); stepBack(); }
  };
  return box;
}

/* ---------------- пустой экран ---------------- */
function emptyScreen(ico, title, text, btn1, fn1, btn2, fn2) {
  const box = el(`<div class="empty">
    <div class="ico">${ico}</div><h3>${esc(title)}</h3><p>${esc(text)}</p>
    <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
      ${btn1 ? `<button class="btn primary big" data-b="1">${esc(btn1)}</button>` : ''}
      ${btn2 ? `<button class="btn ghost big" data-b="2">${esc(btn2)}</button>` : ''}
    </div></div>`);
  if (btn1) box.querySelector('[data-b="1"]').onclick = fn1;
  if (btn2) box.querySelector('[data-b="2"]').onclick = fn2;
  return box;
}

/* ---------------- категории ---------------- */
ROUTES.cats = function () {
  const st = S.prog.set;
  const stats = {};
  for (const c of S.cats) stats[c.id] = { total: 0, m: 0, l: 0, k: 0 };
  for (const w of S.words) {
    const p = wp(w.id);
    for (const c of w.cats) {
      if (!stats[c]) continue;
      if (!st.levels.includes(w.lvl)) continue;
      stats[c].total++;
      if (p.s === 'mastered') stats[c].m++;
      else if (p.s === 'learning') stats[c].l++;
      else if (p.s === 'known') stats[c].k++;
    }
  }
  const box = el(`<div>
    ${subHead('Категории', 'home')}
    <div class="page-head">
      <div><p class="sub">Отметьте темы, которые изучаете сейчас — новые слова будут браться только из них</p></div>
      <div class="page-meta">Выбрано тем: <b id="cat-n">${st.cats.length}</b> · слов в работе: <b id="pool-n">${poolWords().length}</b></div>
    </div>
    <div class="toolbar">
      <span class="lbl">Уровни:</span>
      ${LEVELS.map(l => `<button class="chip lvl ${st.levels.includes(l) ? 'on' : ''}" data-lvl="${l}">${l}</button>`).join('')}
      <span style="flex:1"></span>
      <button class="chip" data-all="1">Выбрать все</button>
      <button class="chip" data-all="0">Снять все</button>
      <button class="chip" data-base="1">Базовый набор</button>
    </div>
    <div class="cats-grid">${S.cats.map(c => {
      const s = stats[c.id] || { total: 0, m: 0, l: 0, k: 0 };
      const pc = (n) => s.total ? (n / s.total * 100).toFixed(1) + '%' : '0%';
      const done = s.total ? Math.round(s.m / s.total * 100) : 0;
      return `<div class="cat-card ${st.cats.includes(c.id) ? 'on' : ''}" data-cat="${c.id}">
        <div class="top"><span class="ic">${catIcon(c.id)}</span>
          <div class="cat-title"><div class="nm">${esc(c.name)}</div>
            <div class="cnt">${s.total} слов на выбранных уровнях</div></div>
          <span class="check">${ico('check')}</span></div>
        <div class="cat-bar">
          <i class="m" style="width:${pc(s.m)}"></i><i class="l" style="width:${pc(s.l)}"></i><i class="k" style="width:${pc(s.k)}"></i>
        </div>
        <div class="cat-foot">
          <span class="cat-pct ${done >= 100 ? 'full' : ''} num">${done}%</span>
          <span class="cat-done">выучено ${s.m} из ${s.total}</span>
          <span class="cat-rest">учу ${s.l} · знаю ${s.k}</span>
        </div>
      </div>`;
    }).join('')}</div>
    <p class="sub" style="margin-top:18px">
      Процент на карточке — доля <b>полностью выученных</b> слов темы (${masterReps()} верных повторений) ·
      <span class="dot" style="background:var(--green)"></span>выучено ·
      <span class="dot" style="background:var(--gold)"></span>в процессе ·
      <span class="dot" style="background:var(--slate)"></span>отмечено «уже знаю»
    </p>
  </div>`);
  bindSubHead(box);
  const refresh = () => { S.session = null; dropLearn(); render(); };
  $$('.cat-card', box).forEach(c => c.onclick = () => {
    const id = c.dataset.cat, i = st.cats.indexOf(id);
    if (i >= 0) st.cats.splice(i, 1); else st.cats.push(id);
    saveProgress(); refresh();
  });
  $$('.chip.lvl', box).forEach(b => b.onclick = () => {
    const l = b.dataset.lvl, i = st.levels.indexOf(l);
    if (i >= 0) { if (st.levels.length > 1) st.levels.splice(i, 1); } else st.levels.push(l);
    st.levels.sort((a, b2) => LEVELS.indexOf(a) - LEVELS.indexOf(b2));
    saveProgress(); refresh();
  });
  $$('[data-all]', box).forEach(b => b.onclick = () => {
    st.cats = b.dataset.all === '1' ? S.cats.map(c => c.id) : [];
    saveProgress(); refresh();
  });
  box.querySelector('[data-base]').onclick = () => {
    st.cats = defaultProgress().set.cats.slice(); saveProgress(); refresh();
  };
  return box;
};

/* ---------------- словарь ---------------- */
/* ---------------- словарь: сначала категории ---------------- */
function wordStatus(w) {
  const st = wp(w.id).s;
  return st === 'mastered' ? ['выучено', 'mastered']
       : st === 'learning' ? ['изучается', 'learning']
       : st === 'known' ? ['уже знаю', 'known'] : ['новое', 'new'];
}

/* строка слова: статус, само слово, перевод и озвучка */
function wordRowHTML(w) {
  const [label, cls] = wordStatus(w);
  return `<div class="wcard ${cls}" data-id="${w.id}">
    <div class="wmain">
      <div class="wstatus">${label}${hasMnemo(w) ? ' · ' + ico('bulb') : ''}<span class="wlvl">${w.lvl}</span></div>
      <div class="wword ka">${esc(w.ka)}</div>
      ${S.prog.set.translit ? `<div class="wtr">${esc(w.tr)}</div>` : ''}
      <div class="wru">${esc(w.ru)}</div>
    </div>
    <button class="wplay" data-a="speak" title="Произношение">${ico('play')}</button>
  </div>`;
}

function bindWordRows(root) {
  $$('.wcard', root).forEach(row => {
    const w = S.byId.get(row.dataset.id);
    row.onclick = (e) => {
      // Ищем кнопку через closest: нажатие приходится и на значок внутри неё,
      // а у него самого никаких пометок нет — раньше такое попадание считалось
      // нажатием мимо кнопки, и вместо озвучки раскрывалась карточка слова.
      const hit = e.target.closest('[data-a]');
      if (hit && hit.dataset.a === 'speak') { speak(w.ka); return; }
      const open = row.nextElementSibling;
      if (open && open.classList.contains('wdetails')) { open.remove(); return; }
      $$('.wdetails', root).forEach(x => x.remove());
      const det = el(`<div class="wdetails">
        ${hasMnemo(w) ? `<div class="mnemo">${ico('bulb')} ${esc(S.mnemo[w.ka])}</div>` : ''}
        <div class="wactions">
          <button class="btn ghost sm" data-a="learn">${ico('cap')} Учить</button>
          <button class="btn ghost sm" data-a="known">${ico('check')} Уже знаю</button>
          <button class="btn ghost sm" data-a="reset">↺ Сбросить</button>
        </div></div>`);
      det.onclick = (ev) => {
        const btn = ev.target.closest('[data-a]');
        if (!btn) return;
        const a = btn.dataset.a;
        const was = wp(w.id).s;
        if (a === 'learn') {
          if (was !== 'learning') dayRec(today()).started++;
          setWp(w.id, { s: 'learning', r: 0, d: Date.now(), lr: null, e: 0 }); toast('Добавлено в изучение');
        } else if (a === 'known') {
          if (was !== 'known') dayRec(today()).known++;
          setWp(w.id, { s: 'known', r: 0, d: 0, lr: today(), e: 0 }); toast('Отмечено как известное');
        }
        else { delete S.prog.w[w.id]; saveProgress(); toast('Прогресс слова сброшен'); }
        render();
      };
      row.after(det);
    };
  });
}

ROUTES.dict = function () {
  const f = S.dictFilter || (S.dictFilter = { q: '', limit: 60 });
  const box = el(`<div>
    <div class="page-head"><div><h1>Словарь</h1>
      <p class="sub">${S.words.length} слов и выражений с озвучкой</p></div></div>
    <div class="toolbar">
      <input type="search" id="d-q" placeholder="Искать слова…" value="${esc(f.q)}">
    </div>
    <div id="d-out"></div>
  </div>`);
  const out = $('#d-out', box);

  const drawCategories = () => {
    const rows = S.cats.map(c => {
      let total = 0, m = 0;
      for (const w of S.words) {
        if (!w.cats.includes(c.id)) continue;
        total++;
        if (wp(w.id).s === 'mastered') m++;
      }
      return { c, total, m, pct: total ? Math.round(m / total * 100) : 0 };
    }).filter(r => r.total);
    out.innerHTML = `<div class="cat-list">${rows.map(r => `
      <button class="cat-line" data-cat="${r.c.id}">
        <span class="ic">${catIcon(r.c.id)}</span>
        <span class="nm"><b>${esc(r.c.name)}</b><i>${plural(r.total, 'слово', 'слова', 'слов')}</i></span>
        <span class="pct ${r.pct ? '' : 'zero'}">${r.pct}%</span>
        <span class="chev">›</span>
      </button>`).join('')}</div>`;
    $$('.cat-line', out).forEach(b => b.onclick = () => { S.dictCat = b.dataset.cat; go('dictcat'); });
  };

  const drawSearch = () => {
    const q = f.q.trim().toLowerCase();
    /* Ранжируем: точное совпадение → начало слова → просто вхождение.
       Иначе запрос «вода» первым выдаёт «в качестве вывода». */
    const score = (w) => {
      const ru = w.ru.toLowerCase(), tr = w.tr.toLowerCase();
      const parts = ru.split(/[;,]/).map(x => x.trim());
      if (w.ka === q || parts.includes(q) || tr === q) return 100;
      if (parts.some(x => x.startsWith(q)) || w.ka.startsWith(q) || tr.startsWith(q)) return 60;
      if (parts.some(x => x.split(' ').some(word => word.startsWith(q)))) return 40;
      if (w.ka.includes(q) || tr.includes(q) || ru.includes(q)) return 10;
      return 0;
    };
    const found = S.words.map(w => ({ w, s: score(w) })).filter(x => x.s > 0)
      .sort((a, b) => b.s - a.s || b.w.f - a.w.f).map(x => x.w);
    const shown = found.slice(0, f.limit);
    out.innerHTML = `<p class="sub" style="margin-bottom:10px">Найдено: ${found.length}</p>
      <div class="wlist">${shown.map(wordRowHTML).join('')}</div>
      ${found.length > f.limit ? `<button class="btn ghost load-more">Показать ещё (${found.length - f.limit})</button>` : ''}`;
    bindWordRows(out);
    const more = $('.load-more', out);
    if (more) more.onclick = () => { f.limit += 100; drawSearch(); };
  };

  const draw = () => (f.q.trim() ? drawSearch() : drawCategories());
  draw();
  let t = null;
  $('#d-q', box).oninput = (e) => { f.q = e.target.value; f.limit = 60; clearTimeout(t); t = setTimeout(draw, 180); };
  return box;
};

/* ---------------- словарь: слова одной категории ---------------- */
const DICT_ORDERS = [
  ['default', 'По умолчанию'], ['alpha', 'По алфавиту'], ['ru', 'По переводу'], ['level', 'По уровню'],
];
ROUTES.dictcat = function () {
  const cat = S.cats.find(c => c.id === S.dictCat);
  if (!cat) { go('dict'); return el('<div></div>'); }
  const order = S.dictOrder || 'default';
  let words = S.words.filter(w => w.cats.includes(cat.id));
  const counts = { mastered: 0, learning: 0, known: 0, new: 0 };
  for (const w of words) counts[wordStatus(w)[1]]++;
  if (order === 'alpha') words = words.slice().sort((a, b) => a.ka.localeCompare(b.ka, 'ka'));
  else if (order === 'ru') words = words.slice().sort((a, b) => a.ru.localeCompare(b.ru, 'ru'));
  else if (order === 'level') words = words.slice().sort((a, b) =>
    LEVELS.indexOf(a.lvl) - LEVELS.indexOf(b.lvl) || b.f - a.f);
  const limit = S.dictCatLimit || 80;
  // поиск внутри темы: по родному написанию, латинской записи и переводу
  const q = (S.dictCatQ || '').trim().toLowerCase();
  const shown = q
    ? words.filter(w => w.ka.toLowerCase().includes(q) || w.tr.toLowerCase().includes(q)
                     || w.ru.toLowerCase().includes(q))
    : words;

  const box = el(`<div>
    ${subHead(cat.name, 'dict', catIcon(cat.id))}
    <p class="sub" style="margin-bottom:14px">
      ${plural(words.length, 'слово', 'слова', 'слов')} ·
      выучено ${counts.mastered} · изучается ${counts.learning} · уже знаю ${counts.known}</p>
    <div class="search-row">
      <input type="search" id="cat-q" placeholder="Искать в теме…" value="${esc(S.dictCatQ || '')}">
      <div class="sort-wrap">
        <button class="sort-btn ${order !== 'default' ? 'on' : ''}" id="cat-sort" title="Сортировка"
          aria-label="Сортировка" aria-haspopup="menu" aria-expanded="false">${ico('sort')}</button>
        <div class="sort-menu" role="menu" hidden>${DICT_ORDERS.map(([k, name]) => `
          <button role="menuitemradio" aria-checked="${order === k}" data-order="${k}">${ico('check')}<span>${name}</span></button>`).join('')}
        </div>
      </div>
    </div>
    ${q ? `<p class="sub" style="margin:-4px 2px 10px">${shown.length ? `Найдено ${plural(shown.length, 'слово', 'слова', 'слов')}` : 'Ничего не нашлось'}</p>` : ''}
    <div class="wlist">${shown.slice(0, limit).map(wordRowHTML).join('')}</div>
    ${shown.length > limit ? `<button class="btn ghost load-more">Показать ещё (${shown.length - limit})</button>` : ''}
    <div class="cat-foot">
      <button class="btn ghost sm" id="cat-reset">↺ Сбросить прогресс темы</button>
    </div>
  </div>`);
  bindSubHead(box);
  bindWordRows(box);
  // Сортировка — значком рядом с поиском и выпадающим списком, как в большинстве
  // приложений. Касание мимо списка только закрывает его и дальше не проходит:
  // иначе тот же тап заодно раскрывал бы слово под списком.
  const sortBtn = $('#cat-sort', box), sortMenu = $('.sort-menu', box);
  const outside = (e) => {
    if (!sortMenu.isConnected) return closeSort();   // экран уже сменился — клик не трогаем
    if (e.target.closest('.sort-wrap')) return;
    e.stopPropagation(); e.preventDefault();
    closeSort();
  };
  const onKey = (e) => { if (e.key === 'Escape') closeSort(); };
  const closeSort = () => {
    sortMenu.hidden = true;
    sortBtn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', outside, true);
    document.removeEventListener('keydown', onKey);
  };
  sortBtn.onclick = () => {
    if (!sortMenu.hidden) return closeSort();
    sortMenu.hidden = false;
    sortBtn.setAttribute('aria-expanded', 'true');
    setTimeout(() => {                               // не ловим тот же клик, что открыл список
      document.addEventListener('click', outside, true);
      document.addEventListener('keydown', onKey);
    });
  };
  $$('[data-order]', box).forEach(b => b.onclick = () => { closeSort(); S.dictOrder = b.dataset.order; render(); });
  // перерисовываем не сразу: иначе поле теряет ввод на каждом символе
  const catQ = $('#cat-q', box);
  let qTimer = null;
  catQ.oninput = () => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => {
      S.dictCatQ = catQ.value; S.dictCatLimit = 80;
      render();
      const again = $('#cat-q');
      if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
    }, 250);
  };
  const more = $('.load-more', box);
  if (more) more.onclick = () => { S.dictCatLimit = limit + 150; render(); };
  $('#cat-reset', box).onclick = () => {
    if (!confirm(`Сбросить прогресс всех слов темы «${cat.name}»?`)) return;
    for (const w of words) delete S.prog.w[w.id];
    saveProgress(); render(); toast('Прогресс темы сброшен');
  };
  return box;
};

/* ---------------- алфавит ---------------- */
ROUTES.alphabet = function () {
  if (S.alphaQuiz) return alphabetQuiz();
  const box = el(`<div>
    ${subHead(L.alphabet.title, 'menu')}
    <div class="page-head">
      <div><p class="sub">${L.alphabet.lead}</p></div>
    </div>
    <div class="alpha-modes">
      <button class="mode-card" data-mode="sound">
        ${ico('target')}<b>Буква → звук</b>
        <span>показываем букву — выбираете, как она звучит</span>
      </button>
      <button class="mode-card" data-mode="letter">
        ${ico('target')}<b>Звук → буква</b>
        <span>показываем звук — выбираете букву; каждую можно послушать</span>
      </button>
    </div>
    <div class="card" style="margin-bottom:16px;font-size:13.5px;line-height:1.6;color:var(--muted)">
      ${L.alphabet.note}
    </div>
    <div class="alpha-grid">${S.alphabet.map((a, i) => `
      <div class="letter-card" data-i="${i}">
        <div class="big ka">${a[0]}</div>
        <div class="nm ka">${a[1]}</div>
        <div class="tr">${esc(a[3])}</div>
        <div class="snd">${esc(a[4])}</div>
        <div class="ex"><b class="ka">${esc(a[5])}</b> — ${esc(a[6])}</div>
      </div>`).join('')}</div>
  </div>`);
  bindSubHead(box);
  $$('.letter-card', box).forEach(c => {
    const a = S.alphabet[+c.dataset.i];
    c.onclick = (e) => speak(e.target.closest('.ex') ? a[5] : a[1]);
  });
  $$('.mode-card', box).forEach(b => b.onclick = () => { startAlphaQuiz(b.dataset.mode); render(); });
  return box;
};

/* Тренировка букв идёт по кругу и сама не заканчивается: человек выходит,
   когда захочет, кнопкой «Назад». Буквы берутся перемешанной колодой по всему
   алфавиту — пока круг не пройден, повторов нет, поэтому за круг встречается
   каждая буква. Кончилась колода — тасуем заново, следя, чтобы первая буква
   нового круга не совпала с последней буквой прошлого. */
/* Слова на эту букву — азбучная часть тренировки: буква запоминается не сама
   по себе, а вместе с тем, с чего она начинается. Первым идёт слово-пример из
   данных алфавита, дальше — самые частые слова словаря на ту же букву.
   Латинской записи здесь нет намеренно: она назвала бы звук, а его как раз
   и спрашивают. Сам список тоже свёрнут — по той же причине. */
function abcWords(row, n = 3) {
  const out = [];
  if (row[5]) out.push([row[5], row[6] || '']);
  const rest = S.trainable
    .filter(w => w.ka.startsWith(row[0]) && w.ka !== row[5] && audioUrl(w.ka))
    .sort((a, b) => (b.f || 0) - (a.f || 0))
    .slice(0, n - out.length);
  for (const w of rest) out.push([w.ka, w.ru]);
  return out;
}

function alphaDeck(prev) {
  const deck = shuffle(S.alphabet.slice());
  if (prev && deck.length > 1 && deck[0][0] === prev) deck.push(deck.shift());
  return deck;
}
/* mode: 'sound' — показываем букву, спрашиваем звук; 'letter' — наоборот.
   Обратный режим сложнее: звук по-русски один, а похожих букв в алфавите несколько. */
function startAlphaQuiz(mode) {
  S.alphaQuiz = { mode: mode === 'letter' ? 'letter' : 'sound', deck: alphaDeck(), i: 0, right: 0, asked: 0, round: 1 };
}
function alphabetQuiz() {
  const q = S.alphaQuiz;
  if (q.i >= q.deck.length) {                       // круг пройден — начинаем новый
    q.deck = alphaDeck(q.deck[q.deck.length - 1][0]);
    q.i = 0; q.round++;
  }
  const a = q.deck[q.i];
  const opts = shuffle([a, ...pick(S.alphabet.filter(x => x[0] !== a[0]), 3)]);
  const box = el(`<div class="trainer">
    <div class="progress-line"><i style="width:${q.i / q.deck.length * 100}%"></i></div>
    <div class="trainer-head">
      <button class="btn ghost sm back-btn">← Назад</button>
      <p class="sub">Пройдено ${q.asked} · верно ${q.right}</p>
      <span class="head-spacer"></span>
    </div>
    ${q.mode === 'letter' ? `
    <div class="word-card alpha-card">
      <div class="alpha-sound">${esc(a[4])}</div>
      <div class="word-tr">какая это буква?</div>
    </div>
    <div class="options">${opts.map((o, i) => `
      <button class="opt opt-letter" data-i="${i}">
        <b class="${L.script}">${o[0]}</b>
        <span class="alpha-play" data-p="${i}" title="Послушать">${ico('play')}</span>
      </button>`).join('')}</div>` : `
    <div class="word-card alpha-card">
      <div class="word-ka ${L.script}">${a[0]}</div>
      <button class="speak">${ico('play')}</button>
      <div class="word-tr">какой это звук?</div>
    </div>
    <div class="options">${opts.map((o, i) => `<button class="opt" data-i="${i}">${i + 1}. <b>${esc(o[3])}</b> — ${esc(o[4])}</button>`).join('')}</div>`}
    <button class="btn primary alpha-next" hidden>Дальше →</button>
    <div class="abc">
      <button class="abc-toggle" aria-expanded="false">Слова на эту букву<i>▾</i></button>
      <div class="abc-list" hidden>
        ${abcWords(a).map(([ka, ru], i) => `
          <div class="abc-row">
            ${i === 0 && a[7] ? `<img class="abc-pic" src="icons/abc/${encodeURIComponent(a[7])}.svg" alt="" loading="lazy">` : ''}
            <b class="${L.script}">${esc(ka)}</b>
            <span>${esc(ru)}</span>
            ${audioUrl(ka) ? `<button class="abc-play" data-w="${i}" title="Послушать">${ico('play')}</button>` : ''}
          </div>`).join('')}
      </div>
    </div>
  </div>`);
  const abc = abcWords(a);
  $$('.abc-play', box).forEach(b => b.onclick = () => speak(abc[+b.dataset.w][0]));
  // Список свёрнут: слова на эту букву — прямая подсказка к её звуку,
  // и открывать их человек должен сам, а не видеть до ответа.
  const abcToggle = box.querySelector('.abc-toggle');
  abcToggle.onclick = () => {
    const list = box.querySelector('.abc-list');
    list.hidden = !list.hidden;
    abcToggle.setAttribute('aria-expanded', String(!list.hidden));
    abcToggle.classList.toggle('open', !list.hidden);
  };
  // До ответа звук сам не играет: вопрос как раз про звук буквы, и автоозвучка
  // его выдавала бы. Послушать до ответа можно кнопкой — это выбор человека.
  // После ответа буква произносится сама: подсказывать уже нечего, зато слышно,
  // как она на самом деле звучит — и при верном ответе, и при ошибке.
  const speakBtn = box.querySelector('.speak');
  if (speakBtn) speakBtn.onclick = () => speak(a[1]);
  // В обратном режиме послушать можно любой из вариантов: это подсказка,
  // но её человек включает сам — как и кнопку звука в прямом режиме.
  $$('.alpha-play', box).forEach(p => p.onclick = (e) => { e.stopPropagation(); speak(opts[+p.dataset.p][1]); });
  const leave = () => {
    const asked = q.asked, right = q.right;
    S.alphaQuiz = null; S.alphaKeys = null;
    render();
    if (asked) toast(`Тренировка букв: ${right} из ${asked}`);
  };
  box.querySelector('.back-btn').onclick = leave;
  let done = false;
  const answer = (i) => {
    if (done) return; done = true;
    const ok = opts[i][0] === a[0];
    q.asked++;
    if (ok) q.right++;
    speak(a[1]);                                    // ответ дан — звук уже не подсказка, а проверка слухом
    $$('.opt', box).forEach((b, j) => {
      b.disabled = true;
      if (opts[j][0] === a[0]) b.classList.add('right');
      else if (j === i) b.classList.add('wrong');
    });
    box.querySelector('.sub').textContent = `Пройдено ${q.asked} · верно ${q.right}`;
    // Сама карточка не перелистывается: после ответа человек может раскрыть
    // слова на эту букву и послушать их — дальше он идёт, когда сам решит.
    box.querySelector('.alpha-next').hidden = false;
  };
  const next = () => { if (done) { q.i++; render(); } };
  box.querySelector('.alpha-next').onclick = next;
  $$('.opt', box).forEach(b => b.onclick = () => answer(+b.dataset.i));
  S.alphaKeys = (e) => {
    if (/^[1-4]$/.test(e.key)) answer(+e.key - 1);
    else if ((e.key === 'Enter' || e.key === ' ') && done) { e.preventDefault(); next(); }
    else if (e.key === 'Escape') leave();
  };
  return box;
}

/* ---------------- графики (canvas, без библиотек) ---------------- */
function css(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
function prepCanvas(cv, h) {
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth || 600;
  cv.width = w * dpr; cv.height = h * dpr;
  cv.style.height = h + 'px';
  const c = cv.getContext('2d');
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  return { c, w, h };
}
const MONTHS_SHORT = ['янв','фев','мар','апр','май','июн','июл','авг','сен','окт','ноя','дек'];
const MONTHS_FULL = ['январь','февраль','март','апрель','май','июнь','июль','август','сентябрь','октябрь','ноябрь','декабрь'];

function dayLabel(iso) {
  const [, m, d] = iso.split('-').map(Number);
  if (iso === today()) return 'сегодня';
  if (iso === dateKey(new Date(Date.now() - 864e5))) return 'вчера';
  return `${d} ${MONTHS_FULL[m - 1].replace(/ь$/, 'я').replace(/т$/, 'та').replace(/й$/, 'я')}`;
}
function startOfWeek(d) {
  const x = new Date(d); x.setHours(0, 0, 0, 0);
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));      // неделя с понедельника
  return x;
}
function lastDays(n) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = dateKey(new Date(Date.now() - i * 864e5));
    out.push({ date: d, ...(S.prog.days[d] || { rev: 0, new: 0, known: 0, started: 0, drilled: 0 }) });
  }
  return out;
}

/* Агрегация дневных записей в периоды: день, неделя, месяц, год.
   Считает всю активность целиком — по всем категориям и уровням без исключения. */
function statsBuckets(scale, count) {
  const buckets = [], now = new Date();
  const push = (key, label, full) => buckets.push({ key, label, full, new: 0, known: 0, started: 0 });
  const dm = (d) => `${d.getDate()}.${String(d.getMonth() + 1).padStart(2, '0')}`;
  if (scale === 'week') {
    const s0 = startOfWeek(now);
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(s0); d.setDate(d.getDate() - i * 7);
      const e = new Date(d); e.setDate(e.getDate() + 6);
      push(dateKey(d), dm(d), `${d.getDate()} ${MONTHS_SHORT[d.getMonth()]} — ${e.getDate()} ${MONTHS_SHORT[e.getMonth()]}`);
    }
  } else if (scale === 'month') {
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
           MONTHS_SHORT[d.getMonth()], `${MONTHS_FULL[d.getMonth()]} ${d.getFullYear()}`);
    }
  } else if (scale === 'year') {
    for (let i = count - 1; i >= 0; i--) {
      const y = now.getFullYear() - i;
      push(String(y), String(y), `${y} год`);
    }
  } else {
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(Date.now() - i * 864e5);
      push(dateKey(d), dm(d), dayLabel(dateKey(d)));
    }
  }
  const index = new Map(buckets.map(b => [b.key, b]));
  for (const [date, rec] of Object.entries(S.prog.days || {})) {
    let key = date;
    if (scale === 'week') key = dateKey(startOfWeek(new Date(date + 'T00:00:00')));
    else if (scale === 'month') key = date.slice(0, 7);
    else if (scale === 'year') key = date.slice(0, 4);
    const b = index.get(key);
    if (b) {
      b.new += rec.new || 0; b.known += rec.known || 0; b.started += rec.started || 0;
    }
  }
  return buckets;
}

/* всплывающая подсказка над графиком */
/* равномерные подписи оси: столько, сколько помещается без наложения */
function axisLabels(c, buckets, pad, w, h, xOf) {
  const fit = Math.max(2, Math.floor((w - pad.l - pad.r) / 46));
  const step = Math.ceil(buckets.length / fit);
  c.fillStyle = css('--muted'); c.font = '10px system-ui'; c.textAlign = 'center';
  buckets.forEach((b, i) => {
    const fromEnd = buckets.length - 1 - i;
    if (fromEnd % step !== 0) return;                    // равняем от последнего, чтобы «сегодня» всегда подписан
    c.fillText(b.label, Math.min(Math.max(xOf(i), pad.l + 12), w - pad.r - 12), h - 6);
  });
  c.textAlign = 'start';
}

/* контрастный цвет для числа поверх столбца: на светлой заливке — тёмный, на тёмной — белый */
function onBarColor(hex) {
  const m = String(hex).trim().match(/^#([\da-f]{6})$/i);
  if (!m) return '#fff';
  const n = parseInt(m[1], 16);
  const lum = (0.299 * (n >> 16 & 255) + 0.587 * (n >> 8 & 255) + 0.114 * (n & 255)) / 255;
  return lum > 0.6 ? '#16201e' : '#fff';
}

/* Столбчатый график активности. Без всплывающих подсказок: на телефоне они
   срабатывали от случайного касания и закрывали сам график, поэтому число
   пишется прямо в столбце, а если столбец слишком низкий — над ним. */
function drawActivity(cv, buckets) {
  if (!cv) return;
  const wrap = cv.parentElement;
  const MIN_GROUP = 76;                    // ширина группы: три столбца и числа внутри них
  if (wrap && wrap.classList.contains('chart-scroll')) {
    const need = buckets.length * MIN_GROUP + 44;
    cv.style.width = Math.max(wrap.clientWidth, need) + 'px';
  }
  const { c, w, h } = prepCanvas(cv, 158);
  const pad = { l: 34, r: 10, t: 20, b: 22 };
  const max = Math.max(4, ...buckets.map(d => Math.max(d.started, d.new, d.known)));
  const bw = (w - pad.l - pad.r) / buckets.length;
  const ih = h - pad.t - pad.b;
  c.strokeStyle = css('--line'); c.lineWidth = 1;
  c.fillStyle = css('--muted'); c.font = '10px system-ui';
  for (let i = 0; i <= 3; i++) {                          // сетка и шкала слева
    const y = Math.round(pad.t + ih * i / 3) + .5;
    c.beginPath(); c.moveTo(pad.l, y); c.lineTo(w - pad.r, y); c.stroke();
    c.fillText(String(Math.round(max * (1 - i / 3))), 4, y + 3);
  }
  buckets.forEach((d, i) => {
    const x = pad.l + i * bw;
    // Столбцы одной группы стоят вплотную, отступ остаётся между группами.
    // Серии с нулём не рисуются и не занимают место: иначе день с одной-двумя
    // непустыми серией выглядел как столбцы, разбросанные дырами.
    const gap = Math.min(bw * 0.22, 14);
    const barW = Math.max(3, (bw - gap) / 3);      // толщина постоянна, сколько бы серий ни было
    const draw = (val, color, off) => {
      const bh = ih * (val / max);
      c.fillStyle = color;
      c.beginPath();
      // скругляем только верх: снизу столбцы смыкаются в сплошную группу
      c.roundRect(x + off, h - pad.b - bh, barW, Math.max(bh, val ? 2 : 0), [3, 3, 0, 0]);
      c.fill();
      if (val) {                                   // контур отделяет соседние столбцы друг от друга
        c.lineWidth = 1;
        c.strokeStyle = '#000';
        c.stroke();
      }
      if (!val) return;
      const txt = String(val);
      c.textAlign = 'center';
      const cx = x + off + barW / 2;
      // подбираем кегль, чтобы трёхзначное число тоже поместилось внутрь столбца
      let size = 0;
      for (const px of [10, 9, 8]) {
        c.font = `600 ${px}px system-ui`;
        if (c.measureText(txt).width <= barW - 3) { size = px; break; }
      }
      if (size && bh >= size + 6) {
        c.font = `600 ${size}px system-ui`;
        c.fillStyle = onBarColor(color);                 // число внутри столбца
        c.fillText(txt, cx, h - pad.b - bh / 2 + size / 2 - 1);
      } else {
        c.fillStyle = color;                             // столбец слишком мал — подписываем сверху
        c.font = '9.5px system-ui';
        c.fillText(txt, cx, h - pad.b - bh - 4);
      }
      c.textAlign = 'start';
    };
    // три статуса слова: сколько за период взято в изучение, выучено и отмечено «уже знаю»
    const series = [
      [d.started, css('--gold')],
      [d.new, css('--green')],
      [d.known, css('--slate')],
    ].filter(([val]) => val > 0);
    const groupW = barW * series.length;
    series.forEach(([val, color], k) => draw(val, color, (bw - groupW) / 2 + barW * k));
  });
  axisLabels(c, buckets, pad, w, h, (i) => pad.l + i * bw + bw / 2);
  // при первой отрисовке показываем свежие дни — правый край
  if (wrap && wrap.classList.contains('chart-scroll') && !wrap.dataset.scrolled) {
    wrap.scrollLeft = wrap.scrollWidth;
    wrap.dataset.scrolled = '1';
  }
}

function drawCumulative(cv, buckets) {
  if (!cv) return;
  const { c, w, h } = prepCanvas(cv, 178);
  const pad = { l: 38, r: 10, t: 14, b: 22 };
  let acc = counts().mastered - buckets.reduce((s, b) => s + b.new, 0);
  const xOf = (i) => pad.l + (w - pad.l - pad.r) * i / Math.max(1, buckets.length - 1);
  const pts = buckets.map((b, i) => { acc += b.new; return { x: xOf(i), v: acc, b }; });
  const max = Math.max(5, ...pts.map(p => p.v)), min = Math.min(...pts.map(p => p.v), 0);
  const y = (v) => pad.t + (h - pad.t - pad.b) * (1 - (v - min) / Math.max(1, max - min));
  c.strokeStyle = css('--line'); c.lineWidth = 1; c.fillStyle = css('--muted'); c.font = '10px system-ui';
  for (let i = 0; i <= 3; i++) {
    const yy = Math.round(pad.t + (h - pad.t - pad.b) * i / 3) + .5;
    c.beginPath(); c.moveTo(pad.l, yy); c.lineTo(w - pad.r, yy); c.stroke();
    c.fillText(String(Math.round(max - (max - min) * i / 3)), 4, yy + 3);
  }
  const grad = c.createLinearGradient(0, pad.t, 0, h - pad.b);
  grad.addColorStop(0, css('--accent') + '40'); grad.addColorStop(1, css('--accent') + '00');
  c.beginPath(); c.moveTo(pts[0].x, y(pts[0].v));
  pts.forEach(p => c.lineTo(p.x, y(p.v)));
  c.lineTo(pts[pts.length - 1].x, h - pad.b); c.lineTo(pts[0].x, h - pad.b); c.closePath();
  c.fillStyle = grad; c.fill();
  c.beginPath(); c.moveTo(pts[0].x, y(pts[0].v));
  pts.forEach(p => c.lineTo(p.x, y(p.v)));
  c.strokeStyle = css('--accent'); c.lineWidth = 2; c.stroke();
  axisLabels(c, buckets, pad, w, h, xOf);
  // итог на конце линии вместо всплывающей подсказки
  const last = pts[pts.length - 1];
  c.fillStyle = css('--accent');
  c.beginPath(); c.arc(last.x, y(last.v), 3.5, 0, 7); c.fill();
  c.font = '600 11px system-ui'; c.textAlign = 'end';
  c.fillText(String(last.v), Math.min(last.x + 22, w - 4), Math.max(pad.t + 9, y(last.v) - 8));
  c.textAlign = 'start';
}

/* ---------------- статистика ---------------- */
/* Переключатель задаёт, чем меряется один столбец: днём, неделей, месяцем
   или всей историей. Раньше он смешивал период и шаг — «90 дней» молча
   рисовались неделями, и было непонятно, что означает столбец. */
const SCALES = {
  day:   ['День',      'day',   14, 'по дням'],
  week:  ['Неделя',    'week',  12, 'по неделям'],
  month: ['Месяц',     'month', 12, 'по месяцам'],
  all:   ['Всё время', 'month',  0, 'за всё время'],
};

/* сколько месяцев прошло с первого дня занятий — для шкалы «всё время» */
function monthsOfHistory() {
  const dates = Object.keys(S.prog.days || {}).sort();
  if (!dates.length) return 1;
  const first = new Date(dates[0] + 'T00:00:00'), now = new Date();
  return Math.max(1, (now.getFullYear() - first.getFullYear()) * 12 + now.getMonth() - first.getMonth() + 1);
}

ROUTES.stats = function () {
  const c = counts();
  const key = SCALES[S.statsScale] ? S.statsScale : 'day';
  const [, scale, count, periodLabel] = SCALES[key];
  const buckets = statsBuckets(scale, key === 'all' ? monthsOfHistory() : count);
  const sum = (f) => buckets.reduce((s, b) => s + b[f], 0);
  // итоги под графиком — ровно за то, что на нём нарисовано; «за всё время» — отдельная шкала
  const span = key === 'all' ? 'всё время'
    : plural(count, ...{ day: ['день', 'дня', 'дней'], week: ['неделю', 'недели', 'недель'], month: ['месяц', 'месяца', 'месяцев'] }[scale]);

  const byLevel = {};
  for (const l of LEVELS) byLevel[l] = { total: 0, m: 0, l: 0, k: 0 };
  for (const w of S.words) {
    const p = wp(w.id), b = byLevel[w.lvl];
    b.total++;
    if (p.s === 'mastered') b.m++; else if (p.s === 'learning') b.l++; else if (p.s === 'known') b.k++;
  }
  const catRows = S.cats.map(cat => {
    let total = 0, m = 0, l = 0, k = 0;
    for (const w of S.words) {
      if (!w.cats.includes(cat.id)) continue;
      total++;
      const st = wp(w.id).s;
      if (st === 'mastered') m++; else if (st === 'learning') l++; else if (st === 'known') k++;
    }
    return { cat, total, m, l, k };
  }).sort((a, b) => (b.m / (b.total || 1)) - (a.m / (a.total || 1)) || b.m - a.m);

  /* Полоска темы или уровня — одна величина: доля выученных слов из всех слов
     темы. Число справа — ровно длина полоски, поэтому легенда не нужна.
     Слова в изучении сюда не входят: это ещё не результат. */
  const barRow = (name, b) => `<div class="cp-row"><span class="nm">${name}</span>
      <span class="bar"><i style="width:${b.total ? b.m / b.total * 100 : 0}%;background:var(--green)"></i></span>
      <span class="val">${b.m}/${b.total}</span></div>`;

  const legendRow = (color, name, value) => `<div class="mrow">
      <span class="mtot num">${value}</span>
      <span class="mdot" style="background:${color}"></span><span class="mname">${name}</span></div>`;

  const box = el(`<div>
    ${subHead('Статистика', 'menu')}
    <div class="page-head">
      <div><p class="sub">Весь словарь: ${S.words.length} лексем, из них ${S.trainable.length} в тренировках</p></div>
    </div>

    <div class="grid stats-grid" style="margin-bottom:16px">
      <div class="stat green"><div class="n num">${c.mastered}</div><div class="l">Выучено</div></div>
      <div class="stat orange"><div class="n num">${c.learning}</div><div class="l">Изучается</div></div>
      <div class="stat purple"><div class="n num">${c.known}</div><div class="l">Уже знаю</div></div>
      <div class="stat blue"><div class="n num">${((c.mastered + c.known + c.learning) / c.total * 100).toFixed(1)}%</div>
        <div class="l">Охват словаря</div></div>
      <div class="stat"><div class="n num">${ico('fire')} ${streakNow()}</div><div class="l">Серия дней · рекорд ${Math.max(S.prog.best || 0, streakNow())}</div></div>
    </div>

    <!-- Период влияет только на два графика ниже: плитки над ним — состояние
         на сейчас, поэтому переключатель стоит между ними, а не в шапке. -->
    <div class="toolbar">
      ${Object.entries(SCALES).map(([k, v]) =>
        `<button class="chip scale ${key === k ? 'on' : ''}" data-scale="${k}">${v[0]}</button>`).join('')}
    </div>

    <div class="chart-card" style="margin-bottom:16px">
      <h3>Активность ${periodLabel}</h3>
      <p class="cap">Сколько слов перешло в каждый статус · все категории и уровни</p>
      <div class="chart-scroll"><canvas id="c-rev" height="164"></canvas></div>
      <div class="metrics">
        <div class="mhead">Итого за ${span}</div>
        ${legendRow('var(--gold)', 'Взято в изучение', sum('started'))}
        ${legendRow('var(--green)', 'Выучено', sum('new'))}
        ${legendRow('var(--slate)', 'Уже знаю', sum('known'))}
      </div>
    </div>

    <div class="chart-card" style="margin-bottom:16px">
      <h3>Всего выучено слов</h3>
      <p class="cap">Накопительно · ${periodLabel}</p>
      <canvas id="c-cum" height="178"></canvas>
    </div>

    <div class="grid" style="grid-template-columns:1fr 1fr">
      <div class="chart-card"><h3>По уровням</h3><p class="cap">Сколько слов уровня выучено — из всех слов уровня</p>
        <div class="cat-progress">${LEVELS.map(l => barRow(`<b>${l}</b>`, byLevel[l])).join('')}</div></div>
      <div class="chart-card"><h3>По категориям</h3><p class="cap">Сколько слов темы выучено — из всех слов темы · ${plural(S.cats.length, 'категория', 'категории', 'категорий')}</p>
        <div class="cat-progress">${catRows.map(r => barRow(`${catIcon(r.cat.id)} ${esc(r.cat.name)}`, r)).join('')}</div></div>
    </div>
  </div>`);
  bindSubHead(box);
  $$('.chip.scale', box).forEach(b => b.onclick = () => { S.statsScale = b.dataset.scale; render(); });
  setTimeout(() => { drawActivity($('#c-rev'), buckets); drawCumulative($('#c-cum'), buckets); }, 0);
  return box;
};

/* ---------------- настройки ----------------
   Обычная страница меню, как статистика и алфавит, а не окно поверх экрана:
   с той же шапкой «Назад» и тем же жестом возврата от левого края. */
ROUTES.settings = function () {
  const st = S.prog.set;
  const sw = (on) => `<div class="switch ${on ? 'on' : ''}"><i></i></div>`;
  const row = (label, desc, control) => `<div class="set-row"><div><div class="lbl">${label}</div>
      <div class="desc">${desc}</div></div>${control}</div>`;
  const bg = el(`<div class="settings-page">
    ${subHead('Настройки', 'menu')}

    <div class="set-sect">Внешний вид</div>
    <div class="set-group">
      ${row('Тема', 'Тёмная бережёт глаза вечером', `<select id="s-theme">
        <option value="system" ${themePref() === 'system' ? 'selected' : ''}>Как в системе</option>
        <option value="dark" ${themePref() === 'dark' ? 'selected' : ''}>Тёмная</option>
        <option value="light" ${themePref() === 'light' ? 'selected' : ''}>Светлая</option></select>`)}
    </div>

    <div class="set-sect">Изучение слов</div>
    <div class="set-group">
      ${row('Новых слов в день', 'Дневная норма: столько слов даётся в порциях',
        `<input type="number" id="s-new" min="1" max="200" value="${st.newPerDay}">`)}
      ${row('Сколько верных ответов до «выучено»', 'Столько раз нужно ответить верно, чтобы слово считалось выученным',
        `<select id="s-mreps">${[3, 5, 7, 10].map(n =>
          `<option value="${n}" ${masterReps() === n ? 'selected' : ''}>${n}</option>`).join('')}</select>`)}
      ${row('Режим повторения', 'Как проверять себя, когда слово возвращается', `<select id="s-rmode">
        <option value="choose" ${st.reviewMode === 'choose' ? 'selected' : ''}>Выбирать способ каждый раз</option>
        <option value="recall" ${st.reviewMode === 'recall' ? 'selected' : ''}>Вспомнил / не вспомнил</option>
        <option value="choice" ${st.reviewMode === 'choice' ? 'selected' : ''}>Выбор из вариантов</option>
        <option value="mix" ${st.reviewMode === 'mix' ? 'selected' : ''}>Вперемешку</option></select>`)}
      ${row('Выдавать на повторение', 'Слова из всего словаря или только из выбранных тем', `<select id="s-scope">
        <option value="selected" ${st.reviewScope !== 'all' ? 'selected' : ''}>Только выбранные категории</option>
        <option value="all" ${st.reviewScope === 'all' ? 'selected' : ''}>Весь словарь</option></select>`)}
      ${row('Освежать выученные слова', 'Выученное вернётся через месяц, потом раз в три месяца',
        `<span data-sw="refresh">${sw(st.refresh !== false)}</span>`)}
      ${row('Инвертировать смахивания', 'Поменять местами «вспомнил» и «не вспомнил»',
        `<span data-sw="invertSwipe">${sw(st.invertSwipe)}</span>`)}
    </div>

    <div class="set-sect">Произношение</div>
    <div class="set-group">
      ${row('Голос', L.voice.note, L.voice.single
        ? `<b>${L.voice.f}</b>`
        : `<select id="s-voice">
        <option value="f" ${st.voice === 'f' ? 'selected' : ''}>${L.voice.f}</option>
        <option value="m" ${st.voice === 'm' ? 'selected' : ''}>${L.voice.m}</option></select>`)}
      ${row('Произносить автоматически', 'Слово озвучивается при показе карточки',
        `<span data-sw="autoplay">${sw(st.autoplay)}</span>`)}
      ${row('Скорость речи', '<span id="s-speed-val">' + (st.speed || 1).toFixed(1) + '</span>×',
        `<input type="range" id="s-speed" min="0.5" max="1.5" step="0.1" value="${st.speed || 1}">`)}
      ${row('Показывать транслитерацию', L.translitNote, `<span data-sw="translit">${sw(st.translit)}</span>`)}
      ${audioOfflineOk() ? row('Озвучка без интернета', '<span id="s-off-st">Проверяю…</span>',
        `<button class="btn ghost sm" id="s-off" hidden>Скачать</button>`) : ''}
      ${row('Проверить звук', 'Если слова молчат: покажет, дело в файлах приложения или в устройстве',
        `<button class="btn ghost sm" id="s-check">Проверить</button>`)}
    </div>
    <div id="s-check-slot"></div>

    ${NOTIFY && pushState().allowed ? pushSection(row, sw) : ''}

    <div class="set-sect">Резервная копия</div>
    <p class="set-note">Прогресс хранится только на этом устройстве. Если удалить значок с экрана
      «Домой», iOS сотрёт его вместе с приложением — поэтому время от времени сохраняйте копию.</p>
    <div class="menu-card">
      <button class="menu-row" id="s-sync"><span class="mi">${ico('cloud')}</span>
        <span class="mt"><b>Копия на сервере</b><i id="s-sync-st">${syncStatusText()}</i></span>
        <span class="ma">${ico('refresh')}</span></button>
      <button class="menu-row" id="s-copy"><span class="mi">${ico('clip')}</span>
        <span class="mt"><b>Скопировать код</b><i>Весь прогресс текстом — сохраните его в Заметках или письме себе</i></span></button>
      <button class="menu-row" id="s-paste"><span class="mi">${ico('again')}</span>
        <span class="mt"><b>Восстановить из кода</b><i>Прогресс станет таким, каким был при копировании; нынешний заменится</i></span></button>
      <button class="menu-row" id="s-export"><span class="mi">${ico('down')}</span>
        <span class="mt"><b>Сохранить файлом</b><i>То же, что код. С экрана «Домой» iOS не всегда даёт сохранить файл</i></span></button>
      <button class="menu-row" id="s-import"><span class="mi">${ico('up')}</span>
        <span class="mt"><b>Загрузить из файла</b><i>Прогресс из сохранённого файла; нынешний заменится</i></span></button>
    </div>

    <!-- Сброс — последним и отдельно от всего: случайно до него не долистать
         и не нажать вместо соседней кнопки. Подтверждается словом, а не одним касанием. -->
    <div class="danger-zone">
      <button class="danger-link" id="s-reset">Сбросить весь прогресс</button>
      <p>Удалит статусы всех слов, статистику, серию дней и настройки на этом устройстве</p>
    </div>
  </div>`);

  bindSubHead(bg);
  $$('[data-sw]', bg).forEach(node => node.onclick = () => {
    const k = node.dataset.sw;
    const tri = (k === 'refresh');
    st[k] = tri ? !(st[k] !== false) : !st[k];
    node.firstElementChild.classList.toggle('on', tri ? st[k] !== false : !!st[k]);
    saveProgress();

  });
  $('#s-theme', bg).onchange = (e) => { localStorage.setItem(THEME_KEY, e.target.value); applyTheme(); };
  const voiceSel = $('#s-voice', bg);
  if (voiceSel) voiceSel.onchange = (e) => { 
    stopOffline(); AD.note = '';                  // качается всегда только выбранный голос
    st.voice = e.target.value; saveProgress(); speak(L.sample); paintOffline();
  };
  if ($('#s-off', bg)) {
    $('#s-off', bg).onclick = () => {
      if (AD.run) { stopOffline(); setOfflineMark(null); paintOffline(); return; }
      setOfflineMark({ voice: curVoice(), done: false });
      downloadAudio();
    };
    setTimeout(paintOffline, 0);                  // строка появится на странице после отрисовки
  }
  $('#s-rmode', bg).onchange = (e) => { st.reviewMode = e.target.value; saveProgress(); S.session = null; dropSession(); };
  $('#s-scope', bg).onchange = (e) => { st.reviewScope = e.target.value; saveProgress(); S.session = null; dropSession(); };
  $('#s-mreps', bg).onchange = (e) => { st.masterReps = +e.target.value; saveProgress(); S.session = null; dropSession(); };
  $('#s-new', bg).onchange = (e) => {
    st.newPerDay = Math.max(1, Math.min(200, +e.target.value || 12));
    S.extraNew = false; S.session = null; saveProgress();
  };
  const speed = $('#s-speed', bg);
  speed.oninput = (e) => { st.speed = +e.target.value; $('#s-speed-val', bg).textContent = st.speed.toFixed(1); };
  speed.onchange = () => { saveProgress(); speak(L.sample); };

  $('#s-check', bg).onclick = async () => {
    const word = L.sample, lines = [];
    lines.push(`индекс озвучки: ${Object.keys(S.audio).length} записей`);
    const url = audioUrl(word);
    lines.push(`адрес файла: ${url || 'НЕ НАЙДЕН'}`);
    if (url) {
      try { const r = await fetch(url); lines.push(`загрузка файла: ${r.status} ${r.ok ? 'ок' : 'ошибка'}`); }
      catch (e) { lines.push('загрузка файла: сеть недоступна'); }
      const a = new Audio(url);
      a.playbackRate = st.speed || 1;
      try {
        await a.play();
        await new Promise(r => setTimeout(r, 600));
        lines.push(a.currentTime > 0 ? `воспроизведение: идёт (${a.currentTime.toFixed(1)} с)` : 'воспроизведение: не началось');
      } catch (e) { lines.push('воспроизведение: отказ — ' + e.name); }
    }
    const out = $('#s-check-out', bg) || el('<pre id="s-check-out"></pre>');
    out.textContent = lines.join('\n');
    $('#s-check-slot', bg).appendChild(out);
  };
  if ($('#s-push', bg)) bindPushSettings(bg);
  $('#s-sync', bg).onclick = async () => {
    const st = $('#s-sync-st', bg);
    st.textContent = 'сохраняю…';
    syncDirty = true;
    const ok = await syncPush();
    st.textContent = syncStatusText();
    toast(ok ? 'Копия сохранена' : 'Не удалось сохранить копию');
  };
  $('#s-copy', bg).onclick = () => {
    // Safari отдаёт буфер обмена только тому вызову, что начался прямо в обработчике
    // нажатия, а сжатие асинхронное. Поэтому буферу передаётся обещание, а не готовый
    // текст: разрешение удерживается, пока код собирается.
    const ready = progCode();
    ready.catch(() => {});                          // ошибку разбираем ниже, здесь глушим
    const done = (code) => toast(`Код скопирован (${codeSize(code)}) — вставьте его в Заметки`);
    const manual = () => ready.then(showCode, () => toast('Не удалось собрать код'));
    if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
      const blob = ready.then(c => new Blob([c], { type: 'text/plain' }));
      navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
        .then(() => ready.then(done), manual);
    } else {
      ready.then(c => navigator.clipboard.writeText(c).then(() => done(c), manual), manual);
    }
  };
  $('#s-paste', bg).onclick = () => {
    const w = el(`<div class="modal-bg"><div class="modal">
      <h2>Восстановить из кода</h2>
      <p class="set-note">Вставьте сюда код, сохранённый раньше. Текущий прогресс будет заменён.</p>
      <textarea id="s-code-in" rows="6" placeholder="${CODE_TAG}1..."></textarea>
      <div style="display:flex;gap:9px;margin-top:14px">
        <button class="btn ghost sm" id="s-code-cancel">Отмена</button>
        <button class="btn primary sm" id="s-code-ok" style="margin-left:auto">Восстановить</button>
      </div>
    </div></div>`);
    $('#s-code-cancel', w).onclick = () => w.remove();
    w.onclick = (e) => { if (e.target === w) w.remove(); };
    $('#s-code-ok', w).onclick = async () => {
      try {
        const p = await fromCode($('#s-code-in', w).value);
        applyRestored(p);
        w.remove(); render(); toast('Прогресс восстановлен');
      } catch (e) { toast('Код не распознан'); }
    };
    document.body.appendChild(w);
    $('#s-code-in', w).focus();
  };
  $('#s-export', bg).onclick = () => {
    const blob = new Blob([JSON.stringify(S.prog)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${L.key}-progress-${today()}.json`;
    a.click();
  };
  $('#s-import', bg).onclick = () => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.json';
    inp.onchange = () => {
      const fr = new FileReader();
      fr.onload = () => {
        try {
          applyRestored(JSON.parse(fr.result));
          render(); toast('Прогресс загружен');
        } catch (e) { toast('Не удалось прочитать файл'); }
      };
      fr.readAsText(inp.files[0]);
    };
    inp.click();
  };
  const RESET_WORD = 'сбросить';
  $('#s-reset', bg).onclick = () => {
    const w = el(`<div class="modal-bg"><div class="modal">
      <h2>Сбросить весь прогресс?</h2>
      <p class="set-note">Пропадут статусы всех слов, статистика, серия дней и настройки. Вернуть их
        можно только из сохранённого кода или файла — если свежей копии нет, сначала сделайте её.</p>
      <p class="set-note" style="margin-top:12px">Чтобы подтвердить, напишите: <b>${RESET_WORD}</b></p>
      <input type="text" id="s-reset-in" autocomplete="off" autocapitalize="off" spellcheck="false">
      <div style="display:flex;gap:9px;margin-top:14px">
        <button class="btn ghost sm" id="s-reset-cancel">Отмена</button>
        <button class="btn sm danger" id="s-reset-ok" style="margin-left:auto" disabled>Сбросить</button>
      </div>
    </div></div>`);
    const inp = $('#s-reset-in', w), ok = $('#s-reset-ok', w);
    inp.oninput = () => { ok.disabled = inp.value.trim().toLowerCase() !== RESET_WORD; };
    $('#s-reset-cancel', w).onclick = () => w.remove();
    w.onclick = (e) => { if (e.target === w) w.remove(); };
    ok.onclick = () => {
      if (ok.disabled) return;
      S.prog = defaultProgress(); S.session = null; dropSession(); dropLearn();
      saveProgress(); w.remove(); render(); toast('Прогресс сброшен');
    };
    document.body.appendChild(w);
    inp.focus();
  };
  return bg;
};

/* ---------------- копия прогресса на сервере ----------------
   Главное хранилище — по-прежнему телефон: приложение работает без сети, а на
   сервер (Supabase) уходит копия. Входа нет: при первом сохранении приложение
   само заводит анонимный аккаунт и дальше пишет от его имени; чужие строки
   правила базы не показывают. Ключ ниже публичный по устройству — он только
   открывает дверь, а что за ней можно, решают правила базы.
   Сохраняем не на каждый ответ, а не чаще раза в две минуты и ещё раз, когда
   приложение сворачивают. Весь обмен — в этих функциях: сменится хранилище —
   меняется только этот раздел. */
const SYNC = {
  url: 'https://lvkjktepfspbmwfyldxm.supabase.co',
  key: 'sb_publishable_X8pUVRuMBN-Y7rmQ_KZWNQ_h6GzZq6F',
  every: 2 * 60e3,
};
const SYNC_KEY = `${L.key}_sync_v1`;
// локальная проверка на машине разработчика на сервер не пишет: иначе каждая
// проверка с чистым хранилищем заводила бы новый пустой аккаунт
const SYNC_OFF = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
let syncTimer = null, syncBusy = false, syncDirty = false;

function syncState() {
  try { return JSON.parse(localStorage.getItem(SYNC_KEY)) || {}; } catch (e) { return {}; }
}
function setSyncState(patch) {
  const st = Object.assign(syncState(), patch);
  try { localStorage.setItem(SYNC_KEY, JSON.stringify(st)); } catch (e) {}
  return st;
}

/* Действующий пропуск: свежий — как есть, истёкший — продлеваем, а если
   аккаунта ещё нет — заводим анонимный. Если продлить не дала сеть, новый
   аккаунт не заводим: иначе копия разъехалась бы по двум аккаунтам. */
async function syncToken() {
  let st = syncState();
  const now = Date.now() / 1000;
  if (st.access && st.exp - 60 > now) return st.access;
  const headers = { apikey: SYNC.key, 'Content-Type': 'application/json' };
  let r = null;
  if (st.refresh) {
    r = await fetch(`${SYNC.url}/auth/v1/token?grant_type=refresh_token`,
      { method: 'POST', headers, body: JSON.stringify({ refresh_token: st.refresh }) });
    if (!r.ok && r.status >= 500) throw new Error('сервер недоступен');
  }
  if (!r || !r.ok) {
    r = await fetch(`${SYNC.url}/auth/v1/signup`, { method: 'POST', headers, body: '{"data":{}}' });
    if (!r.ok) throw new Error(r.status === 422 ? 'анонимный вход выключен' : `вход: ${r.status}`);
  }
  const j = await r.json();
  st = setSyncState({
    access: j.access_token, refresh: j.refresh_token,
    exp: j.expires_at || now + (j.expires_in || 3600), uid: j.user ? j.user.id : st.uid,
  });
  return st.access;
}

function syncSoon() {
  syncDirty = true;
  if (syncTimer) return;
  const wait = Math.max(0, SYNC.every - (Date.now() - (syncState().at || 0)));
  syncTimer = setTimeout(() => { syncTimer = null; syncPush(); }, wait);
}

async function syncPush(leaving) {
  if (SYNC_OFF || !syncDirty || syncBusy || !navigator.onLine) return false;
  syncBusy = true;
  try {
    const token = await syncToken();
    const body = JSON.stringify({
      app: L.key, schema_version: PROGRESS_VERSION, data: S.prog,
      client_saved_at: new Date().toISOString(), client_day: today(),
    });
    const r = await fetch(`${SYNC.url}/rest/v1/progress?on_conflict=user_id,app`, {
      method: 'POST',
      // при сворачивании страница может закрыться посреди запроса: keepalive
      // доводит его до конца, но берёт только тела до 64 КБ
      keepalive: !!leaving && body.length < 60000,
      headers: {
        apikey: SYNC.key, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
      },
      body,
    });
    if (!r.ok) throw new Error(`сохранение: ${r.status}`);
    syncDirty = false;
    setSyncState({ at: Date.now(), err: null });
    return true;
  } catch (e) {
    setSyncState({ err: String(e && e.message || e) });
    return false;
  } finally {
    syncBusy = false;
  }
}

function bindSync() {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') syncPush(true);
  });
  window.addEventListener('online', () => { if (syncDirty) syncPush(); });
  syncSoon();                                   // при запуске — свежая копия того, что есть
}

function syncStatusText() {
  const st = syncState();
  if (st.err && (!st.at || Date.now() - st.at > SYNC.every * 2)) return `не удалось: ${st.err}`;
  if (!st.at) return 'ещё не сохранялась';
  const m = Math.floor((Date.now() - st.at) / 60e3);
  if (m < 1) return 'сохранена только что';
  if (m < 60) return `сохранена ${plural(m, 'минуту', 'минуты', 'минут')} назад`;
  const h = Math.floor(m / 60);
  if (h < 24) return `сохранена ${plural(h, 'час', 'часа', 'часов')} назад`;
  return `сохранена ${new Date(st.at).toLocaleDateString('ru-RU')}`;
}

/* ---------------- напоминания ----------------
   Push на телефон, если дневная норма новых слов ещё не взята. Работает только
   у приложения с экрана «Домой» (iOS 16.4+). Включается ключом notify в
   config.js — без него раздела нет совсем, — а дальше сервер решает, кому
   можно: проверка push_allowed. Шлёт сервер (функция по расписанию раз в
   10 минут); он же читает копию прогресса и выбирает текст. Здесь —
   только подписка устройства и её настройки. */
const NOTIFY = L.notify;
const PUSH_KEY = `${L.key}_push_v1`;

function pushState() {
  try { return JSON.parse(localStorage.getItem(PUSH_KEY)) || {}; } catch (e) { return {}; }
}
function setPushState(patch) {
  const st = Object.assign(pushState(), patch);
  try { localStorage.setItem(PUSH_KEY, JSON.stringify(st)); } catch (e) {}
  return st;
}
function pushSupported() {
  return !!(navigator.serviceWorker && window.PushManager && window.Notification);
}
const pushTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

async function pushApi(path, method, body, prefer) {
  if (SYNC_OFF) throw new Error('локальная проверка');   // как и копия: не заводить пустых аккаунтов
  const token = await syncToken();
  const r = await fetch(`${SYNC.url}${path}`, {
    method,
    headers: {
      apikey: SYNC.key, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`${r.status}`);
  return r;
}

function b64uBytes(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

/* подписать устройство (или освежить подписку) и записать её на сервер */
async function pushSubscribe() {
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription() ||
    await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uBytes(NOTIFY.vapid) });
  const j = sub.toJSON();
  await pushApi('/rest/v1/push_subs?on_conflict=user_id,app', 'POST', {
    app: L.key, endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth,
    enabled: true, tz: pushTz(),
    updated_at: new Date().toISOString(),
  }, 'resolution=merge-duplicates,return=minimal');
}
const pushPatch = (patch) => pushApi(`/rest/v1/push_subs?app=eq.${L.key}`, 'PATCH',
  { ...patch, updated_at: new Date().toISOString() }, 'return=minimal');

/* При запуске: узнать, разрешены ли напоминания этому аккаунту, и освежить
   подписку — iOS иногда меняет её адрес, а часовой пояс мог смениться. */
async function bindPush() {
  if (!NOTIFY || SYNC_OFF || !navigator.onLine || !syncState().refresh) return;
  try {
    const r = await pushApi('/rest/v1/rpc/push_allowed', 'POST', { p_app: L.key });
    const allowed = (await r.json()) === true, was = pushState().allowed;
    setPushState({ allowed });
    // ответ приходит через секунду-другую после запуска: если настройки уже
    // открыты, раздел должен появиться сразу, а не при следующем заходе
    if (allowed !== was && S.route === 'settings') render();
    if (pushState().allowed && pushState().on && pushSupported() && Notification.permission === 'granted') {
      await pushSubscribe();
    }
  } catch (e) { /* без сети — в следующий раз */ }
}

/* раздел «Напоминания» в настройках: только включить или выключить. Когда
   слать, решает сервер (вечером, если норма не взята); row и sw — строители
   строк из настроек. Строка под разделом пуста и появляется только при ошибке. */
function pushSection(row, sw) {
  return `<div class="set-sect">Напоминания</div>
    <div class="set-group">
      ${row('Присылать уведомления', '',
        `<span id="s-push">${sw(pushState().on && pushSupported())}</span>`)}
    </div>
    <p class="set-note" id="s-push-note" style="margin-top:8px" hidden></p>`;
}

function bindPushSettings(bg) {
  const swEl = $('#s-push', bg), noteEl = $('#s-push-note', bg);
  const say = (msg) => { noteEl.textContent = msg || ''; noteEl.hidden = !msg; };
  let busy = false;
  swEl.onclick = async () => {
    if (busy) return;
    if (!pushSupported()) { say('Уведомления работают только в приложении, открытом со значка на экране «Домой».'); return; }
    busy = true; say();
    try {
      if (!pushState().on) {
        // разрешение — первым делом: iOS спрашивает его только прямо из нажатия
        if (await Notification.requestPermission() !== 'granted') {
          say('Уведомления запрещены. Разрешить: Настройки iPhone → Уведомления → значок приложения.');
          return;
        }
        await pushSubscribe();
        setPushState({ on: true });
      } else {
        await pushPatch({ enabled: false });
        setPushState({ on: false });
      }
      swEl.firstElementChild.classList.toggle('on', pushState().on);
    } catch (e) {
      say('Не получилось: нет связи с сервером. Попробуйте ещё раз.');
    } finally { busy = false; }
  };
}

/* ---------------- резервная копия прогресса ----------------
   Прогресс живёт в localStorage, а его iOS стирает вместе с веб-приложением,
   если убрать значок с экрана «Домой». Скачивание файла в standalone-режиме
   Safari игнорирует, поэтому копия отдаётся текстом: сжимаем JSON и кодируем
   в base64, чтобы код можно было просто скопировать в Заметки. */
const CODE_TAG = LS_KEY.slice(0, 2).toUpperCase();

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}
function unb64(str) {
  const bin = atob(str), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function progCode() {
  const json = JSON.stringify(S.prog);
  const raw = new TextEncoder().encode(json);
  if (!window.CompressionStream) return CODE_TAG + '0' + b64(raw);
  const packed = await new Response(
    new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'))
  ).arrayBuffer();
  return CODE_TAG + '1' + b64(new Uint8Array(packed));
}

async function fromCode(code) {
  code = (code || '').replace(/\s+/g, '');
  const tag = code.slice(0, 2), ver = code[2], body = code.slice(3);
  if (tag !== CODE_TAG) throw new Error('код от другого приложения');
  let json;
  if (ver === '0') json = new TextDecoder().decode(unb64(body));
  else if (ver === '1') json = await new Response(
    new Blob([unb64(body)]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  ).text();
  else throw new Error('формат');
  return JSON.parse(json);
}

function applyRestored(p) {
  if (!p || typeof p !== 'object' || !p.w) throw new Error('формат');
  S.prog = p;
  S.prog.set = Object.assign(defaultProgress().set, p.set || {});
  S.prog.w = p.w || {}; S.prog.days = p.days || {}; S.prog.les = p.les || {};
  S.session = null;
  dropSession(); dropLearn();
  saveProgress();
}

function codeSize(code) {
  return code.length < 1024 ? plural(code.length, 'символ', 'символа', 'символов')
                            : Math.round(code.length / 1024) + ' КБ';
}

/* показать код, когда буфер обмена недоступен */
function showCode(code) {
  const w = el(`<div class="modal-bg"><div class="modal">
    <h2>Код прогресса</h2>
    <p class="set-note">Скопируйте текст целиком и сохраните его, например в Заметках.</p>
    <textarea id="s-code-out" rows="6" readonly></textarea>
    <div style="display:flex;gap:9px;margin-top:14px">
      <button class="btn ghost sm" id="s-code-copy">${ico('clip')} Скопировать</button>
      <button class="btn primary sm" id="s-code-done" style="margin-left:auto">Готово</button>
    </div>
  </div></div>`);
  $('#s-code-out', w).value = code;
  $('#s-code-copy', w).onclick = () => {           // код уже собран — обычной записи хватает
    navigator.clipboard.writeText(code)
      .then(() => toast(`Код скопирован (${codeSize(code)})`),
            () => toast('Буфер обмена недоступен — выделите текст и скопируйте вручную'));
  };
  $('#s-code-done', w).onclick = () => w.remove();
  w.onclick = (e) => { if (e.target === w) w.remove(); };
  document.body.appendChild(w);
  const ta = $('#s-code-out', w);
  ta.focus(); ta.setSelectionRange(0, code.length);
}

/* ---------------- оформление ---------------- */
function themePref() { return localStorage.getItem(THEME_KEY) || 'system'; }
function applyTheme() {
  const pref = themePref();
  const dark = pref === 'dark' ||
    (pref === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const btn = $('#theme-btn');
  if (btn) {
    btn.innerHTML = ico(dark ? 'sun' : 'moon');
    btn.title = pref === 'system' ? 'Тема: как в системе' : (dark ? 'Тёмная тема' : 'Светлая тема');
  }
  return dark;
}

/* ---------------- запуск ---------------- */
/* ---------------- фоновый узор ----------------
   Буквы родного письма мелкой сеткой — своя «монограмма» вместо однотонного
   фона. Общий код не знает, какое здесь письмо: буквы, шаг и кегль приходят
   из config.js, цвет — из темы. Слой лежит под содержимым и не прокручивается,
   поэтому узор виден только в промежутках между карточками. */
function paintWallpaper() {
  const p = L.pattern || {};
  const glyphs = String(p.glyphs || '').trim().split(/\s+/).filter(Boolean);
  let layer = document.getElementById('wallpaper');
  if (!glyphs.length) { if (layer) layer.remove(); return; }
  if (!layer) {
    layer = el('<div id="wallpaper" aria-hidden="true"></div>');
    document.body.insertBefore(layer, document.body.firstChild);
  }
  const step = p.step || 44;
  // слой шире экрана на клетку с каждой стороны, чтобы у краёв не было пустой полосы
  const cols = Math.ceil(window.innerWidth / step) + 2;
  const rows = Math.ceil(window.innerHeight / step) + 2;
  let html = '';
  for (let y = 0; y < rows; y++) {
    // каждый второй ряд сдвинут на половину шага: сетка читается ромбом,
    // а рядами буквы складывались бы в строку текста
    html += `<div class="wp-row"${y % 2 ? ` style="margin-left:${step / 2}px"` : ''}>`;
    for (let x = 0; x < cols; x++) {
      const ch = glyphs[(x + y * 3) % glyphs.length];
      const rev = p.flip && (x + y) % 2;
      html += `<span${rev ? ' class="rev"' : ''}>${esc(ch)}</span>`;
    }
    html += '</div>';
  }
  layer.className = L.script;
  layer.style.setProperty('--wp-step', step + 'px');
  layer.style.setProperty('--wp-size', (p.size || 21) + 'px');
  layer.innerHTML = html;
}

/* Касание по полосе состояния — той, где часы, — поднимает страницу наверх,
   как это делают системные приложения. Приложение с экрана «Домой» занимает
   и эту полосу, поэтому касание по ней доходит до страницы. Полоса ровно такой
   высоты, какую система отвела под вырез: на устройствах без выреза высота
   нулевая, и полоса ничему не мешает. */
function bindStatusBarTap() {
  const strip = el('<div id="to-top" aria-hidden="true"></div>');
  strip.onclick = () => window.scrollTo({ top: 0, behavior: 'smooth' });
  document.body.appendChild(strip);
}

/* ---------------- возврат смахиванием от левого края ----------------
   Приложение с экрана «Домой» открывается без браузерных кнопок, и привычного
   жеста «назад» в нём просто нет. Делаем свой, как в системных приложениях.

   Главное здесь — предыдущий экран виден уже во время движения. Как только
   палец касается края, экран, на который ведёт ссылка «Назад», рисуется слоем
   ниже и ставится левее с затемнением. Дальше текущий экран идёт за пальцем,
   а нижний подтягивается к своему месту и светлеет: получается, что верхний
   лист сдвигают, открывая тот, что под ним.

   Решают не пиксели, а доля ширины: увести надо почти до середины (45%), либо
   коротко, но быстро — бросок от 0,6 пикселя в миллисекунду. Поэтому случайное
   задевание края переходом не заканчивается. Не дотянули — оба экрана плавно
   возвращаются на свои места.

   В тренировках жест выключен: там смахивание по карточке уже означает ответ. */
const BACK_SAFE = ['home', 'dict', 'dictcat', 'menu', 'settings', 'cats', 'grammar', 'lessons', 'alphabet', 'stats', 'about'];

function bindEdgeBack() {
  const EDGE = 28, PART = 0.45, FLING = 0.6, FLING_MIN = 60, SLIP = 60, LAG = 0.3, DIM = 0.28;
  // START — на сколько пикселей палец должен уйти вправо, чтобы это был жест, а не касание
  const START = 10;
  let x0 = 0, y0 = 0, t0 = 0, dx = 0, armed = false, live = false, under = null, link = null;
  const main = () => $('#main');
  const busy = () => S.session || S.alphaQuiz || S.quiz;

  /* Нижний экран рисуем заранее, на касании: во время движения рисовать уже поздно. */
  const showUnder = (route) => {
    if (!BACK_SAFE.includes(route) || !ROUTES[route]) return null;
    const box = el('<div id="under" aria-hidden="true"><div class="under-inner"></div><div class="under-dim"></div></div>');
    try { $('.under-inner', box).appendChild(ROUTES[route]()); } catch (e) { return null; }
    document.body.appendChild(box);
    return box;
  };
  const place = (part) => {                            // part: 0 — начало жеста, 1 — конец
    const m = main();
    m.style.transform = `translateX(${dx}px)`;
    m.style.boxShadow = '-14px 0 28px rgba(0,0,0,.28)';
    if (!under) return;
    $('.under-inner', under).style.transform = `translateX(${-window.innerWidth * LAG * (1 - part)}px)`;
    $('.under-dim', under).style.opacity = String(DIM * (1 - part));
  };
  const clear = () => {
    const m = main();
    m.style.transition = ''; m.style.transform = ''; m.style.boxShadow = '';
    if (under) { under.remove(); under = null; }
  };

  /* Касание у края только «взводит» жест, экран при этом не трогаем. Раньше
     нижний экран рисовался и верхний сдвигался уже на касании — а у края стоит
     кнопка «Назад»: нажатие на её левую часть тормозило, и iPhone порой вовсе
     не засчитывал его, потому что под пальцем в этот момент перестраивалась
     страница. Теперь жест начинается, только когда палец действительно повёл вправо. */
  document.addEventListener('touchstart', (e) => {
    armed = live = false;
    if (e.touches.length !== 1 || busy()) return;
    const t = e.touches[0];
    if (t.clientX > EDGE) return;
    link = $('.modal-bg') || $('#main .back-link');
    if (!link) return;
    x0 = t.clientX; y0 = t.clientY; t0 = Date.now(); dx = 0; armed = true;
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!armed && !live) return;
    const t = e.touches[0];
    dx = t.clientX - x0;
    if (armed) {
      if (Math.abs(t.clientY - y0) > SLIP) { armed = false; return; }
      if (dx < START) return;
      armed = false; live = true;
      under = link.classList.contains('modal-bg') ? null : showUnder(link.dataset.back);
    }
    // палец повело вертикально — это прокрутка, а не возврат
    if (Math.abs(t.clientY - y0) > SLIP) { live = false; clear(); return; }
    if (dx >= 0) place(Math.min(1, dx / window.innerWidth));
  }, { passive: true });

  document.addEventListener('touchend', () => {
    armed = false;
    if (!live) return;
    live = false;
    const m = main(), w = window.innerWidth;
    // очень короткие жесты в расчёт скорости не берём: рывок в один кадр
    // (а иногда и одно событие) давал бы бесконечную скорость
    const ms = Date.now() - t0;
    const speed = ms > 30 ? dx / ms : 0;
    const done = dx > w * PART || (dx > FLING_MIN && speed > FLING);
    const ease = 'cubic-bezier(.22,.61,.36,1)';
    const inner = under && $('.under-inner', under), dim = under && $('.under-dim', under);
    if (inner) { inner.style.transition = `transform .22s ${ease}`; dim.style.transition = 'opacity .22s'; }
    m.style.transition = `transform .22s ${ease}, box-shadow .22s`;

    if (!done) {                                       // не дотянули — всё возвращается на место
      dx = 0; place(0);
      setTimeout(clear, 240);
      return;
    }
    m.style.transform = `translateX(${w}px)`;          // верхний лист уходит целиком
    if (inner) { inner.style.transform = 'none'; dim.style.opacity = '0'; }
    setTimeout(() => {
      clear();
      if (link.classList.contains('modal-bg')) link.remove(); else link.click();
    }, 220);
  }, { passive: true });

  // система отобрала касание (звонок, уведомление) — жест отменяется, экран на место
  document.addEventListener('touchcancel', () => {
    armed = false;
    if (!live) return;
    live = false; dx = 0; clear();
  }, { passive: true });
}

/* Разбор словаря: нужен и при запуске, и когда служебный работник сообщил,
   что на сервере лежит свежая версия. */
function applyWords(wd) {
  S.words = wd.words; S.cats = wd.categories;
  S.byId = new Map();
  for (const w of S.words) S.byId.set(w.id, w);
  S.trainable = S.words.filter(w => w.q);
  S.byCat = new Map();
  for (const w of S.trainable) for (const c of w.cats) {
    if (!S.byCat.has(c)) S.byCat.set(c, []);
    S.byCat.get(c).push(w);
  }
}

/* Данные отдаются из памяти устройства, поэтому запуск мгновенный, а свежесть
   догоняет фоном: работник качает файл, сравнивает с сохранённым и, если тот
   изменился, присылает сюда сообщение. Перезапускать приложение не нужно. */
function bindDataUpdates() {
  if (!navigator.serviceWorker) return;
  const ends = (p) => (path) => path.endsWith(String(p).replace(/^\.?\//, ''));
  navigator.serviceWorker.addEventListener('message', async (e) => {
    const msg = e.data || {};
    if (msg.type !== 'data-updated' || !msg.path) return;
    const path = msg.path;
    try {
      if (ends(L.data.words)(path)) {
        applyWords(await fetch(L.data.words).then(r => r.json()));
        toast('Словарь обновился');
      } else if (ends(L.data.audio)(path)) {
        S.audio = await fetch(L.data.audio).then(r => r.json());
        resumeOffline();                          // к новым словам докачать звук
      }
      else if (ends(L.data.alphabet)(path)) S.alphabet = await fetch(L.data.alphabet).then(r => r.json());
      else if (ends(L.data.mnemonics)(path)) S.mnemo = await fetch(L.data.mnemonics).then(r => r.json());
      else if (ends(L.data.examples)(path)) S.examples = await fetch(L.data.examples).then(r => r.json());
      else if ((L.grammar || []).some(f => ends(f)(path))) {
        const i = (L.grammar || []).findIndex(f => ends(f)(path));
        const t = await fetch(L.grammar[i]).then(r => r.json());
        const at = S.grammar.findIndex(x => x.file === L.grammar[i]);
        if (at >= 0) S.grammar[at] = Object.assign(t, { file: L.grammar[i] });
      }
      else return;
      if (!S.session && !S.alphaQuiz && !S.quiz) render();   // в середине занятия экран не трогаем
    } catch (err) { /* не получилось — останемся на сохранённой версии до следующего запуска */ }
  });
}


/* ---------------- заставка ----------------
   Название пишется мелом, пока грузятся данные, — ожидание прячется в анимацию.
   Убираем её, когда готово и то и другое: данные загружены и прошло время,
   за которое слово успевает написаться. Касание по заставке убирает её сразу. */
const SPLASH_MIN = 2000;
function hideSplash(now) {
  const sp = document.getElementById('splash');
  if (!sp || sp.classList.contains('out')) return;
  // считаем от момента, когда заставка появилась, а не от начала загрузки:
  // на медленной сети иначе две секунды истекали раньше, чем её становилось видно
  const shown = window.SPLASH_AT || 0;
  const wait = now ? 0 : Math.max(0, SPLASH_MIN - (performance.now() - shown));
  setTimeout(() => {
    sp.classList.add('out');
    setTimeout(() => sp.remove(), 420);
  }, wait);
}
function bindSplashSkip() {
  const sp = document.getElementById('splash');
  if (sp) sp.addEventListener('click', () => hideSplash(true));
}

async function boot() {
  bindSplashSkip();
  S.prog = loadProgress();
  applyTheme();
  paintWallpaper();
  // следим за переключением тёмной темы в системе, пока пользователь не выбрал явно
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  mq.addEventListener('change', () => {
    if ((localStorage.getItem(THEME_KEY) || 'system') === 'system') { applyTheme(); render(); }
  });
  try {
    const [wd, al, ai, mn, ex, ls] = await Promise.all([
      fetch(L.data.words).then(r => r.json()),
      fetch(L.data.alphabet).then(r => r.json()),
      fetch(L.data.audio).then(r => r.json()).catch(() => ({})),
      fetch(L.data.mnemonics).then(r => r.json()).catch(() => ({})),
      // примеры употребления есть не у всех языков и не у всех слов — их отсутствие
      // не мешает приложению работать, блок просто не рисуется
      fetch(L.data.examples).then(r => r.json()).catch(() => ({})),
      // раздел грамматики есть не у всех языков; без него приложение работает как раньше
      Promise.all((L.grammar || []).map(f => fetch(f).then(r => r.json()).then(t => Object.assign(t, { file: f })).catch(() => null))),
    ]);
    applyWords(wd);
    S.alphabet = al; S.audio = ai;
    S.mnemo = mn || {}; S.examples = ex || {}; S.grammar = (ls || []).filter(Boolean);
    if (!Object.keys(S.audio).length) {
      setTimeout(() => toast('Озвучка не загрузилась — закройте приложение и откройте снова'), 800);
    }
  } catch (e) {
    hideSplash(true);
    $('#main').innerHTML = `<div class="empty"><div class="ico">${ico('warn')}</div><h3>Не удалось загрузить словарь</h3>
      <p>${L.launcherHint}</p></div>`;
    return;
  }
  $$('.tab').forEach(b => b.onclick = () => go(b.dataset.go));
  bindEdgeBack();
  bindStatusBarTap();
  bindDataUpdates();
  bindSync();
  bindPush();
  setTimeout(resumeOffline, 4000);                  // не мешая запуску
  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input,select,textarea')) return;
    if (S.alphaQuiz && S.alphaKeys) S.alphaKeys(e);
    else if (S.session && S.session.keys) S.session.keys(e);
  });
  window.addEventListener('resize', () => {
    paintWallpaper();                               // сетка узора считается от размера экрана
    if (S.route === 'stats' || S.route === 'home') render();
  });
  go(S.prog.onboarded ? 'home' : 'welcome');
  hideSplash();
}
boot();
