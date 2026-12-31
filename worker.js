// Pollitos Awards on Cloudflare: the page is in the site folder; this file answers /api and keeps the IGDB key private.
// Add three SECRETS in Cloudflare: TWITCH_ID, TWITCH_SECRET and OWNER_CODE (the code for "Open orders"). Never write them in this file.
import { DurableObject } from 'cloudflare:workers';
const HIDE = new Set([1, 2, 5, 6, 7, 12, 13, 14]); // DLC, expansions, mods, episodes, seasons, forks, packs, updates
let token = null, asking = null, last = 0;
const found = new Map(); // recent searches, so repeats do not use IGDB again
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getToken(env) {
  if (token && token.until > Date.now()) return token.value;
  asking ||= (async () => {
    const r = await fetch('https://id.twitch.tv/oauth2/token', { method: 'POST', body: new URLSearchParams({ client_id: env.TWITCH_ID, client_secret: env.TWITCH_SECRET, grant_type: 'client_credentials' }) });
    if (!r.ok) throw new Error('Twitch refused the key. Check TWITCH_ID and TWITCH_SECRET.');
    const j = await r.json(); token = { value: j.access_token, until: Date.now() + (j.expires_in - 3600) * 1000 };
  })().finally(() => asking = null);
  await asking; return token.value;
}
async function igdb(env, body) {
  for (let i = 0; i < 3; i++) {
    const wait = Math.max(0, last + 260 - Date.now()); last = Date.now() + wait; if (wait) await sleep(wait); // IGDB allows 4 per second
    const r = await fetch('https://api.igdb.com/v4/games', { method: 'POST', headers: { 'Client-ID': env.TWITCH_ID, Authorization: 'Bearer ' + await getToken(env), Accept: 'application/json' }, body });
    if (r.ok) return r.json();
    if (r.status === 401) token = null; else if (r.status === 429) await sleep(600); else throw Object.assign(new Error('IGDB answered with error ' + r.status), { status: r.status });
  }
  throw new Error('IGDB is busy. Try again.');
}
async function search(env, q) {
  const key = q.toLowerCase(); if (found.has(key)) return found.get(key);
  const ask = extra => igdb(env, `search "${q}"; fields name,first_release_date,game_type,cover.image_id${extra}; where cover != null & version_parent = null; limit 40;`);
  const all = await ask(',total_rating_count').catch(e => { if (e.status === 400) return ask(''); throw e; }); // 400 = IGDB changed that field
  const score = g => (g.total_rating_count || 0) - (g.game_type === 3 ? 1e6 : 0); // most rated first, bundles last
  all.sort((a, b) => score(b) - score(a));
  const games = all.filter(g => g.cover?.image_id && !HIDE.has(g.game_type));
  const list = (games.length ? games : all.filter(g => g.cover?.image_id)).slice(0, 40).map(g => ({ title: g.name, year: g.first_release_date ? new Date(g.first_release_date * 1000).getUTCFullYear() : null, cover: g.cover.image_id }));
  found.set(key, list); if (found.size > 300) found.delete(found.keys().next().value);
  return list;
}
// Remembers the background color for everyone, and who typed a wrong code: 5 mistakes = wait 15 minutes.
const BLUE = '#7db6ef', TRIES = 5, WAIT = 15 * 60 * 1000;
const digest = async s => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
export class Settings extends DurableObject {
  async color() { return await this.ctx.storage.get('color') || BLUE; }
  async order(who, code, color) {
    const db = this.ctx.storage, key = 'wrong:' + who, [a, b] = await Promise.all([digest(code), digest(this.env.OWNER_CODE)]);
    return this.ctx.blockConcurrencyWhile(async () => {
      let wrong = await db.get(key); if (wrong && wrong.until < Date.now()) wrong = null;
      if (wrong?.n >= TRIES) return { status: 429, error: 'Too many tries. Wait 15 minutes.' };
      if (a.reduce((d, v, i) => d | v ^ b[i], 0)) {
        for (const [k, v] of await db.list({ prefix: 'wrong:' })) if (v.until < Date.now()) await db.delete(k);
        await db.put(key, { n: (wrong?.n || 0) + 1, until: Date.now() + WAIT }); return { status: 401, error: 'Wrong code.' };
      }
      if (wrong) await db.delete(key);
      if (color) await db.put('color', color);
      return { status: 200, color: await this.color() };
    });
  }
}
async function colorApi(req, env, json) {
  const settings = env.SETTINGS.get(env.SETTINGS.idFromName('main'));
  if (req.method === 'GET') return json({ color: await settings.color() });
  if (!env.OWNER_CODE) return json({ error: 'Not ready: add the secret OWNER_CODE in Cloudflare.' }, 503);
  const j = await req.json().catch(() => null);
  if (typeof j?.code !== 'string' || j.code.length > 100 || j.color !== undefined && !/^#[0-9a-f]{6}$/.test(j.color)) return json({ error: 'That order is not valid.' }, 400);
  const { status, ...answer } = await settings.order(req.headers.get('CF-Connecting-IP') || 'local', j.code, j.color);
  return json(answer, status);
}
export default {
  async fetch(req, env) {
    const u = new URL(req.url), origin = req.headers.get('Origin'), head = { 'X-Content-Type-Options': 'nosniff' };
    const json = (o, status = 200, age = 0) => new Response(JSON.stringify(o), { status, headers: { ...head, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': age ? 'public, max-age=' + age : 'no-store' } });
    if (origin && origin !== u.origin || req.headers.get('Sec-Fetch-Site') === 'cross-site') return json({ error: 'This website is not allowed.' }, 403);
    if (u.pathname === '/api/color' && ['GET', 'POST'].includes(req.method)) return colorApi(req, env, json).catch(() => json({ error: 'The color could not be read or saved. Try again.' }, 502));
    if (req.method !== 'GET') return json({ error: 'Only GET works here.' }, 405);
    if (!env.TWITCH_ID || !env.TWITCH_SECRET) return json({ error: 'Not ready: add the secrets TWITCH_ID and TWITCH_SECRET.' }, 503);
    try {
      const c = u.pathname.match(/^\/api\/cover\/([a-z0-9_]{3,40})$/i);
      if (c) {
        const r = await fetch(`https://images.igdb.com/igdb/image/upload/t_cover_big_2x/${c[1]}.jpg`, { cf: { cacheTtl: 86400, cacheEverything: true } });
        if (!r.ok || !/^image\//.test(r.headers.get('Content-Type') || '')) return json({ error: 'Cover not found.' }, 404);
        return new Response(r.body, { headers: { ...head, 'Content-Type': r.headers.get('Content-Type'), 'Cache-Control': 'public, max-age=86400' } });
      }
      if (!/^\/api\/?$/.test(u.pathname)) return json({ error: 'Not found.' }, 404);
      const q = (u.searchParams.get('q') || '').replace(/["\\;\p{C}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
      return q ? json({ list: await search(env, q) }, 200, 3600) : json({ ok: 'Pollitos cover server is ready.' });
    } catch (e) { return json({ error: e.message }, 502); }
  }
};
