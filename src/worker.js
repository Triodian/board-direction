// Cloudflare Worker entry point for the AI Board Direction app.
// Static files in /public (the app, /admin and /profile) are served by Cloudflare. Requests to /api/* come here.
// All the app logic is in lib/core (cloud-neutral); this file only connects it to Cloudflare:
//   identity → lib/identity/session.js (the /login page and sessions; Cloudflare Access guards /auth/email only)
//   storage  → lib/store/d1.js (Cloudflare D1)
//   email    → Cloudflare Email Service binding EMAIL, only when NOTIFY_SENDING is "on"
// The same handler runs on Node with SQLite (src/node.js, lib/platform/node.js): env is the platform (development plan ID.3);
// the APPETITE service binding becomes HTTPS with LINK_SECRET there (lib/platform/links.js).
import { whoIs, handleAuth, gate, markDemo, demoViewer, viewerRefusal } from '../lib/identity/session.js';
import { serviceLink, handleLink } from '../lib/platform/links.js';
import { statusForService } from './status.js';
import { d1Store } from '../lib/store/d1.js';
import { identityUsers, withIdentity } from '../lib/identity/people.js';
import { handle, boardDirections } from '../lib/core/api.js';
import { dueReminders, deliver } from '../lib/core/notify.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

/** Returns a function that emails one message, or null while sending is switched off. */
function emailSender(env) {
  if (env.NOTIFY_SENDING !== 'on' || !env.EMAIL || !env.NOTIFY_FROM) return null;
  return m => env.EMAIL.send({ to: m.to, from: { email: env.NOTIFY_FROM, name: 'AI Board Direction' }, subject: m.subject, text: m.text });
}
const siteUrl = (env, request) => env.SITE_URL || (request ? new URL(request.url).origin : 'https://board-direction.triodian.com');

/** The app's store. With the IDENTITY binding (the suite's shared identity database, plan task 1B.2) its users and their
 *  roles come from there, so a person is added once for the suite; everything else stays in this app's own database. */
const APP_ID = 'board-direction';
const storeFor = env => withIdentity(d1Store(env.DB), env.IDENTITY ? identityUsers(env.IDENTITY, APP_ID, env.DB) : null);

/** The recorded board directions for another Triodian app over a service binding (src/service.js; plan task 3.4).
 *  Read from this app's own database only: the directions are engagement data, not identity. */
export async function directionsForService(env) {
  if (!env.DB) return { status: 503, body: { error: 'The database is not connected to the Board Direction app yet.' } };
  try { return await boardDirections(d1Store(env.DB)); }
  catch (e) { console.error(e); return { status: 500, body: { error: 'The Board Direction app hit an error reading the board directions.' } }; }
}

/** Reads the board view from the AI Risk Appetite app (task 3.6), through the APPETITE service binding to its
 *  AppetiteService entrypoint. Null when this site has no binding: B9 then says the link is not set up. */
function boardViewReader(env) {
  const link = serviceLink(env, 'APPETITE', ['boardView', 'evidence']);
  if (!link || typeof link.boardView !== 'function') return null;
  return async () => {
    let r;
    try { r = await link.boardView(); }
    catch (e) { console.error(e); return { status: 503, error: 'The Risk Appetite app could not be reached through the APPETITE service binding. Check that the binding names the Risk Appetite Worker deployed in this account.' }; }
    return r && r.status === 200 ? r.body : { status: (r && r.status) || 502, error: (r && r.body && r.body.error) || 'The Risk Appetite app gave no answer.' };
  };
}

/** Reads the artefacts for the APRA letter evidence index (task R.2) through the APPETITE binding: the AI Risk Appetite
 *  app answers with its own and, over its ASSESSMENT binding, the AI Use Assessment's. Null when there is no binding. */
