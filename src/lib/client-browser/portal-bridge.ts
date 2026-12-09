/**
 * The bridge for Discord's developer portal (discord.com/developers), a
 * separate web app Vencord does not patch. Evaluated in the portal's page, it
 * takes the portal's own module loader from its rspack chunk array, finds the
 * portal's HTTP module by its code, and sends requests through it, so they
 * carry the portal's own headers (X-Track, not the main app's
 * X-Super-Properties) and the portal's captcha and two-factor modals handle any
 * challenge. A per-request `interceptResponse` (which the HTTP module consults
 * before its global one, and which declines to handle anything) reports such a
 * prompt so the request can answer early. It never reads or returns the token
 * beyond asking the portal's own token store whether one is set.
 *
 * Plain JavaScript in a string: it runs in a foreign page and must reference
 * nothing of ours. Installing it again is a no-op.
 */
const PORTAL_KEY = 'Symbol.for("discord-mcp.portal")';

const install = `(() => {
  const KEY = ${PORTAL_KEY};
  if (globalThis[KEY] !== undefined) return { ready: true, loggedIn: globalThis[KEY].loggedIn() };
  const chunks = globalThis.rspackChunkdiscord_developers;
  if (!Array.isArray(chunks)) return { ready: false, loggedIn: false };
  let load = null;
  chunks.push([["discord-mcp-portal-bridge"], {}, (runtime) => { load = runtime; }]);
  if (load === null || typeof load.m !== "object" || load.m === null) return { ready: false, loggedIn: false };
  /** The first module, among those whose code mentions every marker, with an export matching the test. */
  const findExport = (markers, test) => {
    for (const id of Object.keys(load.m)) {
      const source = String(load.m[id]);
      if (!markers.every((marker) => source.includes(marker))) continue;
      let exported;
      try { exported = load(id); } catch { continue; }
      if (test(exported)) return exported;
      for (const value of Object.values(exported ?? {})) if (test(value)) return value;
    }
    return null;
  };
  const METHODS = { GET: "get", POST: "post", PATCH: "patch", PUT: "put", DELETE: "del" };
  const http = findExport(["oldFormErrors", "interceptResponse"], (value) => value !== null && typeof value === "object" && Object.values(METHODS).every((name) => typeof value[name] === "function"));
  // The portal deletes window.localStorage once it has read the token, so ask its own token store.
  const auth = findExport(["encryptAndStoreTokens"], (value) => value !== null && typeof value === "object" && typeof value.getToken === "function");
  if (http === null || auth === null) return { ready: false, loggedIn: false };
  const loggedIn = () => { try { return Boolean(auth.getToken()); } catch { return false; } };
  const HOLD_MS = 15 * 60 * 1000;
  const open = new Map();
  let next = 0;
  const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
  const queryObject = (query) => {
    const result = {};
    for (const [key, value] of new URLSearchParams(query)) {
      const existing = result[key];
      result[key] = existing === undefined ? value : [].concat(existing, value);
    }
    return result;
  };
  const request = async (args) => {
    if (!isRecord(args) || typeof args.path !== "string" || !args.path.startsWith("/") || !Object.hasOwn(METHODS, args.method))
      throw new Error("The request arguments are invalid.");
    if (args.body !== null && !isRecord(args.body)) throw new Error("The request body must be an object.");
    let prompt = () => {};
    const prompted = new Promise((resolve) => { prompt = resolve; });
    const sent = http[METHODS[args.method]]({
      url: args.path,
      oldFormErrors: true,
      ...(typeof args.query === "string" ? { query: queryObject(args.query) } : {}),
      ...(isRecord(args.headers) ? { headers: args.headers } : {}),
      ...(args.body === null ? {} : { body: args.body }),
      interceptResponse: (response) => {
        const body = response?.body;
        if (response?.statusCode === 400 && body?.captcha_key) prompt("captcha");
        else if (response?.statusCode === 401 && body?.code === 60003 && body?.mfa) prompt("mfa");
        return false;
      },
    }).then(
      (response) => ({ kind: "response", status: response.status, body: response.body ?? null }),
      (failure) => (typeof failure?.status === "number" && failure.status > 0 ? { kind: "response", status: failure.status, body: failure.body ?? null } : { kind: "unreachable" }),
    );
    return Promise.race([
      sent.then((value) => ({ value })),
      prompted.then((verification) => {
        const id = next++;
        open.set(id, verification);
        sent.finally(() => open.delete(id));
        return { value: { kind: "verification", verification }, holdMs: HOLD_MS };
      }),
    ]);
  };
  const call = async (name, args) => {
    try {
      if (name === "prompts") return JSON.stringify({ ok: true, value: { open: [...open.values()] } });
      if (name !== "request") return JSON.stringify({ ok: false, error: "Unknown discord-mcp portal tool " + JSON.stringify(name) + "." });
      const answer = await request(args);
      return JSON.stringify(answer.holdMs === undefined ? { ok: true, value: answer.value } : { ok: true, value: answer.value, holdMs: answer.holdMs });
    } catch (error) {
      return JSON.stringify({ ok: false, error: "The developer portal could not run the request: " + (error instanceof Error ? error.message : String(error)) });
    }
  };
  Object.defineProperty(globalThis, KEY, { value: Object.freeze({ call, loggedIn }), configurable: true });
  return { ready: true, loggedIn: loggedIn() };
})()`;

/** An expression calling the installed portal bridge, or null when it is not installed. */
const callExpression = (tool: string, args: unknown) =>
  `(async () => { const bridge = globalThis[${PORTAL_KEY}]; return bridge === undefined ? null : await bridge.call(${JSON.stringify(tool)}, ${JSON.stringify(args)}); })()`;

export const PortalBridge = { url: "https://discord.com/developers/applications", install, callExpression } as const;
