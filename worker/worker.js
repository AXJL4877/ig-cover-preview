// ig-cover-sync：给 ig-cover-preview 网页做共享存储的转发服务。
// GitHub 令牌只放在这里（Cloudflare secret GH_TOKEN），网页里看不到；
// 只放行两类写入：甲方 JSON（clients.json、clients/<id>.json）和图片（img/<名>.jpg|png|webp|gif，只能新建不能覆盖）。
const ALLOW_ORIGINS = [/^https:\/\/axjl4877\.github\.io$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];
const MAX_JSON = 1 << 20, MAX_IMG = 8 << 20;
const JSON_PATH = /^(clients\.json|clients\/[A-Za-z0-9_-]{1,40}\.json)$/;
const IMG_NAME = /^[a-f0-9]{16,64}\.(jpg|png|webp|gif)$/;
const MAGIC = { jpg: '/9j/', png: 'iVBORw0KGgo', webp: 'UklGR', gif: 'R0lGOD' }; // base64 file signatures

const mem = new Map(); // path -> {etag, sha, data}: lets repeat reads use free 304s

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const cors = ALLOW_ORIGINS.some(r => r.test(origin))
      ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET,PUT,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' }
      : {};
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    const url = new URL(req.url), p = url.pathname;
    try {
      if (req.method !== 'GET') {
        if (!cors['Access-Control-Allow-Origin']) return json({ error: 'origin' }, 403);
        if (env.RL) { const { success } = await env.RL.limit({ key: req.headers.get('CF-Connecting-IP') || 'x' }); if (!success) return json({ error: 'rate' }, 429); }
      }
      const gh = makeGH(env);

      // GET /pull?c=<id> → { list, client }   each {sha,data} or null
      if (req.method === 'GET' && p === '/pull') {
        const id = url.searchParams.get('c') || '';
        const [list, client] = await Promise.all([gh.read('clients.json'), JSON_PATH.test(`clients/${id}.json`) ? gh.read(`clients/${id}.json`) : null]);
        return json({ list, client });
      }
      // GET /json?path=clients/<id>.json
      if (req.method === 'GET' && p === '/json') {
        const path = url.searchParams.get('path') || '';
        if (!JSON_PATH.test(path)) return json({ error: 'path' }, 400);
        return json({ file: await gh.read(path) });
      }
      // PUT /json?path=...  body {data, sha|null} → {sha} | 409 {current}
      if (req.method === 'PUT' && p === '/json') {
        const path = url.searchParams.get('path') || '';
        if (!JSON_PATH.test(path)) return json({ error: 'path' }, 400);
        const body = await req.text(); if (body.length > MAX_JSON) return json({ error: 'size' }, 413);
        const { data, sha } = JSON.parse(body);
        if (!data || typeof data !== 'object') return json({ error: 'data' }, 400);
        const r = await gh.write(path, data, sha || null);
        if (r.conflict) return json({ current: await gh.read(path, true) }, 409);
        return json({ sha: r.sha });
      }
      // PUT /img/<sha>.<ext>  body = base64 of the image → {ok}
      const im = p.match(/^\/img\/(.+)$/);
      if (req.method === 'PUT' && im) {
        const name = im[1]; if (!IMG_NAME.test(name)) return json({ error: 'name' }, 400);
        const b64 = await req.text();
        if (b64.length > MAX_IMG * 4 / 3 + 4) return json({ error: 'size' }, 413);
        if (!b64.startsWith(MAGIC[name.split('.').pop()]) || !/^[A-Za-z0-9+/]+=*$/.test(b64)) return json({ error: 'type' }, 415);
        const st = await gh.putRaw('img/' + name, b64);
        return st === 'ok' || st === 'exists' ? json({ ok: true }) : json({ error: st }, 502);
      }
      // GET /img/<name>  fallback when raw.githubusercontent.com fails
      if (req.method === 'GET' && im) {
        const name = im[1]; if (!IMG_NAME.test(name)) return new Response('bad name', { status: 400 });
        const r = await fetch(`https://raw.githubusercontent.com/${env.OWNER}/${env.REPO}/${env.BRANCH}/img/${name}`, { headers: { Authorization: 'token ' + env.GH_TOKEN } });
        if (!r.ok) return new Response('not found', { status: 404, headers: cors });
        const ext = name.split('.').pop();
        return new Response(r.body, { headers: { ...cors, 'Content-Type': ext === 'jpg' ? 'image/jpeg' : 'image/' + ext, 'Cache-Control': 'public, max-age=31536000, immutable' } });
      }
      if (p === '/' ) return json({ ok: true, service: 'ig-cover-sync' });
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, e.status || 500);
    }
  },
};

function makeGH(env) {
  const base = `https://api.github.com/repos/${env.OWNER}/${env.REPO}/contents/`;
  const H = { Authorization: 'Bearer ' + env.GH_TOKEN, Accept: 'application/vnd.github+json', 'User-Agent': 'ig-cover-sync', 'X-GitHub-Api-Version': '2022-11-28' };
  const fail = async r => { const e = new Error(`github ${r.status} ${(await r.text()).slice(0, 200)}`); e.status = r.status === 403 || r.status === 429 ? 429 : 502; return e; };
  return {
    async read(path, fresh) {
      const hit = !fresh && mem.get(path);
      const r = await fetch(base + path + '?ref=' + env.BRANCH, { headers: hit ? { ...H, 'If-None-Match': hit.etag } : H });
      if (r.status === 304 && hit) return { sha: hit.sha, data: hit.data };
      if (r.status === 404) { mem.delete(path); return null; }
      if (!r.ok) throw await fail(r);
      const j = await r.json();
      let text;
      if (j.content) text = decodeB64(j.content);
      else { // > 1 MB: contents API leaves content empty
        const b = await fetch(`https://api.github.com/repos/${env.OWNER}/${env.REPO}/git/blobs/${j.sha}`, { headers: { ...H, Accept: 'application/vnd.github.raw+json' } });
        if (!b.ok) throw await fail(b); text = await b.text();
      }
      const out = { sha: j.sha, data: JSON.parse(text) };
      const etag = r.headers.get('ETag'); if (etag) mem.set(path, { etag, ...out });
      return out;
    },
    async write(path, data, sha) {
      const body = { message: `update ${path}`, content: encodeB64(JSON.stringify(data)), branch: env.BRANCH };
      if (sha) body.sha = sha;
      const r = await fetch(base + path, { method: 'PUT', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (r.status === 409 || r.status === 422) return { conflict: true };
      if (!r.ok) throw await fail(r);
      const j = await r.json(); mem.delete(path);
      return { sha: j.content.sha };
    },
    async putRaw(path, b64) {
      const r = await fetch(base + path, { method: 'PUT', headers: { ...H, 'Content-Type': 'application/json' },
        body: '{"message":"add ' + path + '","branch":"' + env.BRANCH + '","content":"' + b64 + '"}' });
      if (r.ok) return 'ok';
      if (r.status === 422) return 'exists'; // no sha given and the file is already there: same name = same bytes
      throw await fail(r);
    },
  };
}
function decodeB64(s) { const bin = atob(s.replace(/\s/g, '')); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new TextDecoder().decode(u); }
function encodeB64(s) { const u = new TextEncoder().encode(s); let bin = ''; for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(bin); }
