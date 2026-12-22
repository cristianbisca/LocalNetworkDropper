'use strict';

/**
 * express-sso.js — reusable OIDC SSO middleware for BSK homelab apps (authentik).
 *
 * Canonical repo: bsk-sso-middleware (private). Apps VENDOR a copy as
 * `lib/express-sso.js`. DO NOT edit vendored copies locally — update by
 * re-copying from the canonical repo and keeping the version stamp below.
 *
 * Version: 1.1.0 (2026-12-22)
 *
 * Provides:
 *  - OIDC authorization-code flow against an authentik provider
 *    (PKCE S256 + one-time state + nonce validation)
 *  - Opaque in-app session tokens (server-side Map, TTL — apps keep their
 *    existing header/WS token contracts; sessions are lost on app restart)
 *  - Express router: GET /login, GET /callback, GET /status (public);
 *    GET /session, POST /logout (protected by the middleware itself).
 *    /status also returns `logoutUrl` — the IdP end-session endpoint. After
 *    POST /logout, navigating the browser there ends the SSO session too
 *    (full logout → next login anywhere re-runs the auth flow incl. MFA).
 *    Requires the IdP provider's invalidation flow to contain a User Logout
 *    stage (authentik: `default-invalidation-flow`); harmless without it
 *    (the IdP session survives = app-local logout).
 *  - `authenticate` middleware: token header -> req.user / req.ssoToken,
 *    else 401 { error, loginUrl }
 *  - Fail-soft config: missing env -> server keeps running, SSO routes 503
 *
 * Peer dependencies (resolved from the host app's node_modules):
 *  - express (the app's own)
 *  - openid-client@^5  ← PIN MAJOR 5. v6+ was rewritten on oauth4webapi and
 *    REMOVED the classic API used here (Issuer.discover / client.callback /
 *    generators / tokenSet.claims()).
 *
 * Host app requirements:
 *  - `app.set('trust proxy', 1)` when behind a reverse proxy (redirect-URI derivation)
 *  - register public routes (e.g. /api/health) BEFORE mounting `authenticate`
 *
 * Result contract (browser side):
 *  - success: redirect to `<rootPath>#sso_token=<opaque token>`
 *  - failure: redirect to `<rootPath>#sso_error=<message>`
 */

const crypto = require('crypto');
const express = require('express');
const { Issuer, generators } = require('openid-client');

const DEFAULTS = {
  scopes: 'openid profile email',
  sessionTtlMs: 24 * 60 * 60 * 1000, // 24 h
  stateTtlMs: 10 * 60 * 1000,        // 10 min
  tokenHeader: 'X-SSO-Token',
  subPaths: {
    login: '/login',
    callback: '/callback',
    status: '/status',
    logout: '/logout',
    session: '/session',
  },
  rootPath: '/', // browser lands here after login/error; result rides in the fragment
  successFragment: 'sso_token',
  errorFragment: 'sso_error',
  redirectUris: [], // allowed redirect URIs; enforced when non-empty
  onLogin: null,    // (user) => void, called after the session is created
  log: (m) => console.log('[express-sso]', m),
  logError: (m) => console.error('[express-sso]', m),
};

