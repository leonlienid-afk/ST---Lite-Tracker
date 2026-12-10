// Lite Tracker: floating story trackers for SillyTavern.
// The AI sees every tracker's value and context each turn, and changes the
// unlocked ones by writing tags such as [Wealth +1000: tournament prize].
// Values are always worked out from the tags in the messages currently in the
// chat, plus changes made by hand, so swipes, edits and deletes fix themselves.

const MODULE = 'lite_tracker';
const DEFAULTS = { visible: true, hideTags: true, depth: 1, pos: null, collapsed: false };

const ctx = () => SillyTavern.getContext();
let settings;
let open = {};          // which trackers have history expanded
let form = null;        // { mode: 'add' } or { mode: 'edit', id }
let confirmDelete = false;

/* ---------- storage ---------- */

function loadSettings() {
    const all = ctx().extensionSettings;
    all[MODULE] = Object.assign({}, DEFAULTS, all[MODULE] || {});
    settings = all[MODULE];
}
const saveSettings = () => ctx().saveSettingsDebounced();

/** This chat's trackers, or null when no chat is open. */
function data() {
    const c = ctx();
    if (!c.getCurrentChatId || !c.getCurrentChatId()) return null;
    const m = c.chatMetadata;
    if (!m) return null;
    if (!m[MODULE] || !Array.isArray(m[MODULE].trackers)) m[MODULE] = { trackers: [], manual: [], nudge: false };
    if (!Array.isArray(m[MODULE].manual)) m[MODULE].manual = [];
    return m[MODULE];
}
const saveData = () => ctx().saveMetadataDebounced();

/* ---------- reading tags ---------- */

const norm = s => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
// [Name +5: reason]  [Name -5: reason]  [Name = value: reason]   (the reason is optional)
const TAG = /\[\s*([^\[\]\n:+=]{1,60}?)\s*([+=]|-(?=\s*[\d.]))\s*([^\]\n:]{1,120}?)\s*(?::\s*([^\]\n]{0,300}?))?\s*\]/g;

/** Every tracker a written name could mean: current names first, then old names. */
function nameMap(trackers) {
    const map = new Map();
    const add = (k, t, rank) => { if (!k) return; if (!map.has(k)) map.set(k, []); map.get(k).push({ t, rank }); };
    for (const t of trackers) {
        [t.name, ...(t.aliases || [])].forEach((n, i) => {
            const k = norm(n), rank = i ? 1 : 0;
            add(k, t, rank);
            add(k.endsWith('s') ? k.slice(0, -1) : k + 's', t, rank + 2);
        });
    }
    for (const l of map.values()) l.sort((a, b) => a.rank - b.rank);
    return map;
}
/** Tags in a text. A tracker only counts tags from messages written after it was created. */
function findTags(text, map, at = Infinity) {
    const out = [];
    TAG.lastIndex = 0;
    let m;
    while ((m = TAG.exec(text))) {
        const hit = (map.get(norm(m[1])) || []).find(c => at === Infinity || (c.t.since || 0) <= at);
        if (hit) out.push({ tracker: hit.t, op: m[2], raw: m[3].trim(), reason: (m[4] || '').trim(), start: m.index, end: m.index + m[0].length });
    }
    return out;
}
// Model output can carry hidden reasoning, or "$$" in place of spaces (a Gemini filter workaround).
const clean = text => String(text || '').replace(/\$\$/g, ' ').replace(/<(think|thinking|reasoning|thoughts?)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');

function parseNum(raw) {
    const m = /^([+-]?)\s*((?:\d[\d,]*)?(?:\.\d+)?)\s*([kmb](?![a-z]))?/i.exec(String(raw).trim());
    if (!m || !/\d/.test(m[2])) return null;
    let n = parseFloat(m[2].replace(/,/g, ''));
    n *= { k: 1e3, m: 1e6, b: 1e9 }[(m[3] || '').toLowerCase()] || 1;
    return m[1] === '-' ? -n : n;
}
const tidy = n => Math.round(n * 1e6) / 1e6;
const fmt = (t, v) => t.type === 'text' ? String(v) : Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 });

