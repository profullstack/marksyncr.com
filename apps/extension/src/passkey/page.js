/**
 * Passkeys: the half that runs in the page itself.
 *
 * Runs in the page's own world, before its scripts, because that is the only
 * place `navigator.credentials` can be stood in for. It holds nothing worth
 * stealing and is trusted with nothing: it turns a request into plain data,
 * hands it to the content script (./bridge.js), and turns the answer back into
 * the objects a site expects. Which site is asking, and whether to answer, is
 * decided in the background from what the browser reports.
 *
 * Whenever the answer is "not ours", the browser's own function is called with
 * the page's own arguments, so everything else keeps working: security keys,
 * phones, and other password managers.
 *
 * Classic script, no imports (scripts/build.js checks this).
 */
(() => {
  const container = globalThis.navigator?.credentials;
  if (!container || !globalThis.isSecureContext || globalThis.top === undefined) return;
  const nativeCreate = container.create?.bind(container);
  const nativeGet = container.get?.bind(container);
  if (!nativeCreate || !nativeGet) return;

  const ASK = 'marksyncr-passkey-ask';
  const REPLY = 'marksyncr-passkey-reply';
  /* Kept now, because a page may replace them later. */
  const { Promise, Uint8Array, ArrayBuffer, DOMException, CustomEvent, JSON, Object } = globalThis;
  const listen = globalThis.document.addEventListener.bind(globalThis.document);
  const tell = globalThis.document.dispatchEvent.bind(globalThis.document);
  const waiting = new Map();
  let next = 1;

  const encode = (source) => {
    const bytes = ArrayBuffer.isView(source)
      ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
      : new Uint8Array(source);
    let text = '';
    for (const byte of bytes) text += String.fromCharCode(byte);
    return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const decode = (text) => {
    const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (char) => char.charCodeAt(0)).buffer;
  };

  listen(REPLY, (event) => {
    let reply;
    try {
      reply = JSON.parse(event.detail);
    } catch {
      return;
    }
    const resolve = waiting.get(reply.id);
    if (!resolve) return;
    waiting.delete(reply.id);
    resolve(reply.answer || { fallback: true });
  });

  /** Ask the extension. Resolves with its answer; `fallback` when it has none. */
  function ask(kind, payload, signal) {
    const id = next++;
    return new Promise((resolve) => {
      waiting.set(id, resolve);
      signal?.addEventListener('abort', () => {
        if (waiting.delete(id)) tell(new CustomEvent(ASK, { detail: JSON.stringify({ id, kind: 'cancel' }) }));
        resolve({ aborted: true });
      });
      tell(new CustomEvent(ASK, { detail: JSON.stringify({ id, kind, payload }) }));
    });
  }

  const define = (target, values) => {
    for (const [name, value] of Object.entries(values)) {
      Object.defineProperty(target, name, { value, enumerable: true, configurable: true });
    }
    return target;
  };
  const shaped = (type) => Object.create(globalThis[type]?.prototype || Object.prototype);

  function credential(answer, response, extensions, json) {
    return define(shaped('PublicKeyCredential'), {
      id: answer.credentialId,
      rawId: decode(answer.credentialId),
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response,
      getClientExtensionResults: () => extensions,
      toJSON: () => ({
        id: answer.credentialId,
        rawId: answer.credentialId,
        type: 'public-key',
        authenticatorAttachment: 'platform',
        clientExtensionResults: extensions,
        response: json,
      }),
    });
  }

  function registration(answer, wantsProps) {
    const authenticatorData = decode(answer.authenticatorData);
    const publicKey = decode(answer.publicKey);
    const response = define(shaped('AuthenticatorAttestationResponse'), {
      clientDataJSON: decode(answer.clientDataJSON),
      attestationObject: decode(answer.attestationObject),
      getAuthenticatorData: () => authenticatorData,
      getPublicKey: () => publicKey,
      getPublicKeyAlgorithm: () => answer.publicKeyAlgorithm,
      getTransports: () => [...answer.transports],
    });
    const { credentialId: _id, ...json } = answer;
    return credential(answer, response, wantsProps ? { credProps: { rk: true } } : {}, json);
  }

  function assertion(answer) {
    const response = define(shaped('AuthenticatorAssertionResponse'), {
      clientDataJSON: decode(answer.clientDataJSON),
      authenticatorData: decode(answer.authenticatorData),
      signature: decode(answer.signature),
      userHandle: answer.userHandle ? decode(answer.userHandle) : null,
    });
    const { credentialId: _id, ...json } = answer;
    return credential(answer, response, {}, json);
  }

  const failure = ({ name, message }) => new DOMException(message, name);
  const reasonOf = (signal) => signal?.reason ?? new DOMException('Aborted', 'AbortError');
  const idsOf = (list) => [...(list || [])].map((entry) => encode(entry.id));

  async function create(options) {
    const request = options?.publicKey;
    if (!request) return nativeCreate(options);
    if (options.signal?.aborted) throw reasonOf(options.signal);
    let payload;
    try {
      payload = {
        challenge: encode(request.challenge),
        rpId: request.rp?.id,
        rpName: request.rp?.name,
        userHandle: encode(request.user.id),
        userName: request.user.name,
        userDisplayName: request.user.displayName,
        algorithms: [...(request.pubKeyCredParams || [])].map((param) => param.alg),
        exclude: idsOf(request.excludeCredentials),
        attachment: request.authenticatorSelection?.authenticatorAttachment,
        timeout: request.timeout,
      };
    } catch {
      // Malformed: let the browser say what is wrong with it.
      return nativeCreate(options);
    }
    const answer = await ask('create', payload, options.signal);
    if (answer.aborted) throw reasonOf(options.signal);
    if (answer.error) throw failure(answer.error);
    if (!answer.response) return nativeCreate(options);
    return registration(answer.response, Boolean(request.extensions?.credProps));
  }

  async function get(options) {
    const request = options?.publicKey;
    if (!request) return nativeGet(options);
    if (options.signal?.aborted) throw reasonOf(options.signal);
    let payload;
    try {
      payload = {
        challenge: encode(request.challenge),
        rpId: request.rpId,
        allow: idsOf(request.allowCredentials),
        timeout: request.timeout,
      };
    } catch {
      return nativeGet(options);
    }
    if (options.mediation === 'conditional') return conditionalGet(options, payload);
    const answer = await ask('get', payload, options.signal);
    if (answer.aborted) throw reasonOf(options.signal);
    if (answer.error) throw failure(answer.error);
    if (!answer.response) return nativeGet(options);
    return assertion(answer.response);
  }

  /**
   * A request left open while the person looks at the sign-in form. Ours is
   * offered in the field menu, the browser's in its own, and whichever they
   * use first wins; the other is withdrawn.
   */
  async function conditionalGet(options, payload) {
    const other = new AbortController();
    options.signal?.addEventListener('abort', () => other.abort(options.signal.reason));
    const native = (async () => {
      if (!(await nativeConditional())) return new Promise(() => {});
      return nativeGet({ ...options, signal: other.signal });
    })();
    // Withdrawing it below rejects it, with nobody left to hear.
    native.catch(() => {});
    const ours = ask('offer', payload, options.signal).then((answer) => {
      if (answer.aborted) throw reasonOf(options.signal);
      if (!answer.response) return native;
      other.abort();
      return assertion(answer.response);
    });
    return Promise.race([ours, native]);
  }

  const PKC = globalThis.PublicKeyCredential;
  const nativeConditional = (() => {
    const original = PKC?.isConditionalMediationAvailable?.bind(PKC);
    return async () => {
      try {
        return original ? await original() : false;
      } catch {
        return false;
      }
    };
  })();

  container.create = { create }.create;
  container.get = { get }.get;

  // A site only offers passkeys where it is told they can be kept. Say yes when
  // this browser has a vault to keep them in, and the browser's answer when not.
  if (PKC) {
    const either = (name, original) => {
      const answer = async () => {
        if (original && (await original().catch(() => false))) return true;
        return Boolean((await ask('available')).available);
      };
      Object.defineProperty(PKC, name, { value: answer, configurable: true, writable: true });
    };
    either(
      'isUserVerifyingPlatformAuthenticatorAvailable',
      PKC.isUserVerifyingPlatformAuthenticatorAvailable?.bind(PKC)
    );
    either('isConditionalMediationAvailable', nativeConditional);
  }
})();
