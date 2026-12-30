/**
 * Passkeys: between the page half (./page.js) and the background.
 *
 * Runs in the content-script world. It adds nothing to a request and trusts
 * nothing in it; the background takes the site from the browser. Each request
 * gets a port of its own, so the page leaving, or giving up, is seen at once.
 *
 * Classic script, no imports (scripts/build.js checks this).
 */
(() => {
  const ext = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
  if (!ext?.runtime?.id || globalThis.__marksyncrPasskeys) return;
  globalThis.__marksyncrPasskeys = true;

  const ASK = 'marksyncr-passkey-ask';
  const REPLY = 'marksyncr-passkey-reply';
  /** Keeps the background awake while a person is deciding. */
  const HEARTBEAT_MS = 20_000;
  const KINDS = new Set(['create', 'get', 'offer']);
  const ports = new Map();

  function reply(id, answer) {
    document.dispatchEvent(new CustomEvent(REPLY, { detail: JSON.stringify({ id, answer }) }));
  }

  function end(id) {
    const open = ports.get(id);
    if (!open) return;
    ports.delete(id);
    clearInterval(open.beat);
    open.port.disconnect();
  }

  document.addEventListener(ASK, (event) => {
    let message;
    try {
      message = JSON.parse(event.detail);
    } catch {
      return;
    }
    const { id, kind, payload } = message;
    if (kind === 'cancel') {
      end(id);
      return;
    }
    if (kind === 'available') {
      Promise.resolve()
        .then(() => ext.runtime.sendMessage({ type: 'PASSKEY_AVAILABLE' }))
        .then((res) => reply(id, { available: Boolean(res?.available) }))
        .catch(() => reply(id, { available: false }));
      return;
    }
    if (!KINDS.has(kind)) return;
    try {
      const port = ext.runtime.connect({ name: 'marksyncr-passkey' });
      const beat = setInterval(() => port.postMessage({ kind: 'beat' }), HEARTBEAT_MS);
      ports.set(id, { port, beat });
      port.onMessage.addListener((answer) => {
        end(id);
        reply(id, answer);
      });
      port.onDisconnect.addListener(() => {
        // The background stopped without answering: let the browser take over.
        if (!ports.has(id)) return;
        clearInterval(beat);
        ports.delete(id);
        reply(id, { fallback: true });
      });
      port.postMessage({ kind, payload });
    } catch {
      // The extension was updated or removed under this page.
      reply(id, { fallback: true });
    }
  });
})();