/* ---------- working out values ---------- */

const locked = (t, at) => (t.locks || []).some(([a, b]) => at >= a && (b == null || at < b));

/**
 * Values and history for every tracker, from a list of chat messages.
 * Tags in a locked tracker's messages are skipped for the time it was locked.
 */
function compute(messages, d) {
    const state = new Map(d.trackers.map(t => [t.id, { value: t.start, hist: [] }]));
    const map = nameMap(d.trackers);
    const events = [];
    messages.forEach((msg, i) => {
        if (!msg || msg.is_system) return;
        for (const g of findTags(clean(msg.mes), map, i)) {
            events.push({ key: i, order: g.start, tracker: g.tracker, op: g.op, raw: g.raw, reason: g.reason, src: msg.is_user ? 'you' : 'ai', at: i });
        }
    });
    for (const e of d.manual) {
        const t = d.trackers.find(x => x.id === e.tid);
        if (t) events.push({ key: e.at - 0.5, order: e.t, tracker: t, op: '=', raw: e.val, reason: e.reason, src: 'hand', at: e.at });
    }
    events.sort((a, b) => a.key - b.key || a.order - b.order);
    for (const e of events) {
        const t = e.tracker, s = state.get(t.id);
        if (e.src !== 'hand' && locked(t, e.at)) continue;
        let next;
        if (t.type === 'text') {
            if (e.op !== '=') continue;
            next = e.raw;
        } else {
            const n = parseNum(e.raw);
            if (n == null) continue;
            next = tidy(e.op === '=' ? n : e.op === '+' ? Number(s.value) + Math.abs(n) : Number(s.value) - Math.abs(n));
        }
        s.hist.push({ src: e.src, at: e.at, op: e.op, raw: e.raw, reason: e.reason, before: s.value, value: next });
        s.value = next;
    }
    return state;
}

/* ---------- what the AI sees ---------- */

function promptText(d, state) {
    if (!d || !d.trackers.length) return '';
    const line = t => `- ${t.name}: ${fmt(t, state.get(t.id).value)}${t.context ? ` | ${t.context}` : ''}`;
    const live = d.trackers.filter(t => t.live !== false), fixed = d.trackers.filter(t => t.live === false);
    let s = '[Story trackers. These are the current values; treat them as fact.]\n';
    if (live.length) s += live.map(line).join('\n') + '\n';
    if (fixed.length) s += 'Fixed, never change:\n' + fixed.map(line).join('\n') + '\n';
    if (live.length) {
        s += `When events in your reply clearly change ${fixed.length ? 'one of the changeable trackers' : 'a tracker'}, end the reply with one line per change: [Name +amount: reason], [Name -amount: reason] or [Name = new value: reason]. Use the exact tracker name. Do not tag unchanged trackers or repeat earlier changes. Most replies need no tags.`;
        if (d.nudge) s += `\nThe user asked for a tracker review: in this reply, check recent events and add a tag for every changeable tracker that should change. If none should, add no tags.`;
    }
    return s.trim();
}
function inject(text) {
    const c = ctx();
    c.setExtensionPrompt(MODULE, text, 1 /* IN_CHAT */, Number(settings.depth) || 0, false, 0 /* SYSTEM */);
}

// Runs right before each prompt is built, with the messages the AI is about to see.
globalThis.liteTrackerInterceptor = async function (chat) {
    try {
        const d = data();
        inject(d ? promptText(d, compute(chat, d)) : '');
    } catch (e) {
        console.error('[Lite Tracker]', e);
    }
};

/* ---------- panel ---------- */

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $id = id => document.getElementById(id);