function createSso(options = {}) {
  const opts = { ...DEFAULTS, ...options, subPaths: { ...DEFAULTS.subPaths, ...(options.subPaths || {}) } };
  const { issuerUrl, clientId, clientSecret } = opts;
  const configured = Boolean(issuerUrl && clientId && clientSecret);

  if (!configured) {
    opts.logError('NOT CONFIGURED — set issuerUrl / clientId / clientSecret (env OIDC_ISSUER_URL / OIDC_CLIENT_ID / OIDC_CLIENT_SECRET). All SSO routes will answer 503 until then.');
  }

  // ─── Lazy OIDC discovery (retried on every request until it succeeds) ──────
  let clientPromise = null;
  function getClient() {
    if (!configured) return Promise.reject(Object.assign(new Error('SSO not configured'), { status: 503 }));
    if (!clientPromise) {
      clientPromise = Issuer.discover(issuerUrl).then((issuer) => {
        const client = new issuer.Client({
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uris: opts.redirectUris,
          response_types: ['code'],
        });
        opts.log(`discovered issuer: ${issuer.issuer}`);
        return client;
      }).catch((err) => {
        clientPromise = null; // allow retry on the next request
        throw err;
      });
    }
    return clientPromise;
  }

  // ─── Sessions: opaque token -> { expiresAt, user } ──────────────────────────
  const sessions = new Map();

  function createSession(user) {
    if (sessions.size > 1000) {
      const now = Date.now();
      for (const [t, s] of sessions) {
        if (s.expiresAt < now) sessions.delete(t);
      }
    }
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { expiresAt: Date.now() + opts.sessionTtlMs, user });
    return token;
  }

  function getSession(token) {
    if (!token) return null;
    const s = sessions.get(token);
    if (!s) return null;
    if (Date.now() > s.expiresAt) {
      sessions.delete(token);
      return null;
    }
    return s;
  }

  function destroySession(token) {
    if (token) sessions.delete(token);
  }

  // ─── Login states: PKCE verifier + nonce, one-time, TTL-bound ───────────────
  const loginStates = new Map();

  function cleanupStates() {
    const now = Date.now();
    for (const [st, v] of loginStates) {
      if (now - v.createdAt > opts.stateTtlMs) loginStates.delete(st);
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────
  const tokenHeaderLower = opts.tokenHeader.toLowerCase();

  function getBearerToken(req) {
    return req.headers[tokenHeaderLower] || null;
  }

  function redirectUriFor(req) {
    const uri = `${req.protocol}://${req.get('host')}${req.baseUrl || ''}${opts.subPaths.callback}`;
    if (opts.redirectUris.length && !opts.redirectUris.includes(uri)) {
      throw Object.assign(new Error(`redirect_uri not in allowlist: ${uri}`), { status: 400 });
    }
    return uri;
  }

  function loginUrl(req) {
    return `${req.protocol}://${req.get('host')}${req.baseUrl || ''}${opts.subPaths.login}`;
  }

  // OIDC RP-initiated logout endpoint (per-app; authentik: <issuer>/end-session/).
  // Public navigation target for "sign out": after the app destroys its own
  // session, the browser goes here so the IdP session ends too — when the
  // provider's invalidation flow contains a User Logout stage.
  function endSessionUrl() {
    return String(issuerUrl).replace(/\/+$/, '') + '/end-session/';
  }

  function failRedirect(res, message) {
    res.redirect(`${opts.rootPath}#${opts.errorFragment}=${encodeURIComponent(String(message).slice(0, 200))}`);
  }

  // ─── Middleware ──────────────────────────────────────────────────────────────
  function authenticate(req, res, next) {
    const token = getBearerToken(req);
    const session = getSession(token);
    if (session) {
      req.user = session.user;
      req.ssoToken = token;
      return next();
    }
    res.status(401).json({ error: 'Authentication required', loginUrl: loginUrl(req) });
  }

  // ─── Router ──────────────────────────────────────────────────────────────────
  const router = express.Router();

  // Public: start the SSO login
  router.get(opts.subPaths.login, async (req, res) => {
    try {
      const client = await getClient();
      const state = generators.state();
      const codeVerifier = generators.codeVerifier();
      const nonce = generators.nonce();
      loginStates.set(state, { verifier: codeVerifier, nonce, createdAt: Date.now() });
      cleanupStates();

      const url = client.authorizationUrl({
        scope: opts.scopes,
        redirect_uri: redirectUriFor(req),
        state,
        nonce,
        code_challenge: generators.codeChallenge(codeVerifier),
        code_challenge_method: 'S256',
      });
      res.redirect(url);
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ error: err.message });
      if (err.status === 503) return res.status(503).json({ error: err.message });
      opts.logError(`login failed: ${err.message}`);
      res.status(503).json({ error: 'SSO provider unreachable' });
    }
  });

  // Public: OIDC callback
  router.get(opts.subPaths.callback, async (req, res) => {
    const q = req.query;
    if (q.error) {
      return failRedirect(res, `${q.error}${q.error_description ? ': ' + q.error_description : ''}`);
    }
    if (!q.code || !q.state) {
      return failRedirect(res, 'missing code/state in callback');
    }

    const st = loginStates.get(q.state);
    loginStates.delete(q.state); // one-time, regardless of outcome
    if (!st || Date.now() - st.createdAt > opts.stateTtlMs) {
      return failRedirect(res, 'invalid or expired login state - please retry');
    }

    try {
      const client = await getClient();
      const redirectUri = redirectUriFor(req);
      const params = client.callbackParams(req);
      const tokenSet = await client.callback(redirectUri, params, {
        state: q.state,
        nonce: st.nonce,
        code_verifier: st.verifier,
      });
      const claims = tokenSet.claims();

      // userinfo is best-effort — validated id_token claims are usually enough
      let userinfo = null;
      try {
        userinfo = await client.userinfo(tokenSet.access_token);
      } catch (e) { /* non-fatal */ }

      const user = {
        sub: claims.sub,
        username: (userinfo && (userinfo.preferred_username || userinfo.email)) || claims.preferred_username || claims.email || claims.sub,
        name: (userinfo && userinfo.name) || claims.name || '',
        email: (userinfo && userinfo.email) || claims.email || '',
      };

      const token = createSession(user);
      if (typeof opts.onLogin === 'function') {
        try { opts.onLogin(user); } catch (e) { /* ignore */ }
      }
      opts.log(`login ok: ${user.username}`);
      res.redirect(`${opts.rootPath}#${opts.successFragment}=${token}`);
    } catch (err) {
      opts.logError(`callback failed: ${err.message}`);
      failRedirect(res, err.status === 503 ? 'SSO provider unreachable' : `SSO login failed: ${err.message}`);
    }
  });

  // Public: status probe for the frontend
  router.get(opts.subPaths.status, (req, res) => {
    res.json({
      authRequired: true,
      sso: true,
      configured,
      loginUrl: loginUrl(req),
      // IdP end-session URL for full SSO logout (null when unconfigured)
      logoutUrl: configured ? endSessionUrl() : null,
    });
  });

  // Protected: session info (frontend token validation)
  router.get(opts.subPaths.session, authenticate, (req, res) => {
    res.json({ user: req.user });
  });

  // Protected: logout (invalidates the session token)
  router.post(opts.subPaths.logout, authenticate, (req, res) => {
    destroySession(req.ssoToken);
    res.json({ success: true });
  });

  return {
    router,
    authenticate,
    createSession,
    getSession,
    destroySession,
    get configured() { return configured; },
  };
}

module.exports = { createSso };