function evidenceReader(env) {
  const link = serviceLink(env, 'APPETITE', ['boardView', 'evidence']);
  if (!link) return null;
  return async () => {
    let r;
    try { r = await link.evidence(); }
    catch (e) { console.error(e); return { status: 503, error: 'The Risk Appetite app could not be reached through the APPETITE service binding, or its version does not list artefacts yet.' }; }
    return r && r.status === 200 ? r.body : { status: (r && r.status) || 502, error: (r && r.body && r.body.error) || 'The Risk Appetite app gave no answer.' };
  };
}

/** The commit this Worker was deployed from (APP_COMMIT, set by the gated workflow's deploy step), on every response
 *  as X-Triodian-Release and at /api/version, so a test can attest the deployed revision rather than infer it
 *  (penetration retest 16 Nov 2026: "live authentication results alone do not establish that the fixes are deployed";
 *  development plan P.14). The repositories are public, so the commit is not a secret. */
export const release = env => String((env && env.APP_COMMIT) || '').trim() || 'unknown';
const withRelease = (res, env) => { try { const r = new Response(res.body, res); r.headers.set('X-Triodian-Release', release(env)); return r; } catch (e) { return res; } };

/** What the other apps may read from this one over a link (the service entrypoints in src/service.js and
 *  src/status-service.js on Cloudflare; /api/link/<method> with LINK_SECRET elsewhere, lib/platform/links.js). */
export const LINK_METHODS = { directions: directionsForService, status: async env => ({ status: 200, body: await statusForService(env) }) };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/version' && request.method === 'GET') return withRelease(json({ app: APP_ID, commit: release(env), site: env.SITE_LABEL || '' }), env);
    return withRelease(await this.app(request, env, ctx), env);
  },
  async app(request, env, ctx) {
    const url = new URL(request.url);
    // Sign-in: /login (a static page), /auth/* (lib/identity/session.js). Pages need a session; assets do not.
    if (url.pathname.startsWith('/auth/')) return (await handleAuth(request, env)) || new Response('Not found', { status: 404 });
    if (!url.pathname.startsWith('/api/')) return (await gate(request, env)) || markDemo(await env.ASSETS.fetch(request), env);

    // Another app of the suite, over HTTPS with the deployment's LINK_SECRET (only where there are no service bindings).
    const link = await handleLink(request, env, LINK_METHODS);
    if (link) return link;

    const who = await whoIs(request, env);
    if (!who.email) return json({ error: who.error }, who.status || 401);
    // The open demo is view-only: a viewer changes nothing, sees no administration and causes no email.
    const refused = await viewerRefusal(request, env);
    if (refused) return refused;
    const viewer = await demoViewer(request, env);
    if (!env.DB) return json({ error: 'The database is not connected to this site yet.' }, 503);

    try {
      const r = await handle({
        method: request.method, path: url.pathname, email: who.email, text: () => request.text(),
        firstAdmins: String(env.FIRST_ADMINS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean),
        site: env.SITE_LABEL || '', defaults: { jurisdiction: String(env.DEFAULT_JURISDICTION || 'AU').toUpperCase(), sector: env.DEFAULT_SECTOR || '' }, origin: siteUrl(env, request), sender: viewer ? null : emailSender(env), defer: p => ctx.waitUntil(p), readBoardView: boardViewReader(env), readEvidence: evidenceReader(env),
      }, storeFor(env));
      return json(r.body, r.status);
    } catch (e) {
      console.error(e);
      return json({ error: 'The server hit an error. Try again.' }, 500);
    }
  },

  // Daily: remind the GC about questions open for five days or more.
  async scheduled(event, env, ctx) {
    if (!env.DB) return;
    const store = storeFor(env);
    ctx.waitUntil((async () => {
      await store.init();
      const e = await store.getEngagement(); if (!e) return;
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: env.REMINDER_TZ || 'Australia/Brisbane' }).format(new Date());
      await deliver(dueReminders(e.data, await store.listUsers(), today, siteUrl(env)), store, emailSender(env), new Date().toISOString());
    })());
  },
};