function change(t, h) {
    if (t.type === 'text' || h.op === '=') return h.src === 'hand' ? `set to ${fmt(t, h.value)}` : `→ ${fmt(t, h.value)}`;
    const d = tidy(Number(h.value) - Number(h.before));
    return (d >= 0 ? '+' : '−') + fmt(t, Math.abs(d));
}
const who = h => h.src === 'hand' ? 'you, by hand' : h.src === 'you' ? `your message #${h.at}` : `message #${h.at}`;

function buildPanel() {
    if ($id('lt-panel')) return;
    const p = document.createElement('div');
    p.id = 'lt-panel';
    p.innerHTML = `<div class="lt-head" id="lt-head">
        <span class="lt-title">Trackers</span>
        <button class="lt-ib" id="lt-nudge" title="Ask the AI to review its trackers in its next reply"><i class="fa-solid fa-wand-magic-sparkles"></i></button>
        <button class="lt-ib" id="lt-add" title="Add a tracker"><i class="fa-solid fa-plus"></i></button>
        <button class="lt-ib" id="lt-fold" title="Collapse"><i class="fa-solid fa-minus"></i></button>
        <button class="lt-ib" id="lt-close" title="Hide the panel (reopen it from the magic wand menu)"><i class="fa-solid fa-xmark"></i></button>
    </div><div class="lt-body" id="lt-body"></div>`;
    document.body.append(p);
    p.addEventListener('click', onClick);
    p.addEventListener('change', onChange);
    p.addEventListener('submit', onSubmit);
    drag($id('lt-head'), p);
    place();
}

function place() {
    const p = $id('lt-panel');
    if (!p) return;
    p.style.display = settings.visible ? '' : 'none';
    p.classList.toggle('lt-folded', !!settings.collapsed);
    // Before the stylesheet loads the panel is full width, so fall back to its normal size.
    const w = p.offsetWidth > 0 && p.offsetWidth <= 340 ? p.offsetWidth : 300, h = p.offsetHeight || 60;
    let { x, y } = settings.pos || { x: innerWidth - w - 16, y: 64 };
    x = Math.max(0, Math.min(x, innerWidth - w));
    y = Math.max(0, Math.min(y, innerHeight - Math.min(h, 44)));
    p.style.left = x + 'px';
    p.style.top = y + 'px';
}

function drag(handle, p) {
    handle.addEventListener('pointerdown', e => {
        if (e.button !== 0 || e.target.closest('button')) return;
        const r = p.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
        handle.setPointerCapture(e.pointerId);
        const move = ev => { settings.pos = { x: ev.clientX - dx, y: ev.clientY - dy }; place(); };
        const up = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); saveSettings(); };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
    });
}

