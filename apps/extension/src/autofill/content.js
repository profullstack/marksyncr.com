/**
 * Autofill: the content-script half. Runs in every frame of every page.
 *
 * It does five things, and decides nothing about secrets:
 * 1. When a login or payment field is focused, asks the background whether
 *    anything matches and, if so, shows a small MarkSyncr button in the field
 *    and (unless turned off) opens the list of matches straight away.
 * 2. Picking a match asks the background for that item's values, which the
 *    background re-checks against this frame's URL.
 * 3. Answers AUTOFILL_TRIGGER, sent when the user fills from the popup or
 *    presses the shortcut.
 * 4. When a login or a card is submitted, reports what was typed to the
 *    background, which works out whether it is new, changed or already saved.
 * 5. In the top frame, shows the background's question ("Save this login?")
 *    and sends back the answer. It is told a host, a username, a card brand
 *    and last four digits; it is never handed the secret it reported.
 *
 * Nothing fills on page load unless that was switched on, and nothing else
 * fills or saves without a trusted user action: clicks are ignored unless `event.isTrusted`, and the menu and the
 * question live in a closed shadow root the page cannot reach into. The page
 * can of course read a field after it is filled; that is what filling a form
 * means.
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
  findIdentityFields,
  findNewPasswordFields,
  fillIdentity,
  looksLikeSignup,
  setFieldValue,
  isVisible,
  captureLogin,
  captureCard,
  CARD_KINDS,
} from './fields.js';

(() => {
  const ext = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
  if (!ext?.runtime?.id) return;
  if (globalThis.__marksyncrAutofill) return;
  globalThis.__marksyncrAutofill = true;

  const PREFS_KEY = 'autofill-prefs';
  const BUTTON_SIZE = 20;
  const isTop = window === window.top;

  /** Mirrors AUTOFILL_PREF_DEFAULTS in the background. */
  const DEFAULTS = {
    inlineMenu: true,
    menuOnFocus: true,
    askToSave: true,
    askToSaveCards: true,
    badge: true,
    fillOnLoad: false,
  };
  const prefs = { ...DEFAULTS };

  /** @type {{ host: HTMLElement, root: ShadowRoot, button: HTMLElement, menu: HTMLElement, bar: HTMLElement }|null} */
  let ui = null;
  /** The field the button is attached to, and what kind of form it is in. */
  let anchor = null;
  let anchorKind = null;
  /** Set when the user picked a card here, so this frame's fill counts as direct. */
  let directPick = null;

  /** Our own fills move focus; the menu must not reopen because of them. */
  let suppressUntil = 0;
  /** Fields the person closed the menu on, and forms already filled. */
  const dismissed = new WeakSet();
  const filledScopes = new WeakSet();
  /** The "vault is locked" menu opens by itself once per page, not on every field. */
  let lockedShown = false;

  function send(type, payload) {
    try {
      return Promise.resolve(ext.runtime.sendMessage({ type, payload })).catch(() => null);
    } catch {
      // The extension was updated or removed under this page.
      return Promise.resolve(null);
    }
  }

  function applyPrefs(stored) {
    for (const [key, usual] of Object.entries(DEFAULTS)) {
      prefs[key] = typeof stored?.[key] === 'boolean' ? stored[key] : usual;
    }
    if (!prefs.inlineMenu) hide();
  }

  /* ------------------------------------------------------------ the UI */

  const STYLE = `
    :host { all: initial !important; }
    .btn, .menu, .bar { position: fixed; z-index: 2147483647; font: 13px/1.35 system-ui, -apple-system, Segoe UI, sans-serif; }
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
      cursor: pointer; color: inherit; font: inherit; box-sizing: border-box; }
    .item:hover, .item:focus { background: #eff6ff; outline: none; }
    .name { display: block; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .sub { display: block; color: #64748b; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .note { padding: 8px; color: #475569; font-size: 12px; }
    .bar { display: none; top: 12px; right: 12px; width: 340px; max-width: calc(100vw - 24px); box-sizing: border-box;
      padding: 12px; background: #fff; color: #0f172a; border: 1px solid #cbd5e1; border-radius: 10px;
      box-shadow: 0 12px 32px rgba(15,23,42,.22); }
    .bar-head { display: flex; align-items: flex-start; gap: 8px; }
    .logo { flex: none; width: 22px; height: 22px; border-radius: 6px; background: #2563eb; color: #fff;
      display: flex; align-items: center; justify-content: center; }
    .logo svg { width: 13px; height: 13px; }
    .bar-title { flex: 1; font-weight: 600; font-size: 13px; padding-top: 2px; }
    .x { flex: none; border: 0; background: none; color: #64748b; cursor: pointer; font: inherit; font-size: 18px;
      line-height: 1; padding: 0 2px; border-radius: 4px; }
    .x:hover, .x:focus { color: #0f172a; background: #f1f5f9; outline: none; }
    .bar-detail { margin: 6px 0 0 30px; color: #475569; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .bar-select { display: block; width: 100%; margin-top: 8px; padding: 5px 6px; font: inherit; font-size: 12px;
      color: inherit; background: #fff; border: 1px solid #cbd5e1; border-radius: 6px; box-sizing: border-box; }
    .bar-list { margin-top: 6px; max-height: 200px; overflow: auto; }
    .bar-status { margin-top: 8px; font-size: 12px; color: #475569; }
    .bar-status.error { color: #b91c1c; }
    .bar-status.done { color: #047857; font-weight: 600; }
    .bar-actions { display: flex; gap: 8px; margin-top: 10px; }
    .act { flex: 1; border: 1px solid #cbd5e1; background: #fff; color: #0f172a; padding: 6px 10px; border-radius: 6px;
      cursor: pointer; font: inherit; font-size: 12px; font-weight: 600; }
    .act:hover, .act:focus { background: #f1f5f9; outline: none; }
    .act.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
    .act.primary:hover, .act.primary:focus { background: #1d4ed8; }
    .act[disabled] { opacity: .6; cursor: default; }
    @media (prefers-color-scheme: dark) {
      .menu, .bar { background: #0f172a; color: #e2e8f0; border-color: #334155; }
      .item:hover, .item:focus { background: #1e293b; }
      .sub, .note, .head, .bar-detail, .bar-status { color: #94a3b8; }
      .bar-status.error { color: #fca5a5; }
      .bar-status.done { color: #6ee7b7; }
      .bar-select, .act { background: #0f172a; color: #e2e8f0; border-color: #334155; }
      .act:hover, .act:focus, .x:hover, .x:focus { background: #1e293b; color: #e2e8f0; }
      .act.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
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

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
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
    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.setAttribute('role', 'dialog');
    bar.setAttribute('aria-label', 'MarkSyncr');
    root.append(style, button, menu, bar);
    (document.body || document.documentElement).appendChild(host);

    // Keep focus in the page's field so the button does not blur it away.
    button.addEventListener('mousedown', (e) => e.preventDefault());
    menu.addEventListener('mousedown', (e) => e.preventDefault());
    button.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      if (menu.style.display === 'block') closeMenu();
      else openMenu();
    });
    menu.addEventListener('keydown', onMenuKey);
    ui = { host, root, button, menu, bar };
    // The page replaced the element this lived in: put the question back.
    if (barModel) renderBar();
    return ui;
  }

  /**
   * Whether our own element is displayed as we drew it. A page cannot reach
   * inside the shadow root, and the `!important` reset on the host outranks
   * its stylesheets, but an answer that writes to the vault is worth a second
   * look: nothing is saved through an element made invisible.
   */
  function hostIntact() {
    if (!ui?.host.isConnected) return false;
    const style = getComputedStyle(ui.host);
    return (
      style.display !== 'none' &&
      style.visibility === 'visible' &&
      Number(style.opacity) === 1 &&
      (style.transform || 'none') === 'none' &&
      (style.filter || 'none') === 'none' &&
      (style.clipPath || 'none') === 'none'
    );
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

  function menuOpen() {
    return Boolean(ui && ui.menu.style.display === 'block');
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

    const heads = { card: 'Fill card', identity: 'Fill identity', 'new-password': 'New password' };
    menu.append(el('div', 'head', heads[anchorKind] || 'Fill login'));
    for (const item of items) {
      const row = el('button', 'item');
      row.type = 'button';
      row.setAttribute('role', 'option');
      row.append(el('span', 'name', item.name));
      if (item.subtitle) row.append(el('span', 'sub', item.subtitle));
      row.addEventListener('click', (e) => {
        if (genuine(e)) pick(item);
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

  /** Arrow keys and Escape inside the open menu. */
  function onMenuKey(e) {
    const rows = Array.from(ui.menu.querySelectorAll('.item'));
    const at = rows.indexOf(ui.root.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const next = e.key === 'ArrowDown' ? at + 1 : at - 1;
      if (next < 0) anchor?.focus?.();
      else rows[Math.min(next, rows.length - 1)]?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      const field = anchor;
      if (field) dismissed.add(field);
      closeMenu();
      field?.focus?.();
    }
  }

  /** The form-ish container a field belongs to, shadow roots included. */
  function scopeFor(node) {
    return node?.form || node?.closest?.('form') || node?.getRootNode?.() || document;
  }

  /**
   * Fill, then look again at lists the page loads once a country is chosen.
   * By then the person is on to the next field, so focus goes back to where it
   * was, and our own focusing is ignored only for as long as it lasts.
   */
  function fillWithIdentity(fields, identity) {
    suppressUntil = Date.now() + 1500;
    const filled = fillIdentity(fields, identity);
    suppressUntil = Date.now() + 100;
    if (fields.country && fields.state) {
      setTimeout(() => {
        const state = findIdentityFields(fields.country)?.state;
        if (!state) return;
        const active = deepActiveElement();
        suppressUntil = Date.now() + 1500;
        fillIdentity({ state }, identity, { onlySelects: state === fields.state });
        if (deepActiveElement() !== active) active?.focus?.();
        suppressUntil = 0;
      }, 700);
    }
    return filled;
  }

  async function pick(item) {
    const itemId = item.id;
    const field = anchor;
    const kind = anchorKind;
    if (!field) return;

    if (item.type === 'passkey') {
      const res = await send('PASSKEY_PICK', { id: itemId });
      if (res?.success) closeMenu();
      else note(res?.error || 'Could not use that passkey');
      return;
    }

    if (kind === 'new-password') {
      const fields = findNewPasswordFields(field) || [field];
      suppressUntil = Date.now() + 1500;
      for (const node of fields) {
        everPassword.add(node);
        setFieldValue(node, item.subtitle);
      }
      // The person chose it, so it is theirs to be asked about saving.
      typedLogin = true;
      filledScopes.add(scopeFor(field));
      closeMenu();
      return;
    }

    if (kind === 'identity') {
      const res = await send('AUTOFILL_FILL', { kind, itemId, direct: true });
      if (!res?.success) {
        note(res?.error || 'Could not fill that identity');
        return;
      }
      const fields = findIdentityFields(field);
      if (fields) fillWithIdentity(fields, res.identity);
      // The password of a sign-up form is still to come, so offers go on there.
      if (!looksLikeSignup(scopeFor(field))) filledScopes.add(scopeFor(field));
      closeMenu();
      return;
    }

    if (kind === 'card') {
      // The card fills in every frame that holds a part of the form.
      directPick = { itemId, at: Date.now() };
      suppressUntil = Date.now() + 1500;
      const res = await send('AUTOFILL_CARD_ALL_FRAMES', { itemId });
      if (res?.success) {
        filledScopes.add(scopeFor(field));
        closeMenu();
      } else note(res?.error || 'Could not fill that card');
      return;
    }

    const res = await send('AUTOFILL_FILL', { kind: 'login', itemId });
    if (!res?.success) {
      note(res?.error || 'Could not fill that login');
      return;
    }
    const fields = findLoginFields(field);
    if (fields) {
      suppressUntil = Date.now() + 1500;
      fillLogin(fields, res.login);
      filledScopes.add(scopeFor(field));
    }
    closeMenu();
  }

  /* --------------------------------------------------- focus handling */

  /** Fields that held a password before a "show password" toggle made them text. */
  const everPassword = new WeakSet();
  /**
   * Whether a person has typed into a login or a card field in this document.
   * Set only by trusted input events, and nothing is reported until one has
   * happened: a form a script filled and submitted by itself was not typed by
   * anyone, and is not something to ask about saving.
   */
  let typedLogin = false;
  let typedCard = false;
  const typedInto = new WeakSet();

  /**
   * What a field could be filled with: query kinds, the likeliest first. The
   * email box of a sign-up form takes a saved login's username on one site and
   * an identity's email on the next, so each is asked about in turn.
   */
  function contextsOf(field) {
    const kind = classifyField(field);
    if (CARD_KINDS.includes(kind)) return findCardFields(field) ? ['card'] : [];
    if (kind === 'password') everPassword.add(field);
    const contexts = [];
    const login = kind && findLoginFields(field);
    const joining = looksLikeSignup(scopeFor(field));
    if (login && !joining) contexts.push('login');
    if (kind === 'password') {
      if (findNewPasswordFields(field)) contexts.push('new-password');
    } else if (findIdentityFields(field)) contexts.push('identity');
    if (login && joining) contexts.push('login');
    return contexts;
  }

  /** Ask about each kind until one has something to offer. */
  async function queryFirst(kinds) {
    for (const kind of kinds) {
      const res = await send('AUTOFILL_QUERY', { kind });
      if (res && (res.locked || (res.items || []).length)) return { kind, res };
    }
    return null;
  }

  /** A frame too small to show a menu in: a processor's one-field iframe. */
  function frameTooSmall() {
    return !isTop && (innerHeight < 150 || innerWidth < 240);
  }

  /** Whether the top frame took up this frame's request to offer a card. */
  let offerState = null;
  let focusSeq = 0;
  async function handleFocus(target) {
    if (!isField(target)) return;
    if (target === anchor) return;
    // Classifying also notes a password field, so it is still known as one
    // after a "show password" toggle; that happens whether or not the menu is
    // switched on.
    const kinds = contextsOf(target);
    if (!prefs.inlineMenu || Date.now() < suppressUntil) return;
    if (!kinds.length) {
      hide();
      return;
    }

    if (kinds[0] === 'card' && frameTooSmall()) {
      // The menu would be clipped to nothing in here, so the top frame is
      // asked to offer instead. Where it will not (a frame it does not
      // recognise as a payment processor), the button stays in this field,
      // because picking a card here is itself the permission to fill here.
      if (offerState === null) {
        offerState = 'asking';
        const asked = await send('AUTOFILL_OFFER_IN_TOP');
        offerState = asked?.shown ? 'shown' : 'declined';
      }
      if (offerState !== 'declined') return;
    }

    const seq = ++focusSeq;
    const found = await queryFirst(kinds);
    if (seq !== focusSeq) return;
    // Stay out of the way where there is nothing to offer: show the button only
    // when something matches, or when unlocking would reveal matches.
    if (!found) {
      hide();
      return;
    }
    const { kind, res } = found;

    anchor = target;
    anchorKind = kind;
    const { button } = ensureUi();
    closeMenu();
    position();
    button.style.display = 'flex';

    // Offer straight away, the way the field's own autocomplete would, unless
    // that would be in the way: a field already holding something, one the
    // person closed the menu on, or a form that was just filled.
    const offer =
      prefs.menuOnFocus &&
      !dismissed.has(target) &&
      !filledScopes.has(scopeFor(target)) &&
      !(target instanceof HTMLSelectElement) &&
      target.value === '';
    if (!offer) return;
    if (res.locked) {
      if (lockedShown) return;
      lockedShown = true;
    }
    openMenu(res);
  }

  /** The focused element, looking through open shadow roots. */
  function deepActiveElement() {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  }

  document.addEventListener('focusin', (e) => {
    handleFocus(e.composedPath?.()[0] || e.target).catch(() => {});
  }, true);
  document.addEventListener(
    'focusout',
    (e) => {
      const target = e.composedPath?.()[0] || e.target;
      // A card field was left: report what it holds now.
      if (typedCard && isField(target)) reportCard(scopeFor(target), false);
      // Let a click on our own button land before deciding to hide.
      setTimeout(() => {
        const active = document.activeElement;
        if (anchor && deepActiveElement() !== anchor && !(ui && active === ui.host)) hide();
      }, 150);
    },
    true
  );
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (menuOpen() && anchor) dismissed.add(anchor);
      closeMenu();
      return;
    }
    const target = e.composedPath?.()[0] || e.target;
    if (e.key === 'ArrowDown' && menuOpen() && target === anchor) {
      const first = ui.menu.querySelector('.item');
      if (first) {
        e.preventDefault();
        first.focus();
      }
      return;
    }
    if (e.key === 'Enter' && e.isTrusted && target instanceof HTMLInputElement) {
      commit(scopeFor(target));
    }
  }, true);
  document.addEventListener('input', (e) => {
    const target = e.composedPath?.()[0] || e.target;
    // Typing means the person is not taking the suggestion.
    if (e.isTrusted && target === anchor) closeMenu();
    // The first time a person types into a field, note what kind it is.
    if (e.isTrusted && isField(target) && !typedInto.has(target)) {
      typedInto.add(target);
      const kind = classifyField(target);
      if (kind === 'password') {
        everPassword.add(target);
        typedLogin = true;
      } else if (kind === 'username') typedLogin = true;
      else if (CARD_KINDS.includes(kind)) typedCard = true;
    }
    // A card field is otherwise reported when it loses focus, and the last one
    // typed loses it to the click that pays. Report it once typing pauses, so
    // it is already in hand by then.
    if (typedCard && isField(target)) {
      clearTimeout(cardTypingTimer);
      cardTypingTimer = setTimeout(() => reportCard(scopeFor(target), false), 350);
    }
  }, true);
  addEventListener('scroll', position, { capture: true, passive: true });
  addEventListener('resize', position, { passive: true });

  /* --------------------------------------------- noticing what was typed */

  function isField(node) {
    return (
      node instanceof HTMLInputElement ||
      node instanceof HTMLSelectElement ||
      node instanceof HTMLTextAreaElement
    );
  }

  /** The background told the top frame a complete card is waiting on a submit. */
  let watchSubmit = false;
  let lastLoginSig = '';
  let lastLoginAt = 0;
  let lastCardSig = '';
  let lastSubmittedAt = 0;
  let cardTypingTimer = null;

  function reportLogin(scope) {
    const captured = captureLogin(scope, { wasPassword: (node) => everPassword.has(node) });
    if (!captured) return;
    // A click and the submit it causes both arrive here; send it once.
    const sig = `${captured.kind}\n${captured.username}\n${captured.password}`;
    const now = Date.now();
    if (sig === lastLoginSig && now - lastLoginAt < 4000) return;
    lastLoginSig = sig;
    lastLoginAt = now;
    send('AUTOFILL_CAPTURE_LOGIN', captured);
  }

  function reportCard(scope, submitted) {
    if (!prefs.askToSaveCards) return;
    const parts = typedCard
      ? captureCard(scope) || (scope !== document ? captureCard(document) : null)
      : null;
    const now = Date.now();
    // A click and the submit it causes both arrive here; say "submitted" once.
    if (submitted && now - lastSubmittedAt < 2000) return;
    if (parts) {
      const sig = JSON.stringify(parts);
      // On a submit the parts go again even when unchanged: the background may
      // have let go of a card that was typed a long while before paying.
      if (sig === lastCardSig && !submitted) return;
      lastCardSig = sig;
      if (submitted) lastSubmittedAt = now;
      send('AUTOFILL_CAPTURE_CARD', { parts, submitted });
      return;
    }
    if (!submitted || !(lastCardSig || watchSubmit)) return;
    lastSubmittedAt = now;
    send('AUTOFILL_SUBMITTED');
  }

  /**
   * Words on a control that sends a form, and words on one that does not.
   *
   * A click is only taken for a submit when the control looks like one. A
   * page has many buttons that are not: the eye that reveals the password, a
   * "Forgot password?" link, a password generator. Asking "Save this login?"
   * when one of those is pressed would be asking before anything was sent.
   */
  const SUBMIT_WORDS =
    /log.?[io]n|sign.?(in|up|on)|submit|continue|next|register|create|join|change|update|save|confirm|reset|verify|pay|buy|order|check.?out|purchase|subscribe|donate|book|complete|proceed|done|enter|unlock|\bgo\b/i;
  const NOT_SUBMIT_WORDS =
    /show|hide|reveal|toggle|visib|forgot|cancel|\bback\b|generate|copy|clear|close|dismiss|help|learn|resend|\beye\b/i;

  function isSubmitControl(control) {
    const type = (control.getAttribute('type') || '').toLowerCase();
    if (control.tagName === 'INPUT' && (type === 'submit' || type === 'image')) return true;
    const label = [
      control.textContent,
      control.value,
      control.getAttribute('aria-label'),
      control.getAttribute('title'),
      control.id,
      control.getAttribute('name'),
      control.getAttribute('class'),
    ]
      .filter((part) => typeof part === 'string')
      .join(' ')
      .slice(0, 400);
    if (NOT_SUBMIT_WORDS.test(label)) return false;
    // A <button> inside a form submits it unless it says otherwise.
    if (control.tagName === 'BUTTON' && type !== 'button' && type !== 'reset' && control.form) {
      return true;
    }
    // A link that goes somewhere is navigation, not a submit.
    if (control.tagName === 'A') {
      const href = control.getAttribute('href');
      if (href && href !== '#' && !/^javascript:/i.test(href)) return false;
    }
    return SUBMIT_WORDS.test(label);
  }

  /** Something was submitted in `scope`: a form, a button, or Enter. */
  function commit(scope) {
    if (prefs.askToSave && typedLogin) reportLogin(scope);
    if (typedCard || watchSubmit) reportCard(scope, true);
  }

  document.addEventListener('submit', (e) => {
    // A submit event a script made up and dispatched is not a submission.
    if (e.isTrusted && e.target instanceof HTMLFormElement) commit(e.target);
  }, true);
  document.addEventListener('click', (e) => {
    if (!e.isTrusted || !(typedLogin || typedCard || watchSubmit)) return;
    const target = e.composedPath?.()[0] || e.target;
    if (!(target instanceof Element)) return;
    const control = target.closest(
      'button, input[type="submit"], input[type="button"], input[type="image"], [role="button"], a'
    );
    if (control && isSubmitControl(control)) commit(scopeFor(control));
  }, true);
  document.addEventListener('change', (e) => {
    const target = e.composedPath?.()[0] || e.target;
    if (typedCard && isField(target)) reportCard(scopeFor(target), false);
  }, true);

  /* ------------------------------------------------------- the question */

  /**
   * What the bar is showing, or null. Either the background's save question
   * (`type: 'prompt'`) or an offer to fill a card on behalf of a frame too
   * small to show a menu (`type: 'offer'`).
   */
  let barModel = null;
  let offerDismissed = false;
  let barTimer = null;
  let barWatch = null;

  function hideBar() {
    barModel = null;
    clearTimeout(barTimer);
    clearInterval(barWatch);
    barWatch = null;
    if (ui) {
      ui.bar.style.display = 'none';
      ui.bar.textContent = '';
    }
  }

  function setBarStatus(text, cls) {
    const status = ui?.bar.querySelector('.bar-status');
    if (!status) return;
    status.className = `bar-status${cls ? ` ${cls}` : ''}`;
    status.textContent = text || '';
  }

  function setBarBusy(busy) {
    for (const button of ui?.bar.querySelectorAll('.act') || []) button.disabled = busy;
  }

  /** A click that may write to the vault: trusted, and on an element left as drawn. */
  function genuine(e) {
    return e.isTrusted && hostIntact();
  }

  async function answerPrompt(action) {
    const model = barModel;
    if (!model || model.type !== 'prompt') return;
    const select = ui.bar.querySelector('.bar-select');
    setBarBusy(true);
    setBarStatus(action === 'save' ? 'Saving…' : '');
    const res = await send('AUTOFILL_PROMPT_ACTION', {
      id: model.prompt.id,
      action,
      targetId: select ? select.value : undefined,
    });
    if (barModel !== model) return;
    setBarBusy(false);

    if (res?.success) {
      // Another question may have been waiting behind this one.
      const followUp = () => {
        hideBar();
        if (res.next) showPrompt(res.next);
      };
      if (action !== 'save') {
        followUp();
        return;
      }
      // Leave a word on screen, then get out of the way.
      for (const node of ui.bar.querySelectorAll('.bar-actions, .bar-select')) node.remove();
      setBarStatus(res.message || 'Saved to MarkSyncr', 'done');
      clearTimeout(barTimer);
      barTimer = setTimeout(followUp, 2500);
      return;
    }
    if (res?.gone) {
      hideBar();
      return;
    }
    if (res?.choose && res.prompt?.id === model.prompt.id) {
      // There turned out to be more than one saved login this could be, which
      // a question asked while the vault was locked could not know. Nothing
      // was saved; show the list and let the person say which.
      barModel = { type: 'prompt', title: res.prompt.title, detail: res.prompt.detail, prompt: res.prompt };
      renderBar();
      setBarStatus('Choose which saved login this is, then press Update.');
      return;
    }
    setBarStatus(
      res?.error || 'Could not save. Check that MarkSyncr is signed in.',
      res?.locked ? '' : 'error'
    );
  }

  async function pickOffered(itemId) {
    const model = barModel;
    directPick = { itemId, at: Date.now() };
    suppressUntil = Date.now() + 1500;
    const res = await send('AUTOFILL_CARD_ALL_FRAMES', { itemId });
    if (barModel !== model) return;
    if (res?.success) hideBar();
    else setBarStatus(res?.error || 'Could not fill that card', 'error');
  }

  function renderBar() {
    const model = barModel;
    if (!model) return;
    const { bar } = ensureUi();
    bar.textContent = '';

    const head = el('div', 'bar-head');
    const logo = el('span', 'logo');
    logo.append(icon());
    const close = el('button', 'x', '×');
    close.type = 'button';
    close.title = 'Close';
    close.setAttribute('aria-label', 'Close');
    head.append(logo, el('span', 'bar-title', model.title), close);
    bar.append(head);
    if (model.detail) bar.append(el('div', 'bar-detail', model.detail));

    if (model.type === 'offer') {
      close.addEventListener('click', (e) => {
        if (!e.isTrusted) return;
        offerDismissed = true;
        hideBar();
      });
      const list = el('div', 'bar-list');
      if (model.locked) {
        const unlock = el('button', 'item');
        unlock.type = 'button';
        unlock.append(el('span', 'name', 'Unlock vault'), el('span', 'sub', 'Opens MarkSyncr'));
        unlock.addEventListener('click', (e) => {
          if (!e.isTrusted) return;
          send('AUTOFILL_OPEN_UNLOCK').then((r) => {
            if (!r?.success) setBarStatus(r?.error || 'Click the MarkSyncr toolbar icon to unlock your vault');
          });
        });
        list.append(unlock);
      }
      for (const item of model.items) {
        const row = el('button', 'item');
        row.type = 'button';
        row.append(el('span', 'name', item.name));
        if (item.subtitle) row.append(el('span', 'sub', item.subtitle));
        row.addEventListener('click', (e) => {
          if (genuine(e)) pickOffered(item.id);
        });
        list.append(row);
      }
      bar.append(list, el('div', 'bar-status'));
    } else {
      const prompt = model.prompt;
      close.addEventListener('click', (e) => {
        if (e.isTrusted) answerPrompt('dismiss');
      });
      // More than one login this could be: ask which.
      if (prompt.choices.length > 1) {
        const select = el('select', 'bar-select');
        select.setAttribute('aria-label', 'Which login to update');
        for (const choice of prompt.choices) {
          const option = el('option', '', choice.label);
          option.value = choice.id;
          select.append(option);
        }
        bar.append(select);
      }
      const status = el('div', 'bar-status');
      if (prompt.locked) status.textContent = 'Your vault is locked. Unlock MarkSyncr to save this.';
      const actions = el('div', 'bar-actions');
      const primary = el('button', 'act primary', prompt.primary);
      primary.type = 'button';
      primary.addEventListener('click', (e) => {
        if (genuine(e)) answerPrompt('save');
      });
      actions.append(primary);
      if (prompt.mode === 'save') {
        const never = el('button', 'act', prompt.neverLabel);
        never.type = 'button';
        never.addEventListener('click', (e) => {
          if (genuine(e)) answerPrompt('never');
        });
        actions.append(never);
      }
      bar.append(status, actions);
    }

    bar.style.display = 'block';
    // A page that rebuilds its body takes our element with it; put it back.
    if (!barWatch) {
      barWatch = setInterval(() => {
        if (!barModel) return;
        if (!ui?.host.isConnected) ensureUi();
      }, 1500);
    }
  }

  function showPrompt(prompt) {
    if (!isTop || !prompt?.id || !Array.isArray(prompt.choices)) return;
    // The same question arrives again on every page of the tab until answered.
    if (barModel?.type === 'prompt' && barModel.prompt.id === prompt.id) return;
    clearTimeout(barTimer);
    barModel = { type: 'prompt', title: prompt.title, detail: prompt.detail, prompt };
    renderBar();
  }

  /** Show the card offer a small frame asked for. Returns whether it is on screen. */
  function showOffer(message) {
    if (!isTop) return false;
    if (barModel?.type === 'offer') return true;
    // A save question is showing, or the person closed the offer: the frame
    // that asked keeps its own button instead.
    if (offerDismissed || barModel) return false;
    const items = Array.isArray(message.items) ? message.items : [];
    if (!items.length && !message.locked) return false;
    barModel = {
      type: 'offer',
      title: message.locked ? 'MarkSyncr vault is locked' : 'Fill card with MarkSyncr',
      detail: '',
      items,
      locked: Boolean(message.locked),
    };
    renderBar();
    return true;
  }

  /** Ask the background what is pending for this tab. Top frame only. */
  function pageReady() {
    if (!isTop || !(prefs.askToSave || prefs.askToSaveCards)) return;
    send('AUTOFILL_PAGE_READY').then((res) => {
      if (!res?.success) return;
      watchSubmit = Boolean(res.watchSubmit);
      if (res.prompt) showPrompt(res.prompt);
    });
  }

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

  /** A name-and-address form, when nothing in one is focused. */
  function pageIdentityFields() {
    const active = document.activeElement;
    return (
      (active && findIdentityFields(active)) || findIdentityFields(null, { root: document })
    );
  }

  /** Fill a sign-in form as the page opens, for those who switched that on. */
  async function fillOnLoad() {
    if (!prefs.fillOnLoad || !isTop) return;
    const found = pageLoginFields();
    if (!found?.fields.password || found.fields.password.value) return;
    const res = await send('AUTOFILL_QUERY', { kind: 'login' });
    const best = (res?.items || []).find((item) => item.type === 'login');
    if (!best) return;
    const fill = await send('AUTOFILL_FILL', { kind: 'login', itemId: best.id });
    // The person may have started typing while this was being fetched.
    if (!fill?.success || found.fields.password.value) return;
    if (found.fields.username?.value) return;
    suppressUntil = Date.now() + 1500;
    fillLogin(found.fields, fill.login);
    filledScopes.add(scopeFor(found.field));
  }

  function pageCardFields() {
    const active = document.activeElement;
    return (
      (active && findCardFields(active)) ||
      findCardFields(null, { any: true, root: document })
    );
  }

  async function onTrigger(message) {
    if (message.kind === 'identity') {
      const fields = pageIdentityFields();
      if (!fields) return null;
      const res = await send('AUTOFILL_FILL', { kind: 'identity', itemId: message.itemId });
      if (!res?.success) return { success: false, error: res?.error || 'Could not fill that identity' };
      return { success: true, filled: fillWithIdentity(fields, res.identity) };
    }

    if (message.kind === 'card') {
      const fields = pageCardFields();
      if (!fields) return null;
      const direct = Boolean(
        directPick && directPick.itemId === message.itemId && Date.now() - directPick.at < 5000
      );
      if (direct) directPick = null;
      const res = await send('AUTOFILL_FILL', { kind: 'card', itemId: message.itemId, direct });
      if (!res?.success) return { success: false, error: res?.error || 'Could not fill that card' };
      suppressUntil = Date.now() + 1500;
      return { success: true, filled: fillCard(fields, res.card) };
    }

    const found = pageLoginFields();
    if (!found) return null;

    let itemId = message.itemId;
    if (!itemId) {
      // The shortcut: fill the only match, or show the menu to choose.
      const res = await send('AUTOFILL_QUERY', { kind: 'login' });
      const items = res?.items || [];
      if (res?.locked || items.length !== 1 || items[0].type !== 'login') {
        anchor = found.field;
        anchorKind = 'login';
        ensureUi();
        suppressUntil = Date.now() + 500;
        found.field.focus?.();
        await openMenu(res);
        return { success: false, error: res?.locked ? 'Vault is locked' : 'Choose a login' };
      }
      itemId = items[0].id;
    }

    const res = await send('AUTOFILL_FILL', { kind: 'login', itemId });
    if (!res?.success) return { success: false, error: res?.error || 'Could not fill that login' };
    suppressUntil = Date.now() + 1500;
    const filled = fillLogin(found.fields, res.login);
    filledScopes.add(scopeFor(found.field));
    return { success: true, filled };
  }

  ext.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message?.type) {
      case 'AUTOFILL_TOP_URL':
        if (!isTop) return false;
        sendResponse({ url: location.href });
        return false;
      case 'AUTOFILL_PROMPT':
        showPrompt(message.prompt);
        return false;
      case 'AUTOFILL_PROMPT_CLEAR':
        // The background took the question back (the form was submitted again
        // with what the vault already has).
        if (barModel?.type === 'prompt' && barModel.prompt.id === message.id) hideBar();
        return false;
      case 'AUTOFILL_WATCH_SUBMIT':
        if (isTop) watchSubmit = true;
        return false;
      case 'AUTOFILL_OFFER':
        sendResponse({ shown: showOffer(message) });
        return false;
      case 'AUTOFILL_TRIGGER':
        break;
      default:
        return false;
    }

    // Answer only from a frame that has something to fill; staying silent lets
    // the frame that does answer the popup.
    const formFor = { card: pageCardFields, identity: pageIdentityFields };
    const hasForm = (formFor[message.kind] || pageLoginFields)();
    if (!hasForm) return false;
    onTrigger(message)
      .then((res) => sendResponse(res || { success: false, error: 'Nothing to fill here' }))
      .catch((err) => sendResponse({ success: false, error: err?.message || 'Autofill failed' }));
    return true;
  });

  /* ------------------------------------------------------------- start */

  ext.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes[PREFS_KEY]) applyPrefs(changes[PREFS_KEY].newValue);
  });

  Promise.resolve(ext.storage?.local?.get(PREFS_KEY))
    .then((stored) => applyPrefs(stored?.[PREFS_KEY]))
    .catch(() => {})
    .then(() => {
      pageReady();
      if (isTop && prefs.badge) send('AUTOFILL_COUNT');
      fillOnLoad().catch(() => {});
      // A sign-in page usually focuses its first field before this script
      // runs, so that focus was never seen. Treat it as one now.
      const active = deepActiveElement();
      if (active) handleFocus(active).catch(() => {});
    });
  // A page restored from the back/forward cache did not load again.
  addEventListener('pageshow', (e) => {
    if (e.persisted) pageReady();
  });
})();
