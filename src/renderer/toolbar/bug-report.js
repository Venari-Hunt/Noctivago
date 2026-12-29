// The one bug report form every app uses (owner, 2026-12-28; look: dist/tool/mock-bug-report.html). Styles: bug-report.css, put in here by build.mjs.
// Reports go to the bug mailbox (../tools/bug-mailbox/README.md) and Claude reads them with ../tools/bug-reports.mjs.
// const bug = BugReport.attach({ button, app: 'snappy', ... }) -> { open(words?), close(), destroy() }
//   button:   the bug button (.bug-btn); the form opens under it and the focus goes back to it
//   app:      the app's name in the mailbox (APPS in tools/bug-mailbox/clean.mjs)
//   version, os: text, or a function giving text (may be async); os left out: the browser is asked
//   place:    () => the screen the user is on, in the user's words ("Champ select · Suggestions")
//   log:      async () => the last lines of the app's log ('' when there is none); names and folders are hidden here
//   capture:  async () => a picture of the app's own window, or of our part of it (Blob or data URL). Left out: no picture is offered.
//   clicks:   (names) => the clicked names that may go along. A plugin inside someone else's app returns only its own: a link's name there is the user's text
//   sheet:    true = the phone version, from the bottom edge
//   text:     replaces any string in TEXT (translations)
//   icon:     (name) => SVG markup, for apps with their own icon set
// Nothing leaves the PC before Send, and the form lists everything that goes with it. Offline, a report waits here and is sent later.
(() => {
  if (window.BugReport) return;
  const CSS_ = ".bug-report { --r: var(--color-raised, #1e1e23); --t: var(--color-text, #f2f1ee); font: 400 14px/20px var(--font-family, system-ui, sans-serif); color: var(--color-text, #f2f1ee); -webkit-font-smoothing: antialiased; text-align: left; }\n.bug-report *, .bug-report *::before { box-sizing: border-box; }\n.bug-report :focus-visible { outline: 2px solid var(--color-focus, #8ab4f8); outline-offset: 2px; }\n.bug-report .icon { width: 16px; height: 16px; flex: none; }\n.bug-report .btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; border: 1px solid transparent; border-radius: 8px; background: var(--btn-fill, #35353a); color: inherit; font: 500 14px/20px var(--font-family, system-ui, sans-serif); cursor: pointer; transition: background 120ms, transform 120ms; }\n.bug-report .btn:hover { background: color-mix(in srgb, var(--t) 8%, var(--btn-fill, #35353a)); } .bug-report .btn:active { transform: scale(.97); } .bug-report .btn:disabled { opacity: .5; cursor: default; }\n.bug-report .btn-icon { padding: 0; background: transparent; }\n.bug-report .btn-primary, .bug-report .btn-primary:hover { padding: 0 12px; border-color: var(--color-selected-edge, #a5842a); background: var(--color-accent-soft, #2c2410); color: var(--color-accent-ink, #ffc83d); font-weight: 600; }\n.bug-report .btn-primary:hover { background: color-mix(in srgb, var(--color-accent, #ffc83d) 22%, var(--color-accent-soft, #2c2410)); }\n.bug-report .input { border: 1px solid var(--color-control-border, #77767a); background: var(--color-sunken, #0a0a0c); color: inherit; font-family: inherit; } .bug-report .input::placeholder { color: var(--color-text-muted, #a5a39d); opacity: 1; }\n.bug-report { box-sizing: border-box; width: 376px; border: 1px solid var(--color-border, #2e2e34); border-radius: var(--radius-card, 16px); background: var(--color-raised, #1e1e23); box-shadow: var(--color-shadow-pop, 0 12px 32px #000a); }\n.bug-report-in { display: flex; flex-direction: column; gap: 12px; padding: 16px; }\n.bug-report h2 { flex: 1; margin: 0; font-size: 16px; line-height: 24px; font-weight: 600; }\n.bug-report header { display: flex; align-items: center; gap: 8px; min-height: 32px; }\n.bug-report .btn-icon { width: 32px; min-height: 32px; } .bug-report .close { margin-right: -8px; }\n.bug-report .words { box-sizing: border-box; width: 100%; min-height: 64px; padding: 8px 12px; border-radius: 8px; font-size: 14px; line-height: 20px; resize: vertical; field-sizing: content; }\n.bug-report .shot { --ratio: 1.6; position: relative; }\n.bug-report .pic { position: relative; display: block; box-sizing: border-box; width: min(100%, 240px * var(--ratio)); padding: 0; border: 1px solid var(--color-border, #2e2e34); border-radius: 8px; overflow: hidden; background: var(--color-sunken, #0a0a0c); cursor: crosshair; }\n.bug-report .pic img { display: block; width: 100%; aspect-ratio: var(--ratio); }\n.bug-report .pic:hover { border-color: var(--color-control-border, #77767a); }\n.bug-report .pin { position: absolute; width: 32px; height: 32px; margin: -16px 0 0 -16px; box-sizing: border-box; border: 3px solid var(--color-negative, #ff8a80); border-radius: 50%; background: color-mix(in srgb, var(--color-negative, #ff8a80) 20%, transparent); pointer-events: none; animation: bug-pin 180ms var(--motion-ease-out, cubic-bezier(.2,.8,.2,1)); }\n@keyframes bug-pin { from { transform: scale(1.8); opacity: 0; } }\n.bug-report .drop { position: absolute; right: calc(100% - min(100%, 240px * var(--ratio)) + 8px); bottom: 8px; min-height: 32px; padding: 0 12px; border-radius: 8px; border-color: transparent; background: color-mix(in srgb, var(--color-raised, #1e1e23) 92%, transparent); font-size: 12px; line-height: 16px; }\n.bug-report.no-pic .pic { display: none; } .bug-report.no-pic .shot { display: flex; } .bug-report.no-pic .drop { position: static; flex: 1; background: var(--btn-fill, #35353a); } .bug-report.no-pic .tip { display: none; }\n.bug-report .hint { margin: 0; color: var(--color-text-muted, #a5a39d); font-size: 12px; line-height: 16px; }\n.bug-report .sent summary { display: flex; align-items: center; gap: 8px; min-height: 32px; color: var(--color-text-muted, #a5a39d); font-size: 14px; line-height: 20px; cursor: pointer; list-style: none; }\n.bug-report .sent summary:hover { color: var(--color-text, #f2f1ee); } .bug-report .sent summary .icon { transition: transform 120ms; } .bug-report .sent[open] summary .icon { transform: rotate(90deg); }\n.bug-report dl { display: grid; grid-template-columns: 80px 1fr; gap: 4px 12px; margin: 4px 0 0; padding: 12px; border-radius: 8px; background: var(--color-surface, #151518); font-size: 12px; line-height: 16px; } .bug-report dt { color: var(--color-text-muted, #a5a39d); } .bug-report dd { margin: 0; }\n.bug-report footer { display: flex; align-items: center; justify-content: flex-end; gap: 12px; } .bug-report .send { min-height: 32px; min-width: 88px; border-radius: 8px; }\n.bug-report-done { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 32px 24px; text-align: center; } .bug-report-done[hidden] { display: none; }\n.bug-report-done .icon { width: 32px; height: 32px; color: var(--color-positive, #6bd68f); } .bug-report-done h2 { flex: none; }\n.bug-report-done.later .icon { color: var(--color-info, #8ab4f8); }\n.bug-report.sheet { position: absolute; inset: auto 0 0; width: auto; border-width: 1px 0 0; border-radius: 24px 24px 0 0; }\n:host .bug-report.sheet { position: fixed; }\n.bug-report.sheet .btn, .bug-report.sheet summary { min-height: 48px; } .bug-report.sheet .btn-icon { width: 48px; } .bug-report.sheet .send { flex: 1; } .bug-report.sheet footer .hint { display: none; }\n.bug-report.sheet .words { font-size: 16px; line-height: 24px; } .bug-report.sheet .pic { flex: none; width: min(104px, 184px * var(--ratio)); }\n.bug-report.sheet .shot { display: flex; align-items: center; gap: 12px; } .bug-report.sheet .drop { position: static; flex: 1; background: var(--btn-fill, #35353a); font-size: 14px; line-height: 20px; }\n.bug-report.tall .shot { display: flex; align-items: center; gap: 12px; } .bug-report.tall .pic { flex: none; } .bug-report.tall .drop { position: static; flex: 1; background: var(--btn-fill, #35353a); }\n@media (prefers-reduced-motion: reduce) { .bug-report .pin { animation: none; } .bug-report .sent summary .icon { transition: none; } }\n.bug-report { position: fixed; z-index: 90; animation: bug-pop 160ms var(--motion-ease-out, cubic-bezier(.2,.8,.2,1)); transform-origin: calc(100% - 156px) 0; }\n.bug-report[hidden], .bug-report [hidden], .bug-report-in[hidden] { display: none !important; }\n.bug-report { max-height: calc(100vh - 16px); overflow-y: auto; overscroll-behavior: contain; -webkit-app-region: no-drag; }\n.bug-report::-webkit-scrollbar { width: 6px; } .bug-report::-webkit-scrollbar-thumb { border-radius: 6px; background: var(--color-control-border, #77767a); }\n@keyframes bug-pop { from { opacity: 0; transform: scale(.96); } }\n.bug-report .keys.bad { color: var(--color-negative, #ff8a80); } .bug-report .drop i { display: contents; } .bug-report-done:focus { outline: none; }\n.bug-report-done i { display: contents; } .bug-report.no-pic .drop .icon { flex: none; }\n@media (prefers-reduced-motion: reduce) { .bug-report { animation: none; } }\n@media (prefers-reduced-motion: reduce) { .bug-report .btn { transition: none; } .bug-report .btn:active { transform: none; } }";
  const URL_ = 'https://bug-mailbox.noctivago-community.workers.dev/report';
  const QUEUE = 'bug-report-queue', MAX_QUEUE = 5, LOG_LINES = 50, SHOT_BYTES = 550_000;
  const TEXT = {
    title: 'What went wrong?', hint: 'One line is enough. Ideas are welcome too.', close: 'Close', send: 'Send', sending: 'Sending…', keys: 'Ctrl + Enter',
    pic: 'Point at the problem on the picture', point: 'Click the picture to point at the problem.', pointTouch: 'Tap the picture to point at the problem.',
    marked: 'Marked. Click somewhere else to move it.', markedTouch: 'Marked. Tap somewhere else to move it.', leave: 'Leave out the picture', back: 'Add the picture back',
    what: 'What gets sent with it', app: 'App', where: 'Where', clicks: 'Last clicks', log: 'Error log', lines: (n) => (n === 1 ? 'The last line' : `The last ${n} lines`) + ', without names or folders', on: ' on ',
    write: 'Write a few words first.', done: 'Sent, thank you', doneText: "We read every one. You'll see it in What's new when it's fixed.",
    later: 'Saved', laterText: "It couldn't be sent right now. It goes out by itself later.", refused: "This one couldn't be sent. Try fewer words.",
  };
  const PATHS = {
    x: '<path d="M18 6 6 18M6 6l12 12"/>', 'chevron-right': '<path d="m9 18 6-6-6-6"/>', clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>', 'circle-check': '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
    eye: '<path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0"/><circle cx="12" cy="12" r="3"/>',
    'eye-off': '<path d="M10.73 5.08a10.74 10.74 0 0 1 11.21 6.57 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-1.45 2.49"/><path d="M14.08 14.16a3 3 0 0 1-4.24-4.24"/><path d="M17.48 17.5a10.75 10.75 0 0 1-15.42-5.15 1 1 0 0 1 0-.7 10.75 10.75 0 0 1 4.45-5.14"/><path d="m2 2 20 20"/>',
  };
  const lucide = (n) => `<svg class="icon icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[n]}</svg>`;

  /** Hides the parts of a log that say who the user is. The mailbox does the same again. */
  const scrub = (s) => String(s ?? '')
    .replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\r\n"'<>|]+/g, '$1<name>').replace(/(\/(?:home|Users)\/)[^/\s"']+/g, '$1<name>')
    .replace(/(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}\.[\w.-]+/g, '<email>');

  // Listening from the moment the file loads puts the open form before any key listener the app adds later.
  let onKey = null;
  for (const k of ['keydown', 'keypress', 'keyup']) addEventListener(k, (e) => onKey?.(e), true);

  // What was clicked, by the button's own name. Never what was typed.
  const clicks = [];
  const nameOf = (el) => { const b = el?.closest?.('button, a, summary, [role="button"], [role="tab"], [role="option"], [role="menuitem"], label'); return b && !b.closest('.bug-btn') ? (b.getAttribute('aria-label') || b.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40) : ''; };
  addEventListener('click', (e) => { const n = nameOf(e.target); if (n) { clicks.push(n); if (clicks.length > 12) clicks.shift(); } }, true);

  const read = () => { try { return JSON.parse(localStorage.getItem(QUEUE)) || []; } catch { return []; } };
  const write = (q) => {
    // a picture can be too much for the storage: then the words alone are kept
    for (const list of [q, q.map(({ shot, ...r }) => r)]) try { list.length ? localStorage.setItem(QUEUE, JSON.stringify(list)) : localStorage.removeItem(QUEUE); return true; } catch { /* try smaller */ }
    return false;
  };
  /** 'sent', 'later' (offline, busy) or 'no' (it will never be taken). */
  async function post(report) {
    try {
      const res = await fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report), signal: AbortSignal.timeout(20000) });
      if (res.ok) return 'sent';
      if (res.status === 413 && report.shot) return post({ ...report, shot: '' });
      return res.status === 429 || res.status >= 500 ? 'later' : 'no';
    } catch { return 'later'; }
  }
  let flushing = false;
  async function flush() {
    if (flushing || !read().length) return;
    flushing = true;
    try { for (const r of read()) { if (await post(r) === 'later') break; write(read().filter((x) => x.id !== r.id)); } } finally { flushing = false; }
  }
  addEventListener('online', flush);
  setInterval(flush, 10 * 60_000);
  setTimeout(flush, 15_000); // after the app has started

  /** Any picture as a JPEG data URL small enough for the mailbox, or null when it can't be read. */
  async function shrink(pic) {
    try {
      // not fetch(): an app's security settings may refuse data: addresses
      const blob = typeof pic === 'string' ? new Blob([Uint8Array.from(atob(pic.slice(pic.indexOf(',') + 1)), (c) => c.charCodeAt(0))]) : pic;
      const img = await createImageBitmap(blob);
      const c = document.createElement('canvas'), k = Math.min(1, 1600 / Math.max(img.width, img.height));
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      for (const q of [0.85, 0.7, 0.5, 0.3]) { const url = c.toDataURL('image/jpeg', q); if (url.length * 0.75 < SHOT_BYTES) return { url, ratio: c.width / c.height }; }
    } catch { /* no picture, then */ }
    return null;
  }
  const timed = (p, ms) => Promise.race([Promise.resolve().then(p).catch(() => null), new Promise((r) => setTimeout(r, ms, null))]);
  const value = (v) => Promise.resolve(typeof v === 'function' ? timed(v, 2000) : v).then((x) => x ?? '');

  /** "Windows 11", from the browser itself: it is the only one that tells 10 and 11 apart without asking the app. */
  async function osName() {
    const d = navigator.userAgentData;
    if (!d) return /Android [\d.]+|iPhone|Mac OS X|Linux|Windows/.exec(navigator.userAgent)?.[0] ?? '';
    const { platformVersion: v } = await d.getHighEntropyValues(['platformVersion']);
    return d.platform === 'Windows' ? `Windows ${parseInt(v) >= 13 ? 11 : 10}` : `${d.platform} ${v}`.trim();
  }

  function attach({ button, app, version = '', os = osName, place = () => document.title, log = null, capture = null, clicks: pickClicks = (names) => names, sheet = false, text = {}, icon = lucide }) {
    const t = { ...TEXT, ...text };
    const el = document.createElement('section');
    el.className = 'bug-report' + (sheet ? ' sheet' : '');
    el.hidden = true;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', button.getAttribute('aria-label') || t.title);
    el.innerHTML = `<div class="bug-report-in"><header><h2></h2><button type="button" class="btn btn-ghost btn-icon close">${icon('x')}</button></header>
      <textarea class="input words" rows="2" maxlength="4000"></textarea>
      <div class="shot"><button type="button" class="pic"><img alt=""><span class="pin" hidden></span></button><button type="button" class="btn drop" aria-pressed="false"><i></i><span></span></button></div>
      <p class="hint tip"></p><details class="sent"><summary>${icon('chevron-right')}<span></span></summary><dl></dl></details>
      <footer><span class="hint keys" role="status"></span><button type="button" class="btn btn-primary send"></button></footer></div>
      <div class="bug-report-done" role="status" hidden><i></i><h2></h2><p class="hint"></p></div>`;
    const $ = (s) => el.querySelector(s);
    const inside = $('.bug-report-in'), words = $('.words'), pic = $('.pic'), pin = $('.pin'), drop = $('.drop'), tip = $('.tip'), keys = $('.keys'), send = $('.send'), done = $('.bug-report-done');
    $('h2').textContent = t.title; $('.close').setAttribute('aria-label', t.close); words.setAttribute('aria-label', t.title); words.placeholder = t.hint; pic.setAttribute('aria-label', t.pic); $('summary span').textContent = t.what;
    // sealed off: no app style reaches the form, and none of its styles reach the app
    const host = document.createElement('div'), root = host.attachShadow({ mode: 'open' }), sheet_ = new CSSStyleSheet();
    sheet_.replaceSync(CSS_); root.adoptedStyleSheets = [sheet_]; root.append(el); document.body.append(host);

    let shot = '', mark = null, facts = {}, busy = false, opening = 0, from = null;
    const setPic = (on) => { el.classList.toggle('no-pic', !on); drop.setAttribute('aria-pressed', !on); drop.querySelector('span').textContent = on ? t.leave : t.back; drop.querySelector('i').innerHTML = icon(on ? 'eye-off' : 'eye'); };
    const place_ = () => { // under the button, inside the window
      if (sheet) { // above the on-screen keyboard: a browser draws it over the page without telling the layout
        const v = window.visualViewport?.scale === 1 ? window.visualViewport : null, under = v ? Math.max(0, innerHeight - v.height - v.offsetTop) : 0;
        el.style.bottom = under + 'px'; el.style.maxHeight = (v?.height ?? innerHeight) - 16 + 'px';
        return;
      }
      const b = button.getBoundingClientRect(), w = el.offsetWidth;
      el.style.top = Math.max(8, Math.min(b.bottom + 6, innerHeight - el.offsetHeight - 8)) + 'px';
      el.style.left = Math.max(8, Math.min(b.right - w + 156, innerWidth - w - 12)) + 'px';
    };
    const show = (kind) => { inside.hidden = !!kind; done.hidden = !kind; if (!kind) return; done.classList.toggle('later', kind === 'later'); done.querySelector('i').innerHTML = icon(kind === 'later' ? 'clock' : 'circle-check'); done.querySelector('h2').textContent = kind === 'later' ? t.later : t.done; done.querySelector('p').textContent = kind === 'later' ? t.laterText : t.doneText; };

    async function open(start = '') {
      const turn = ++opening;
      if (!el.hidden) { if (start) words.value = start; return words.focus(); }
      from = document.activeElement; // an error's own Report button, maybe inside a dialog
      // before the form covers the thing being reported
      const raw = capture ? await timed(capture, 1500) : null;
      const picture = raw ? await shrink(raw) : null;
      if (turn !== opening) return;
      shot = picture?.url ?? ''; mark = null; pin.hidden = true; tip.textContent = sheet ? t.pointTouch : t.point; tip.hidden = !shot; keys.textContent = t.keys; keys.classList.remove('bad'); send.textContent = t.send;
      $('.shot').hidden = !shot; if (shot) { $('.pic img').src = shot; $('.shot').style.setProperty('--ratio', picture.ratio); el.classList.toggle('tall', picture.ratio < 0.9); } setPic(!!shot);
      if (start) words.value = start;
      show(''); el.hidden = false; onKey = key; button.setAttribute('aria-expanded', 'true'); place_(); words.focus({ preventScroll: true });
      const [v, o, p, l] = await Promise.all([value(version), value(os), value(place), value(log)]);
      const lines = scrub(l).trimEnd().split('\n').slice(-LOG_LINES).filter(Boolean);
      facts = { version: v, os: o, place: p, log: lines.join('\n'), clicks: pickClicks([...clicks]) };
      const name = app.replace(/(^|-)(\w)/g, (_, d, c) => (d ? ' ' : '') + c.toUpperCase());
      const rows = [[t.app, `${text.name || name} ${v}`.trim() + (o ? t.on + o : '')], [t.where, p], [t.clicks, facts.clicks.slice(-6).join(', ')], [t.log, lines.length ? t.lines(lines.length) : '']].filter(([, x]) => x);
      $('dl').replaceChildren(...rows.flatMap(([a, b]) => { const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = a; dd.textContent = b; return [dt, dd]; }));
      place_();
    }
    function close() {
      opening++;
      if (el.hidden) return;
      if (!done.hidden) words.value = ''; // words not sent yet stay for the next time
      const had = document.activeElement === host;
      el.hidden = true; if (onKey === key) onKey = null; button.setAttribute('aria-expanded', 'false'); if (had) (from?.isConnected && from !== document.body ? from : button).focus({ preventScroll: true });
    }
    async function submit() {
      if (busy) return;
      if (!words.value.trim()) { keys.textContent = t.write; keys.classList.add('bad'); return words.focus(); }
      busy = true; send.disabled = true; send.textContent = t.sending;
      const withPic = shot && !el.classList.contains('no-pic');
      const report = { id: crypto.randomUUID(), app, words: words.value.trim(), ...facts, view: `${innerWidth} x ${innerHeight}`, pin: withPic ? mark : null, shot: withPic ? shot.slice(shot.indexOf(',') + 1) : '' };
      const kind = await post(report);
      busy = false; send.disabled = false; send.textContent = t.send;
      if (kind === 'no' || (kind === 'later' && !write([...read(), report].slice(-MAX_QUEUE)))) { keys.textContent = t.refused; keys.classList.add('bad'); return; }
      show(kind); done.tabIndex = -1; if (!el.hidden) done.focus({ preventScroll: true }); else words.value = '';
    }

    const toggle = () => (el.hidden ? open() : close());
    const key = (e) => {
      const here = e.composedPath().includes(host);
      if (e.type === 'keydown' && e.key === 'Escape') close();
      else if (!here) return;
      else if (e.type === 'keydown' && e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !inside.hidden) { e.preventDefault(); submit(); }
      // the app sees a plain element, not a text box: typing "n" must not press its shortcut for N
      e.stopImmediatePropagation();
    };
    button.addEventListener('click', toggle);
    addEventListener('resize', place_); window.visualViewport?.addEventListener('resize', place_);
    $('.sent').addEventListener('toggle', place_); // it grew: it may have to move up
    $('.close').addEventListener('click', close);
    send.addEventListener('click', submit);
    drop.addEventListener('click', () => { setPic(el.classList.contains('no-pic')); place_(); });
    pic.addEventListener('click', (e) => {
      const r = pic.getBoundingClientRect(), fromKeys = !e.detail; // Enter on the picture marks its middle
      const x = fromKeys ? 50 : ((e.clientX - r.left) / r.width) * 100, y = fromKeys ? 50 : ((e.clientY - r.top) / r.height) * 100;
      // only a picture of the whole window has the same places as the window
      const whole = Math.abs(r.width / r.height - innerWidth / innerHeight) < 0.03;
      const under = whole ? document.elementsFromPoint((x / 100) * innerWidth, (y / 100) * innerHeight).find((n) => n !== host) : null;
      // a big area's text would be half the page, names included: only a small thing is named
      mark = { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, on: under ? `${under.tagName.toLowerCase()}${under.classList[0] ? '.' + under.classList[0] : ''}: ${(nameOf(under) || (under.children.length ? '' : under.textContent) || '').replace(/\s+/g, ' ').trim().slice(0, 60)}` : '' };
      pin.hidden = true; void pin.offsetWidth; pin.hidden = false; pin.style.left = x + '%'; pin.style.top = y + '%'; tip.textContent = sheet ? t.markedTouch : t.marked;
    });
    return { open, close, el: host, destroy() { close(); button.removeEventListener('click', toggle); removeEventListener('resize', place_); window.visualViewport?.removeEventListener('resize', place_); host.remove(); } };
  }
  window.BugReport = { attach, flush, scrub };
})();