function render() {
    const body = $id('lt-body');
    if (!body) return;
    const d = data();
    $id('lt-add').disabled = !d;
    const nudge = $id('lt-nudge');
    nudge.disabled = !d || !d.trackers.some(t => t.live !== false);
    nudge.classList.toggle('lt-armed', !!(d && d.nudge));
    nudge.title = d && d.nudge ? 'Review requested for the next reply. Click to cancel.' : 'Ask the AI to review its trackers in its next reply';
    if (!d) { body.innerHTML = '<p class="lt-empty">Open a chat to use trackers.</p>'; return; }
    const c = ctx(), state = compute(c.chat, d);
    let lastAi = -1;
    c.chat.forEach((m, i) => { if (m && !m.is_user && !m.is_system) lastAi = i; });
    let html = '';
    if (form) html += formHtml(d);
    if (!d.trackers.length && !form) html += '<p class="lt-empty">No trackers yet. Click <b>+</b> to add one, such as Wealth or Reputation.</p>';
    for (const t of d.trackers) {
        if (form && form.mode === 'edit' && form.id === t.id) continue;
        const s = state.get(t.id), last = s.hist[s.hist.length - 1], fresh = last && last.src === 'ai' && last.at === lastAi;
        html += `<div class="lt-row${t.live === false ? ' lt-locked' : ''}">
            <label class="lt-live" title="${t.live === false ? 'Locked: the AI sees it but can’t change it' : 'The AI may change this'}"><input type="checkbox" data-live="${t.id}"${t.live === false ? '' : ' checked'}></label>
            <div class="lt-main">
                <div class="lt-top"><span class="lt-name" title="${esc(t.context)}">${esc(t.name)}</span><span class="lt-val">${esc(fmt(t, s.value))}</span></div>
                ${last ? `<div class="lt-last${fresh ? ' lt-fresh' : ''}" title="${esc(who(last))}">${esc(change(t, last))}${last.reason ? ` · ${esc(last.reason)}` : ''}</div>` : ''}
            </div>
            <button class="lt-ib" data-hist="${t.id}" title="History"${s.hist.length ? '' : ' disabled'}><i class="fa-solid fa-chevron-${open[t.id] ? 'up' : 'down'}"></i></button>
            <button class="lt-ib" data-edit="${t.id}" title="Edit"><i class="fa-solid fa-pen"></i></button>
            ${open[t.id] && s.hist.length ? `<ul class="lt-hist">${s.hist.slice().reverse().map(h => `<li><span class="lt-hc">${esc(change(t, h))}</span> ${h.reason ? esc(h.reason) : '<i>no reason given</i>'}<small>${esc(who(h))}${t.type === 'text' ? '' : `, total ${esc(fmt(t, h.value))}`}</small></li>`).join('')}<li><span class="lt-hc">Start</span> ${esc(fmt(t, t.start))}</li></ul>` : ''}
        </div>`;
    }
    body.innerHTML = html;
    const first = body.querySelector('form [name=name]');
    if (first && form && form.focus) { first.focus(); form.focus = false; }
}

function formHtml(d) {
    const t = form.mode === 'edit' ? d.trackers.find(x => x.id === form.id) : null;
    const v = t ? compute(ctx().chat, d).get(t.id).value : '';
    return `<form class="lt-form">
        <label>Name<input name="name" required maxlength="40" value="${esc(t ? t.name : '')}" placeholder="Wealth" autocomplete="off"></label>
        ${t ? '' : `<label>Kind<select name="type"><option value="number">Number</option><option value="text">Text</option></select></label>`}
        <label>${t ? 'Current value' : 'Starting value'}<input name="value" value="${esc(t ? v : '')}" placeholder="${t && t.type === 'text' ? '' : '0'}" autocomplete="off"></label>
        ${t ? '<label>Reason for changing the value <input name="reason" placeholder="Set by hand" maxlength="120" autocomplete="off"></label>' : ''}
        <label>What it means, for the AI<textarea name="context" rows="3" maxlength="300" placeholder="Money and net worth: liquid and non-liquid assets">${esc(t ? t.context : '')}</textarea></label>
        <div class="lt-acts"><button class="menu_button" type="submit">${t ? 'Save' : 'Add tracker'}</button><button class="menu_button" type="button" data-cancel>Cancel</button>${t ? `<button class="menu_button lt-danger" type="button" data-del="${t.id}">${confirmDelete ? 'Confirm delete' : 'Delete'}</button>` : ''}</div>
    </form>`;
}

function onClick(e) {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    const d = data();
    if (b.id === 'lt-close') { settings.visible = false; saveSettings(); place(); syncSettingsUi(); return; }
    if (b.id === 'lt-fold') { settings.collapsed = !settings.collapsed; saveSettings(); place(); return; }
    if (!d) return;
    if (b.id === 'lt-add') { form = { mode: 'add', focus: true }; confirmDelete = false; settings.collapsed = false; place(); }
    else if (b.id === 'lt-nudge') { d.nudge = !d.nudge; saveData(); toastr.info(d.nudge ? 'The AI will review its trackers in its next reply.' : 'Tracker review cancelled.'); }
    else if (b.dataset.hist) open[b.dataset.hist] = !open[b.dataset.hist];
    else if (b.dataset.edit) { form = { mode: 'edit', id: b.dataset.edit, focus: true }; confirmDelete = false; }
    else if (b.dataset.cancel !== undefined) form = null;
    else if (b.dataset.del) {
        if (!confirmDelete) confirmDelete = true;
        else {
            d.trackers = d.trackers.filter(t => t.id !== b.dataset.del);
            d.manual = d.manual.filter(m => m.tid !== b.dataset.del);
            form = null; confirmDelete = false; saveData(); refresh();
        }
    }
    else return;
    render();
}

