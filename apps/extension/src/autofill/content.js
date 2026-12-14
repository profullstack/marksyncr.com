/**
 * Autofill: the content-script half. Runs in every frame of every page.
 *
 * It does three things, and decides nothing about secrets:
 * 1. When a login or payment field is focused, asks the background whether
 *    anything matches and, if so, shows a small MarkSyncr button in the field.
 * 2. Clicking the button opens a menu of matches (names and usernames, card
 *    brand and last four). Picking one asks the background for that item's
 *    values, which the background re-checks against this frame's URL.
 * 3. Answers AUTOFILL_TRIGGER, sent when the user fills from the popup or
 *    presses the shortcut.
 *
 * Nothing fills on page load and nothing fills without a trusted user action:
 * menu clicks are ignored unless `event.isTrusted`, and the menu lives in a
 * closed shadow root the page cannot reach into. The page can of course read a
 * field after it is filled; that is what filling a form means.
 *
 * Must stay free of imports other than ./fields.js, which the bundler inlines:
 * content scripts are classic scripts (scripts/build.js checks this).
 */

import {
  classifyField,
  findLoginFields,
  findCardFields,
  fillLogin,
  fillCard,
  isVisible,
  CARD_KINDS,
} from './fields.js';

(() => {
  const ext = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
  if (!ext?.runtime?.id) return;
  if (globalThis.__marksyncrAutofill) return;
  globalThis.__marksyncrAutofill = true;

  const PREFS_KEY = 'autofill-prefs';
  const BUTTON_SIZE = 20;
  let inlineMenu = true;

  /** @type {{ host: HTMLElement, root: ShadowRoot, button: HTMLElement, menu: HTMLElement }|null} */
  let ui = null;
  /** The field the button is attached to, and what kind of form it is in. */
  let anchor = null;
  let anchorKind = null;
  /** Set when the user picked a card here, so this frame's fill counts as direct. */
  let directPick = null;

  function send(type, payload) {
    try {
      return Promise.resolve(ext.runtime.sendMessage({ type, payload })).catch(() => null);
    } catch {
      // The extension was updated or removed under this page.
      return Promise.resolve(null);
    }
  }

  ext.storage?.local
    ?.get(PREFS_KEY)
    .then((stored) => {
      inlineMenu = stored?.[PREFS_KEY]?.inlineMenu !== false;
    })
    .catch(() => {});
  ext.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes[PREFS_KEY]) {
      inlineMenu = changes[PREFS_KEY].newValue?.inlineMenu !== false;
      if (!inlineMenu) hide();
    }
  });

  /* ------------------------------------------------------------ the UI */

  const STYLE = `
    :host { all: initial; }
    .btn, .menu { position: fixed; z-index: 2147483647; font: 13px/1.35 system-ui, -apple-system, Segoe UI, sans-serif; }
    .btn { width: ${BUTTON_SIZE}px; height: ${BUTTON_SIZE}px; border: 0; padding: 0; border-radius: 5px;
      background: #2563eb; color: #fff; cursor: pointer; display: none; align-items: center; justify-content: center;
      box-shadow: 0 1px 2px rgba(0,0,0,.25); }
    .btn:hover { background: #1d4ed8; }
    .btn svg { width: 13px; height: 13px; }
    .menu { display: none; min-width: 240px; max-width: 340px; max-height: 280px; overflow: auto; margin: 0; padding: 4px;
      background: #fff; color: #0f172a; border: 1px solid #cbd5e1; border-radius: 8px;
      box-shadow: 0 8px 24px rgba(15,23,42,.18); }
    .head { padding: 6px 8px 4px; font-size: 11px; font-weight: 600; letter-spacing: .02em; color: #64748b; text-transform: uppercase; }
    .item { display: block; width: 100%; text-align: left; border: 0; background: none; padding: 7px 8px; border-radius: 6px;
      cursor: pointer; color: inherit; font: inherit; }
    .item:hover, .item:focus { background: #eff6ff; outline: none; }
    .name { display: block; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .sub { display: block; color: #64748b; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .note { padding: 8px; color: #475569; font-size: 12px; }
    @media (prefers-color-scheme: dark) {
      .menu { background: #0f172a; color: #e2e8f0; border-color: #334155; }
      .item:hover, .item:focus { background: #1e293b; }
      .sub, .note, .head { color: #94a3b8; }
    }
  `;

  /** A padlock, built node by node: innerHTML is a Trusted Types sink. */
  function icon() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    const attrs = {
      viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2.4',
      'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
    };
    for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
    const rect = document.createElementNS(NS, 'rect');
    for (const [k, v] of Object.entries({ x: '4', y: '11', width: '16', height: '10', rx: '2' })) {
      rect.setAttribute(k, v);
    }
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M8 11V7a4 4 0 0 1 8 0v4');
    svg.append(rect, path);
    return svg;
  }

  function ensureUi() {
    if (ui && ui.host.isConnected) return ui;
    const host = document.createElement('marksyncr-autofill');
    const root = host.attachShadow({ mode: 'closed' });
    // A constructed sheet is not subject to the page's style-src CSP; the
    // <style> element is the fallback where adoptedStyleSheets is unavailable.
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(STYLE);
      root.adoptedStyleSheets = [sheet];
    } catch {
      /* fall back to the style element below */
    }
    const style = document.createElement('style');
    style.textContent = STYLE;
    const button = document.createElement('button');
    button.className = 'btn';
    button.type = 'button';
    button.title = 'Fill with MarkSyncr';
    button.setAttribute('aria-label', 'Fill with MarkSyncr');
    button.append(icon());
    const menu = document.createElement('div');
    menu.className = 'menu';
    menu.setAttribute('role', 'listbox');
    root.append(style, button, menu);
    (document.body || document.documentElement).appendChild(host);

    // Keep focus in the page's field so the button does not blur it away.
    button.addEventListener('mousedown', (e) => e.preventDefault());
    menu.addEventListener('mousedown', (e) => e.preventDefault());
    button.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      if (menu.style.display === 'block') closeMenu();
      else openMenu();
    });
    ui = { host, root, button, menu };
    return ui;
  }

  function position() {
    if (!ui || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    if (rect.width < 2 || rect.bottom < 0 || rect.top > innerHeight) {
      hide();
      return;
    }
    const left = Math.max(0, rect.right - BUTTON_SIZE - 6);
    const top = rect.top + (rect.height - BUTTON_SIZE) / 2;
    Object.assign(ui.button.style, { left: `${left}px`, top: `${top}px` });
    const menuLeft = Math.min(Math.max(0, rect.left), Math.max(0, innerWidth - 250));
    Object.assign(ui.menu.style, { left: `${menuLeft}px`, top: `${rect.bottom + 4}px` });
  }

  function closeMenu() {
    if (ui) ui.menu.style.display = 'none';
  }

  function hide() {
    if (ui) {
      ui.button.style.display = 'none';
      ui.menu.style.display = 'none';
    }
    anchor = null;
    anchorKind = null;
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  }

  /** Render the menu from a query result. */
  function renderMenu(res) {
    const { menu } = ensureUi();
    menu.textContent = '';

    if (res?.locked) {
      menu.append(el('div', 'head', 'MarkSyncr vault is locked'));
      const unlock = el('button', 'item');
      unlock.type = 'button';
      unlock.append(el('span', 'name', 'Unlock vault'), el('span', 'sub', 'Opens MarkSyncr'));
      unlock.addEventListener('click', (e) => {
        if (!e.isTrusted) return;
        send('AUTOFILL_OPEN_UNLOCK').then((r) => {
          if (!r?.success) {
            menu.textContent = '';
            menu.append(el('div', 'note', r?.error || 'Click the MarkSyncr toolbar icon to unlock your vault'));
          }
        });
      });
      menu.append(unlock);
      return;
    }

    const items = res?.items || [];
    if (!items.length) {
      menu.append(el('div', 'note', res?.error || 'Nothing saved for this site'));
      return;
    }

    menu.append(el('div', 'head', anchorKind === 'card' ? 'Fill card' : 'Fill login'));
    for (const item of items) {
      const row = el('button', 'item');
      row.type = 'button';
      row.setAttribute('role', 'option');
      row.append(el('span', 'name', item.name));
      if (item.subtitle) row.append(el('span', 'sub', item.subtitle));
      row.addEventListener('click', (e) => {
        if (!e.isTrusted) return;
        pick(item.id);
      });
      menu.append(row);
    }
  }

  async function openMenu(prefetched) {
    if (!anchor) return;
    const kind = anchorKind;
    const res = prefetched || (await send('AUTOFILL_QUERY', { kind }));
    if (!anchor || anchorKind !== kind) return;
    renderMenu(res);
    position();
    ui.menu.style.display = 'block';
  }

  function note(text) {
    if (!ui) return;
    ui.menu.textContent = '';
    ui.menu.append(el('div', 'note', text));
    ui.menu.style.display = 'block';
  }

  async function pick(itemId) {
    const field = anchor;
    const kind = anchorKind;
    if (!field) return;

    if (kind === 'card') {
      // The card fills in every frame that holds a part of the form.
      directPick = { itemId, at: Date.now() };
      const res = await send('AUTOFILL_CARD_ALL_FRAMES', { itemId });
      if (res?.success) closeMenu();
      else note(res?.error || 'Could not fill that card');
      return;
    }

    const res = await send('AUTOFILL_FILL', { kind: 'login', itemId });
    if (!res?.success) {
      note(res?.error || 'Could not fill that login');
      return;
    }
    const fields = findLoginFields(field);
    if (fields) fillLogin(fields, res.login);
    closeMenu();
  }

  /* --------------------------------------------------- focus handling */

  /** The login or card context of a field, or null. */
  function contextOf(field) {
    const kind = classifyField(field);
    if (!kind) return null;
    if (CARD_KINDS.includes(kind)) return findCardFields(field) ? 'card' : null;
    return findLoginFields(field) ? 'login' : null;
  }

  let focusSeq = 0;
  async function onFocus(event) {
    if (!inlineMenu) return;
    const target = event.composedPath?.()[0] || event.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return;
    if (target === anchor) return;
    const kind = contextOf(target);
    if (!kind) {
      hide();
      return;
    }

    const seq = ++focusSeq;
    const res = await send('AUTOFILL_QUERY', { kind });
    if (seq !== focusSeq) return;
    // Stay out of the way where there is nothing to offer: show the button only
    // when something matches, or when unlocking would reveal matches.
    if (!res || (!res.locked && !(res.items || []).length)) {
      hide();
      return;
    }

    anchor = target;
    anchorKind = kind;
    const { button } = ensureUi();
    closeMenu();
    position();
    button.style.display = 'flex';
  }

  document.addEventListener('focusin', (e) => {
    onFocus(e).catch(() => {});
  }, true);
  document.addEventListener(
    'focusout',
    () => {
      // Let a click on our own button land before deciding to hide.
      setTimeout(() => {
        const active = document.activeElement;
        if (anchor && active !== anchor && !(ui && active === ui.host)) hide();
      }, 150);
    },
    true
  );
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeMenu();
  }, true);
  addEventListener('scroll', position, { capture: true, passive: true });
  addEventListener('resize', position, { passive: true });

  /* ------------------------------------------- popup / shortcut fills */

  /** The login form to fill when nothing is focused. */
  function pageLoginFields() {
    const active = document.activeElement;
    const fromFocus = active && findLoginFields(active);
    if (fromFocus) return { fields: fromFocus, field: active };
    for (const input of document.querySelectorAll('input')) {
      if (!isVisible(input)) continue;
      const kind = classifyField(input);
      if (kind !== 'password' && kind !== 'username') continue;
      const fields = findLoginFields(input);
      if (fields) return { fields, field: fields.password || fields.username };
    }
    return null;
  }

  function pageCardFields() {
    const active = document.activeElement;
    return (
      (active && findCardFields(active)) ||
      findCardFields(null, { any: true, root: document })
    );
  }

  async function onTrigger(message) {
    if (message.kind === 'card') {
      const fields = pageCardFields();
      if (!fields) return null;
      const direct = Boolean(
        directPick && directPick.itemId === message.itemId && Date.now() - directPick.at < 5000
      );
      if (direct) directPick = null;
      const res = await send('AUTOFILL_FILL', { kind: 'card', itemId: message.itemId, direct });
      if (!res?.success) return { success: false, error: res?.error || 'Could not fill that card' };
      return { success: true, filled: fillCard(fields, res.card) };
    }

    const found = pageLoginFields();
    if (!found) return null;

    let itemId = message.itemId;
    if (!itemId) {
      // The shortcut: fill the only match, or show the menu to choose.
      const res = await send('AUTOFILL_QUERY', { kind: 'login' });
      const items = res?.items || [];
      if (res?.locked || items.length !== 1) {
        anchor = found.field;
        anchorKind = 'login';
        ensureUi();
        found.field.focus?.();
        await openMenu(res);
        return { success: false, error: res?.locked ? 'Vault is locked' : 'Choose a login' };
      }
      itemId = items[0].id;
    }

    const res = await send('AUTOFILL_FILL', { kind: 'login', itemId });
    if (!res?.success) return { success: false, error: res?.error || 'Could not fill that login' };
    return { success: true, filled: fillLogin(found.fields, res.login) };
  }

  ext.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'AUTOFILL_TOP_URL') {
      if (window !== window.top) return false;
      sendResponse({ url: location.href });
      return false;
    }
    if (message?.type !== 'AUTOFILL_TRIGGER') return false;

    // Answer only from a frame that has something to fill; staying silent lets
    // the frame that does answer the popup.
    const hasForm = message.kind === 'card' ? pageCardFields() : pageLoginFields();
    if (!hasForm) return false;
    onTrigger(message)
      .then((res) => sendResponse(res || { success: false, error: 'Nothing to fill here' }))
      .catch((err) => sendResponse({ success: false, error: err?.message || 'Autofill failed' }));
    return true;
  });
})();
