/* ==========================================================
   Marginalia — 自分専用の英単語帳
   データはブラウザの localStorage に保存されます（サーバー不要・無料）
   使っている無料API:
     - Free Dictionary API  https://dictionaryapi.dev/   （品詞・発音・英英定義・例文）
     - MyMemory Translation https://mymemory.translated.net/ （日本語訳）
   ========================================================== */
(() => {
  'use strict';

  const STORE_KEY = 'marginalia.words.v1';
  const LAST_BOOK_KEY = 'marginalia.lastBook';

  // ---------- 小さなヘルパー ----------
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const norm = (w) => w.trim().toLowerCase();

  function highlight(sentence, word) {
    const safe = esc(sentence);
    if (!word) return safe;
    // 活用形（-s, -ed, -ing など）もざっくりハイライト
    const stem = word.length > 4 ? word.replace(/(e|y)$/i, '') : word;
    const re = new RegExp(`\\b(${escRe(esc(stem))}[a-z]*)`, 'gi');
    return safe.replace(re, '<mark>$1</mark>');
  }

  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
  }

  // ---------- データ保存 ----------
  let words = load();

  function load() {
    try { return JSON.parse(localStorage.getItem(STORE_KEY)) || []; }
    catch { return []; }
  }
  function persist() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(words));
    } catch (e) {
      alert('保存に失敗しました。端末の空き容量を確認してください。');
    }
    refreshBooks();
  }
  const findByWord = (w) => words.find((x) => norm(x.word) === norm(w));

  // ストレージを「消されにくく」する（対応ブラウザのみ）
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  // ---------- タブ切り替え ----------
  function showView(name) {
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
    if (name === 'list') renderList();
    if (name === 'archive') renderStats();
    window.scrollTo({ top: 0 });
  }
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showView(t.dataset.view)));

  // ---------- 本のタイトル一覧 ----------
  function refreshBooks() {
    const books = [...new Set(words.map((w) => w.book).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    $('book-list').innerHTML = books.map((b) => `<option value="${esc(b)}">`).join('');
    for (const id of ['filter-book', 'review-book']) {
      const sel = $(id);
      const cur = sel.value;
      sel.innerHTML = '<option value="">すべての本</option>' + books.map((b) => `<option value="${esc(b)}">${esc(b)}</option>`).join('');
      if (books.includes(cur)) sel.value = cur;
    }
  }

  // ---------- 発音 ----------
  let currentAudio = null;
  function speak(word, audioUrl) {
    if (currentAudio) { currentAudio.pause(); currentAudio = null; }
    if (audioUrl) {
      currentAudio = new Audio(audioUrl);
      currentAudio.play().catch(() => ttsSpeak(word));
    } else {
      ttsSpeak(word);
    }
  }
  function ttsSpeak(word) {
    if (!('speechSynthesis' in window)) return toast('この端末では音声が使えません');
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(word);
    u.lang = 'en-US';
    u.rate = 0.9;
    speechSynthesis.speak(u);
  }

  // ---------- API ----------
  async function fetchDictionary(word) {
    const res = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('dictionary');
    const data = await res.json();
    if (!Array.isArray(data) || !data.length) return null;

    let phonetic = '';
    let audio = '';
    const groups = new Map(); // pos -> [{def, example}]
    for (const entry of data) {
      if (!phonetic && entry.phonetic) phonetic = entry.phonetic;
      for (const p of entry.phonetics || []) {
        if (!phonetic && p.text) phonetic = p.text;
        if (p.audio) {
          // アメリカ英語の音声を優先
          if (!audio || /-us\.mp3$/.test(p.audio)) audio = p.audio;
        }
      }
      for (const m of entry.meanings || []) {
        const list = groups.get(m.partOfSpeech) || [];
        for (const d of m.definitions || []) list.push({ def: d.definition, example: d.example || '' });
        groups.set(m.partOfSpeech, list);
      }
    }
    return { phonetic, audio, groups };
  }

  async function translate(text) {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=en|ja`;
    const res = await fetch(url);
    if (!res.ok) throw new Error('translate');
    const data = await res.json();
    if (data.quotaFinished) throw new Error('quota');
    const main = (data.responseData && data.responseData.translatedText) || '';
    const alts = [];
    for (const m of data.matches || []) {
      const t = (m.translation || '').trim();
      if (t && t !== main && !alts.includes(t) && !/[a-zA-Z]{4,}/.test(t) && t.length < 30) alts.push(t);
      if (alts.length >= 4) break;
    }
    return { main: /^[\x00-\x7F]*$/.test(main) ? '' : main, alts };
  }

  // ---------- I. Look Up ----------
  let current = null; // 検索結果（保存前）

  $('lookup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const word = $('lookup-input').value.trim();
    if (!word) return;
    $('lookup-input').blur();
    await lookup(word);
  });

  async function lookup(word) {
    const status = $('lookup-status');
    status.className = 'status';
    status.textContent = 'Looking it up…';
    $('lookup-result').classList.add('hidden');

    if (!navigator.onLine) {
      status.className = 'status error';
      status.textContent = 'オフラインです。ネットにつながっているときに調べてください。';
      return;
    }

    const [dictR, transR] = await Promise.allSettled([fetchDictionary(word), translate(word)]);
    const dict = dictR.status === 'fulfilled' ? dictR.value : null;
    const trans = transR.status === 'fulfilled' ? transR.value : { main: '', alts: [] };

    const msgs = [];
    if (dictR.status === 'rejected') msgs.push('辞書サーバーに接続できませんでした');
    else if (!dict) msgs.push('辞書に見つかりませんでした（スペルを確認するか、手入力で保存できます）');
    if (transR.status === 'rejected') {
      msgs.push(transR.reason && transR.reason.message === 'quota'
        ? '本日の翻訳の無料枠を使い切りました（明日回復します）'
        : '翻訳サーバーに接続できませんでした');
    }
    status.className = msgs.length ? 'status error' : 'status';
    status.textContent = msgs.join(' / ');

    const existing = findByWord(word);
    const firstExample = dict ? [...dict.groups.values()].flat().find((d) => d.example) : null;

    current = {
      word,
      phonetic: dict?.phonetic || existing?.phonetic || '',
      audio: dict?.audio || existing?.audio || '',
    };

    $('r-word').textContent = word;
    $('r-phonetic').textContent = current.phonetic;
    $('r-already').classList.toggle('hidden', !existing);

    // 英英定義
    const defs = $('r-defs');
    defs.innerHTML = '';
    if (dict) {
      for (const [pos, list] of dict.groups) {
        const items = list.slice(0, 3).map((d) => `
          <li>${esc(d.def)}
            ${d.example ? `<span class="def-example">“${esc(d.example)}” <button type="button" class="use-example" data-ex="${esc(d.example)}">この例文を使う</button></span>` : ''}
          </li>`).join('');
        defs.insertAdjacentHTML('beforeend', `<div class="def-group"><span class="def-pos">${esc(pos)}</span><ol class="def-list">${items}</ol></div>`);
      }
    }

    // 入力欄（既存の単語なら保存済みの内容を優先）
    $('r-ja').value = existing?.ja || trans.main || '';
    $('r-ja-alt').innerHTML = trans.alts.length
      ? 'ほかの訳: ' + trans.alts.map((a) => `<button type="button" class="use-example" data-ja="${esc(a)}">${esc(a)}</button>`).join(' ')
      : '';
    $('r-pos').value = existing?.pos || (dict ? [...dict.groups.keys()].join(', ') : '');
    $('r-example').value = existing?.example || firstExample?.example || '';
    $('r-book').value = existing?.book || localStorage.getItem(LAST_BOOK_KEY) || '';
    $('r-sentence').value = existing?.sentence || '';
    $('r-note').value = existing?.note || '';
    $('r-sentence-ja').textContent = '';

    $('lookup-result').classList.remove('hidden');
  }

  // 「この例文を使う」「ほかの訳」ボタン
  $('lookup-result').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.ex) $('r-example').value = b.dataset.ex;
    if (b.dataset.ja) {
      const cur = $('r-ja').value.trim();
      $('r-ja').value = cur ? `${cur}、${b.dataset.ja}` : b.dataset.ja;
    }
  });

  $('r-play').addEventListener('click', () => current && speak(current.word, current.audio));

  $('r-translate-sentence').addEventListener('click', async () => {
    const s = $('r-sentence').value.trim();
    if (!s) return toast('先に英文を入力してください');
    $('r-sentence-ja').textContent = '翻訳中…';
    try {
      const t = await translate(s.slice(0, 480));
      $('r-sentence-ja').textContent = t.main ? `訳: ${t.main}` : '翻訳できませんでした';
    } catch {
      $('r-sentence-ja').textContent = '翻訳できませんでした';
    }
  });

  $('r-save').addEventListener('click', () => {
    if (!current) return;
    const now = new Date().toISOString();
    const book = $('r-book').value.trim();
    const data = {
      word: current.word,
      ja: $('r-ja').value.trim(),
      pos: $('r-pos').value.trim(),
      phonetic: current.phonetic,
      audio: current.audio,
      example: $('r-example').value.trim(),
      book,
      sentence: $('r-sentence').value.trim(),
      note: $('r-note').value.trim(),
    };
    const existing = findByWord(current.word);
    if (existing) {
      Object.assign(existing, data, { updatedAt: now });
    } else {
      words.push({ id: uid(), ...data, status: 'learning', reviewCount: 0, createdAt: now, updatedAt: now });
    }
    if (book) localStorage.setItem(LAST_BOOK_KEY, book);
    persist();
    toast(`“${current.word}” を保存しました`);
    clearLookup();
    $('lookup-input').focus();
  });

  function clearLookup() {
    current = null;
    $('lookup-input').value = '';
    $('lookup-result').classList.add('hidden');
    $('lookup-status').textContent = '';
  }
  $('r-clear').addEventListener('click', clearLookup);

  // ---------- II. Wordbook ----------
  function filteredList() {
    const q = norm($('search-input').value);
    const st = $('filter-status').value;
    const bk = $('filter-book').value;
    let list = words.filter((w) =>
      (st === 'all' || w.status === st) &&
      (!bk || w.book === bk) &&
      (!q || [w.word, w.ja, w.book, w.sentence, w.note, w.example].some((f) => (f || '').toLowerCase().includes(q)))
    );
    const order = $('sort-order').value;
    list.sort((a, b) =>
      order === 'az' ? a.word.localeCompare(b.word)
      : order === 'old' ? a.createdAt.localeCompare(b.createdAt)
      : b.createdAt.localeCompare(a.createdAt));
    return list;
  }

  function renderList() {
    const list = filteredList();
    const mastered = words.filter((w) => w.status === 'mastered').length;
    $('list-count').textContent = `全 ${words.length} 語 ・ 覚えた ${mastered} ・ 覚えていない ${words.length - mastered}`;
    $('list-empty').classList.toggle('hidden', words.length > 0);
    $('word-list').innerHTML = list.map((w) => `
      <li class="word-item" data-id="${w.id}">
        <div class="wi-word">${esc(w.word)}${w.pos ? `<span class="wi-pos">${esc(w.pos)}</span>` : ''}</div>
        <div class="wi-side">
          <button type="button" class="badge ${w.status}" data-toggle="${w.id}" title="タップで切り替え">${w.status === 'mastered' ? '覚えた' : '覚えていない'}</button>
        </div>
        <div class="wi-ja">${esc(w.ja)}</div>
        ${w.sentence ? `<div class="wi-sentence">${highlight(w.sentence, w.word)}</div>` : ''}
        ${w.book ? `<div class="wi-book">${esc(w.book)}</div>` : ''}
      </li>`).join('');
    if (words.length && !list.length) $('word-list').innerHTML = '<p class="empty">該当する単語がありません</p>';
  }

  ['search-input', 'filter-status', 'filter-book', 'sort-order'].forEach((id) =>
    $(id).addEventListener('input', renderList));

  $('word-list').addEventListener('click', (e) => {
    const toggle = e.target.closest('[data-toggle]');
    if (toggle) {
      const w = words.find((x) => x.id === toggle.dataset.toggle);
      w.status = w.status === 'mastered' ? 'learning' : 'mastered';
      w.updatedAt = new Date().toISOString();
      persist();
      renderList();
      return;
    }
    const item = e.target.closest('.word-item');
    if (item) openEdit(item.dataset.id);
  });

  // ---------- 編集ダイアログ ----------
  let editingId = null;
  const F = ['word', 'ja', 'pos', 'phonetic', 'example', 'book', 'sentence', 'note', 'status'];

  function openEdit(id) {
    const w = words.find((x) => x.id === id);
    if (!w) return;
    editingId = id;
    F.forEach((f) => { $(`e-${f}`).value = w[f] || ''; });
    $('e-status').value = w.status || 'learning';
    $('edit-dialog').showModal();
  }

  $('edit-dialog').addEventListener('close', () => {
    if ($('edit-dialog').returnValue !== 'save' || !editingId) return;
    const w = words.find((x) => x.id === editingId);
    const newWord = $('e-word').value.trim();
    const dup = words.find((x) => x.id !== editingId && norm(x.word) === norm(newWord));
    if (dup) { toast('同じ英単語がすでにあります'); return; }
    F.forEach((f) => { w[f] = $(`e-${f}`).value.trim(); });
    w.updatedAt = new Date().toISOString();
    persist();
    renderList();
    toast('更新しました');
  });

  $('e-delete').addEventListener('click', () => {
    const w = words.find((x) => x.id === editingId);
    if (!w || !confirm(`“${w.word}” を削除しますか？`)) return;
    words = words.filter((x) => x.id !== editingId);
    editingId = null;
    $('edit-dialog').close('deleted');
    persist();
    renderList();
    toast('削除しました');
  });

  // ---------- III. Review (フラッシュカード) ----------
  let deck = [];
  let pos = 0;
  let tally = { got: 0, again: 0 };

  function startReview() {
    const scope = $('review-scope').value;
    const bk = $('review-book').value;
    deck = words.filter((w) => (scope === 'all' || w.status === scope) && (!bk || w.book === bk));
    if (!deck.length) return toast('対象の単語がありません');
    for (let i = deck.length - 1; i > 0; i--) { // シャッフル
      const j = Math.floor(Math.random() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    pos = 0;
    tally = { got: 0, again: 0 };
    $('review-setup').classList.add('hidden');
    $('review-done').classList.add('hidden');
    $('review-area').classList.remove('hidden');
    showCard();
  }

  function showCard() {
    const w = deck[pos];
    const card = $('flashcard');
    card.classList.remove('flipped');
    const enFirst = $('review-dir').value === 'en';
    $('review-progress').textContent = `${pos + 1} / ${deck.length}`;

    const wordSide = `
      <p class="fc-word">${esc(w.word)}</p>
      ${w.phonetic ? `<p class="fc-phonetic">${esc(w.phonetic)}</p>` : ''}
      ${w.sentence ? `<p class="fc-sentence">${highlight(w.sentence, w.word)}</p>` : ''}
      ${w.book ? `<p class="fc-book">— ${esc(w.book)}</p>` : ''}`;
    const meaningSide = `
      ${w.pos ? `<p class="fc-pos">${esc(w.pos)}</p>` : ''}
      <p class="${enFirst ? 'fc-ja' : 'fc-ja-big'}">${esc(w.ja || '（訳なし）')}</p>
      ${w.example ? `<p class="fc-example">“${esc(w.example)}”</p>` : ''}
      ${w.note ? `<p class="fc-book">${esc(w.note)}</p>` : ''}`;

    // 裏返す途中で答えが見えないよう少し待ってから差し替え
    setTimeout(() => {
      $('card-front').innerHTML = (enFirst ? wordSide : meaningSide) + '<p class="fc-hint">TAP TO TURN</p>';
      $('card-back').innerHTML = enFirst ? meaningSide : wordSide;
    }, card.classList.contains('was-flipped') ? 250 : 0);
    card.classList.remove('was-flipped');
  }

  function flip() {
    const card = $('flashcard');
    card.classList.toggle('flipped');
    if (card.classList.contains('flipped')) {
      card.classList.add('was-flipped');
      speak(deck[pos].word, deck[pos].audio);
    }
  }
  $('flashcard').addEventListener('click', flip);
  $('flashcard').addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); flip(); }
  });

  function answer(gotIt) {
    const w = deck[pos];
    w.status = gotIt ? 'mastered' : 'learning';
    w.reviewCount = (w.reviewCount || 0) + 1;
    w.lastReviewed = new Date().toISOString();
    persist();
    tally[gotIt ? 'got' : 'again']++;
    pos++;
    if (pos >= deck.length) return finishReview();
    showCard();
  }
  $('review-got').addEventListener('click', () => answer(true));
  $('review-again').addEventListener('click', () => answer(false));

  function finishReview() {
    $('review-area').classList.add('hidden');
    $('review-done').classList.remove('hidden');
    $('review-summary').textContent = `覚えた ${tally.got} 語 ・ まだ ${tally.again} 語`;
  }
  $('review-start').addEventListener('click', startReview);
  $('review-restart').addEventListener('click', () => {
    $('review-done').classList.add('hidden');
    $('review-setup').classList.remove('hidden');
  });
  $('review-quit').addEventListener('click', () => {
    if (pos > 0) finishReview();
    else { $('review-area').classList.add('hidden'); $('review-setup').classList.remove('hidden'); }
  });

  // PCではキーボードでも操作できる（←: まだ / →: 覚えた / スペース: 裏返す）
  document.addEventListener('keydown', (e) => {
    if ($('review-area').classList.contains('hidden') || !$('view-review').classList.contains('active')) return;
    if (e.target.matches('input, textarea, select')) return;
    if (e.key === 'ArrowRight') answer(true);
    if (e.key === 'ArrowLeft') answer(false);
    if (e.key === ' ' && e.target === document.body) { e.preventDefault(); flip(); }
  });

  // ---------- IV. Archive (CSV) ----------
  const CSV_COLS = [
    ['word', 'word'], ['japanese', 'ja'], ['part_of_speech', 'pos'], ['phonetic', 'phonetic'],
    ['example', 'example'], ['book', 'book'], ['sentence_from_book', 'sentence'], ['note', 'note'],
    ['status', 'status'], ['review_count', 'reviewCount'], ['created_at', 'createdAt'], ['audio_url', 'audio'],
  ];

  const csvCell = (v) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  $('export-csv').addEventListener('click', () => {
    if (!words.length) return toast('単語がまだありません');
    const lines = [CSV_COLS.map((c) => c[0]).join(',')];
    for (const w of words) lines.push(CSV_COLS.map((c) => csvCell(w[c[1]])).join(','));
    // 先頭のBOMでExcelでも文字化けしない
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `marginalia-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('CSVを書き出しました');
  });

  function parseCSV(text) {
    const rows = [];
    let row = [], cell = '', q = false;
    text = text.replace(/^﻿/, '');
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (c === '"') q = false;
        else cell += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); rows.push(row); row = []; cell = '';
      } else cell += c;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((c) => c.trim()));
  }

  $('import-csv').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const rows = parseCSV(await file.text());
    const header = (rows.shift() || []).map((h) => h.trim().toLowerCase());
    const idx = Object.fromEntries(CSV_COLS.map(([col, key]) => [key, header.indexOf(col)]));
    if (idx.word < 0) return alert('このCSVには "word" 列がありません。このアプリで書き出したCSVを選んでください。');

    let added = 0, updated = 0;
    const now = new Date().toISOString();
    for (const r of rows) {
      // 空欄のセルは読み込まない（既存のデータを空で上書きしないため）
      const rec = {};
      for (const [, key] of CSV_COLS) {
        const v = idx[key] >= 0 ? (r[idx[key]] || '').trim() : '';
        if (v) rec[key] = v;
      }
      if (!rec.word) continue;
      if (rec.status) rec.status = rec.status === 'mastered' ? 'mastered' : 'learning';
      if (rec.reviewCount) rec.reviewCount = Number(rec.reviewCount) || 0;
      const ex = findByWord(rec.word);
      if (ex) { Object.assign(ex, rec, { updatedAt: now }); updated++; }
      else {
        words.push({
          id: uid(), ja: '', pos: '', phonetic: '', audio: '', example: '', book: '', sentence: '', note: '',
          status: 'learning', reviewCount: 0, createdAt: now, ...rec, updatedAt: now,
        });
        added++;
      }
    }
    persist();
    renderStats();
    toast(`読み込み完了：追加 ${added} 語 ・ 更新 ${updated} 語`);
  });

  $('wipe-all').addEventListener('click', () => {
    if (!words.length) return toast('単語はありません');
    if (!confirm(`${words.length} 語をすべて削除します。元に戻せません。よろしいですか？`)) return;
    if (!confirm('本当に削除しますか？（CSVのバックアップは取りましたか？）')) return;
    words = [];
    persist();
    renderStats();
    toast('すべて削除しました');
  });

  function renderStats() {
    const mastered = words.filter((w) => w.status === 'mastered').length;
    const books = new Set(words.map((w) => w.book).filter(Boolean)).size;
    $('stats').textContent = `登録 ${words.length} 語 ／ 覚えた ${mastered} 語 ／ 本 ${books} 冊`;
  }

  // ---------- 起動 ----------
  refreshBooks();
  renderList();

  // オフライン対応（Service Worker）
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }
})();