function onChange(e) {
    const id = e.target.dataset.live, d = data();
    if (!id || !d) return;
    const t = d.trackers.find(x => x.id === id), at = ctx().chat.length;
    if (!t) return;
    t.locks = t.locks || [];
    if (e.target.checked) { t.live = true; const lock = t.locks.find(l => l[1] == null); if (lock) lock[1] = at; }
    else { t.live = false; t.locks.push([at, null]); }
    saveData(); refresh();
}

function onSubmit(e) {
    e.preventDefault();
    const d = data(), f = new FormData(e.target);
    if (!d) return;
    const name = String(f.get('name')).trim().replace(/[\[\]:+=]/g, ''), context = String(f.get('context') || '').trim(), raw = String(f.get('value') ?? '').trim();
    if (!name) return;
    const clash = d.trackers.find(t => norm(t.name) === norm(name) && !(form.mode === 'edit' && t.id === form.id));
    if (clash) { toastr.warning(`There is already a tracker called ${clash.name}.`); return; }
    if (form.mode === 'add') {
        const type = f.get('type') === 'text' ? 'text' : 'number';
        let start = raw;
        if (type === 'number') { start = raw ? parseNum(raw) : 0; if (start == null) { toastr.warning('Enter a number for the starting value, or choose Text.'); return; } }
        d.trackers.push({ id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, context, type, start, live: true, locks: [], aliases: [], since: ctx().chat.length });
    } else {
        const t = d.trackers.find(x => x.id === form.id);
        if (!t) { form = null; render(); return; }
        if (norm(t.name) !== norm(name)) (t.aliases = t.aliases || []).push(t.name); // old tags in the chat still count
        t.name = name; t.context = context;
        const now = compute(ctx().chat, d).get(t.id).value;
        if (raw !== String(now)) {
            const val = t.type === 'text' ? raw : parseNum(raw);
            if (val == null) { toastr.warning('Enter a number.'); return; }
            if (val !== now) d.manual.push({ tid: t.id, val: String(val), reason: String(f.get('reason') || '').trim() || 'Set by hand', at: ctx().chat.length, t: Date.now() });
        }
    }
    form = null; confirmDelete = false; saveData(); refresh();
}

/* ---------- hiding tags in the chat ---------- */

function hideTags(root) {
    if (!settings.hideTags) return;
    const d = data();
    if (!d || !d.trackers.length) return;
    const map = nameMap(d.trackers);
    for (const box of root.querySelectorAll ? root.querySelectorAll('.mes_text') : []) {
        const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
        const hits = [];
        for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.nodeValue.includes('[')) hits.push(n);
        for (const n of hits) {
            const tags = findTags(n.nodeValue.replace(/\$\$/g, '  '), map); // same length, so positions still line up
            if (!tags.length) continue;
            let text = n.nodeValue;
            for (const g of tags.reverse()) text = text.slice(0, g.start) + text.slice(g.end);
            n.nodeValue = text.replace(/[ \t]{2,}/g, ' ');
            let p = n.parentElement;
            while (p && p !== box && !p.textContent.trim() && !p.querySelector('img,video,audio,iframe')) { const up = p.parentElement; p.remove(); p = up; }
        }
    }
}
let hidePending = false;
function watchChat() {
    const chat = $id('chat');
    if (!chat) return;
    new MutationObserver(() => {
        if (hidePending) return;
        hidePending = true;
        requestAnimationFrame(() => { hidePending = false; hideTags(chat); });
    }).observe(chat, { childList: true, subtree: true });
}

/* ---------- settings and menu ---------- */

function syncSettingsUi() {
    const v = $id('lt-set-visible'), h = $id('lt-set-hide'), dp = $id('lt-set-depth');
    if (v) v.checked = !!settings.visible;
    if (h) h.checked = !!settings.hideTags;
    if (dp) dp.value = settings.depth;
}
function buildSettings() {
    const host = $id('extensions_settings2') || $id('extensions_settings');
    if (!host || $id('lt-settings')) return;
    const el = document.createElement('div');
    el.id = 'lt-settings';
    el.innerHTML = `<div class="inline-drawer"><div class="inline-drawer-toggle inline-drawer-header"><b>Lite Tracker</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
    <div class="inline-drawer-content">
        <label class="checkbox_label"><input type="checkbox" id="lt-set-visible"> Show the tracker panel</label>
        <label class="checkbox_label"><input type="checkbox" id="lt-set-hide"> Hide change tags in the chat</label>
        <label for="lt-set-depth">Insert trackers this many messages from the end of the prompt</label>
        <input id="lt-set-depth" class="text_pole" type="number" min="0" max="10" step="1">
        <div class="menu_button" id="lt-set-reset">Reset panel position</div>
    </div></div>`;
    host.append(el);
    syncSettingsUi();
    $id('lt-set-visible').addEventListener('change', e => { settings.visible = e.target.checked; saveSettings(); place(); });
    $id('lt-set-hide').addEventListener('change', e => { settings.hideTags = e.target.checked; saveSettings(); if (!settings.hideTags) toastr.info('Reload the chat to see the tags again.'); else hideTags($id('chat')); });
    $id('lt-set-depth').addEventListener('change', e => { settings.depth = Math.max(0, Math.min(10, Math.trunc(Number(e.target.value)) || 0)); e.target.value = settings.depth; saveSettings(); refresh(); });
    $id('lt-set-reset').addEventListener('click', () => { settings.pos = null; settings.visible = true; saveSettings(); place(); syncSettingsUi(); });
}
function buildMenu() {
    const menu = $id('extensionsMenu');
    if (!menu || $id('lt-menu')) return;
    const item = document.createElement('div');
    item.id = 'lt-menu';
    item.className = 'list-group-item flex-container flexGap5';
    item.innerHTML = '<div class="fa-solid fa-list-check extensionsMenuExtensionButton"></div><span>Lite Tracker</span>';
    item.addEventListener('click', () => { settings.visible = !settings.visible; saveSettings(); place(); syncSettingsUi(); });
    menu.append(item);
}

/* ---------- wiring ---------- */

function refresh() {
    const d = data();
    if (form && (!d || (form.mode === 'edit' && !d.trackers.some(t => t.id === form.id)))) form = null;
    render();
    inject(d ? promptText(d, compute(ctx().chat, d)) : '');
    if (d) hideTags($id('chat') || document);
}

(function init() {
    loadSettings();
    const c = ctx(), ev = c.eventTypes || c.event_types;
    buildPanel();
    buildSettings();
    buildMenu();
    watchChat();
    addEventListener('resize', place);
    addEventListener('load', place);
    setTimeout(place, 1500);
    if (ev.APP_READY) c.eventSource.on(ev.APP_READY, place);
    c.eventSource.on(ev.CHAT_CHANGED, () => { open = {}; form = null; refresh(); });
    c.eventSource.on(ev.MESSAGE_RECEIVED, (id, type) => {
        const d = data(), msg = ctx().chat[id];
        if (d && d.nudge && type !== 'impersonate' && msg && !msg.is_user) { d.nudge = false; saveData(); }
        refresh();
    });
    for (const k of ['MESSAGE_SENT', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED', 'MESSAGE_SWIPE_DELETED', 'GENERATION_ENDED', 'MORE_MESSAGES_LOADED']) {
        if (ev[k]) c.eventSource.on(ev[k], refresh);
    }
    refresh();
})();
