const API = '/api/card-admin';
const MAX_IMAGE = 8 * 1024 * 1024;
const SESSION_AGE = 43200;
const ID = '[a-f0-9-]{36}';
const DECK = new RegExp('^/decks/(' + ID + ')$');
const EXPORT = new RegExp('^/exports/(' + ID + ')/(' + ID + ')$');
const MEDIA = new RegExp('^/media/(' + ID + '\\.(png|jpg|webp))$');
const COLOR = /^#[0-9a-fA-F]{6}$/;
const MIME = {png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp'};
const PRIVATE = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'};

const json = (data, status = 200) => Response.json(data, {status, headers:PRIVATE});
const error = (message, status) => json({error:message}, status);
const now = () => Math.floor(Date.now() / 1000);
const hex = buffer => Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2,'0')).join('');
const hash = async text => hex(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)));
const cookie = (value, age) => 'dongne_admin=' + value + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + age;
const redirect = value => new Response(null, {status:303,headers:{...PRIVATE,Location:'/admin','Set-Cookie':value}});

function matchesSecret(actual, expected) {
  if (!expected || actual.length !== expected.length) return false;
  let delta = 0;
  for (let i=0;i<actual.length;i++) delta |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return delta === 0;
}

async function session(request, env) {
  const token = request.headers.get('Cookie')?.match(/(?:^|; *)dongne_admin=([a-f0-9]{64})(?:;|$)/)?.[1];
  if (!token) return null;
  const key = await hash(token);
  const valid = await env.DB.prepare('SELECT 1 FROM admin_sessions WHERE token_hash=? AND expires>?').bind(key,now()).first();
  return valid ? key : null;
}

async function protectedAsset(request, env, path, denied = false) {
  const url = new URL(path, request.url);
  const asset = await env.ASSETS.fetch(new Request(url,{method:request.method === 'HEAD' ? 'HEAD' : 'GET'}));
  const headers = new Headers(asset.headers);
  for (const [name,value] of Object.entries(PRIVATE)) headers.set(name,value);
  if (denied) {
    const html = (await asset.text()).replace('<!--login-status-->','<p role="alert">비밀번호를 확인해 주세요.</p>');
    headers.delete('Content-Length');
    return new Response(html,{status:401,headers});
  }
  return new Response(asset.body,{status:asset.status,headers});
}

function validDeck(deck) {
  if (!deck || typeof deck.title !== 'string' || !deck.title.trim() || deck.title.length > 200
      || typeof deck.source !== 'string' || deck.source.length > 1500
      || !Array.isArray(deck.cards) || deck.cards.length !== 4) return false;
  if (deck.source) {
    const url = URL.canParse(deck.source) && new URL(deck.source);
    if (!url || !['http:','https:'].includes(url.protocol) || url.username || url.password) return false;
  }
  const idPattern = new RegExp('^' + ID + '$');
  const cardIds = new Set();
  for (const card of deck.cards) {
    if (!card || !idPattern.test(card.id) || cardIds.has(card.id) || !COLOR.test(card.background)
        || !Array.isArray(card.layers) || card.layers.length > 20) return false;
    cardIds.add(card.id);
    const layerIds = new Set();
    for (const layer of card.layers) {
      if (!layer || !idPattern.test(layer.id) || layerIds.has(layer.id)
          || ![layer.x,layer.y,layer.w,layer.h].every(Number.isInteger)
          || layer.x < 0 || layer.y < 0 || layer.w < 32 || layer.h < 32
          || layer.x+layer.w > 1080 || layer.y+layer.h > 1350) return false;
      layerIds.add(layer.id);
      if (layer.kind === 'image') {
        if (!MEDIA.test('/media/' + layer.asset)) return false;
      } else if (layer.kind !== 'text' || typeof layer.text !== 'string' || layer.text.length > 1400
          || !Number.isInteger(layer.size) || layer.size < 18 || layer.size > 240 || !COLOR.test(layer.color)
          || !['bookk','sans','mono'].includes(layer.font) || ![400,700].includes(layer.weight)
          || !['left','center','right'].includes(layer.align)) return false;
    }
  }
  return true;
}

function imageType(bytes) {
  const head = hex(bytes.slice(0,12));
  if (head.startsWith('89504e470d0a1a0a')) return 'png';
  if (head.startsWith('ffd8ff')) return 'jpg';
  if (head.startsWith('52494646') && head.slice(16) === '57454250') return 'webp';
  return '';
}

async function fileApi(request, env, route) {
  const media = MEDIA.exec(route);
  const output = EXPORT.exec(route);
  if (request.method === 'GET' && (media || output)) {
    const key = media ? 'images/' + media[1] : 'exports/' + output[1] + '/' + output[2] + '.png';
    const object = await env.FILES.get(key);
    if (!object) return error('파일을 찾을 수 없습니다.',404);
    const headers = new Headers(PRIVATE);
    headers.set('Content-Type', media ? MIME[media[2]] : 'image/png');
    if (output) headers.set('Content-Disposition','attachment; filename="dongne-card.png"');
    return new Response(object.body,{headers});
  }
  if (!(request.method === 'POST' && route === '/media') && !(request.method === 'PUT' && output)) return null;
  if (Number(request.headers.get('Content-Length')) > MAX_IMAGE) return error('이미지는 8MB까지 올릴 수 있습니다.',413);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > MAX_IMAGE) return error('이미지는 8MB까지 올릴 수 있습니다.',413);
  const type = imageType(bytes);
  if (!type || (output && (type !== 'png' || bytes.length < 24
      || new DataView(bytes.buffer).getUint32(16) !== 1080 || new DataView(bytes.buffer).getUint32(20) !== 1350))) {
    return error('PNG, JPG 또는 WebP 이미지 파일을 확인해 주세요.',400);
  }
  if (output) {
    await env.FILES.put('exports/' + output[1] + '/' + output[2] + '.png',bytes,{httpMetadata:{contentType:MIME.png}});
    return json({url:API + route});
  }
  const id = crypto.randomUUID() + '.' + type;
  await env.FILES.put('images/' + id,bytes,{httpMetadata:{contentType:MIME[type]}});
  return json({id},201);
}

async function decksApi(request, env, route, context) {
  const db = env.DB;
  if (request.method === 'GET' && route === '/decks') {
    const {results} = await db.prepare('SELECT id,title,revision FROM card_decks ORDER BY updated_at DESC').all();
    return json(results);
  }
  const match = DECK.exec(route);
  if (!match) return error('요청한 기능을 찾을 수 없습니다.',404);
  const id = match[1];
  if (request.method === 'GET') {
    const row = await db.prepare('SELECT document,revision FROM card_decks WHERE id=?').bind(id).first();
    return row ? json({id,revision:row.revision,...JSON.parse(row.document)}) : error('카드뉴스를 찾을 수 없습니다.',404);
  }
  const revision = Number(request.headers.get('If-Match') ?? '-1');
  if (!Number.isSafeInteger(revision) || revision < 0) return error('저장 버전을 확인해 주세요.',400);
  if (request.method === 'DELETE') {
    const row = await db.prepare('DELETE FROM card_decks WHERE id=? AND revision=? RETURNING document').bind(id,revision).first();
    if (!row) return error('카드뉴스를 다시 불러온 뒤 삭제해 주세요.',409);
    context.waitUntil(env.FILES.delete(JSON.parse(row.document).cards.map(card => 'exports/' + id + '/' + card.id + '.png')));
    return json({deleted:true});
  }
  if (request.method !== 'PUT') return error('지원하지 않는 요청입니다.',405);
  if (!(request.headers.get('Content-Type') || '').startsWith('application/json')) return error('편집 파일 형식을 확인해 주세요.',400);
  const text = await request.text();
  if (text.length > 256000) return error('편집 내용이 너무 큽니다.',413);
  let deck;
  try { deck = JSON.parse(text); } catch { return error('편집 파일 형식을 확인해 주세요.',400); }
  if (!validDeck(deck)) return error('기사 제목, 원문 주소와 카드 배치를 확인해 주세요.',400);
  const document = JSON.stringify({title:deck.title,source:deck.source,cards:deck.cards});
  const result = revision === 0
    ? await db.prepare('INSERT OR IGNORE INTO card_decks VALUES(?,?,?,1,?)').bind(id,deck.title,document,Date.now()).run()
    : await db.prepare('UPDATE card_decks SET title=?,document=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?')
      .bind(deck.title,document,Date.now(),id,revision).run();
  return result.meta.changes ? json({revision:revision+1}) : error('다른 화면이 먼저 저장했습니다. 다시 불러온 뒤 편집해 주세요.',409);
}

export default {
  async fetch(request, env, context) {
    try {
      const url = new URL(request.url);
      const path = decodeURIComponent(url.pathname);
      const admin = path === '/admin' || path.startsWith('/admin/') || path.startsWith('/editor-assets/') || path.startsWith(API + '/');
      if (!admin) {
        if (path === '/') return env.ASSETS.fetch(new Request(new URL('/index.html',request.url),request));
        if (['/','/index.html','/install.html','/manifest.json','/favicon.ico'].includes(path) ||
            /^\/(articles|images)\/[A-Za-z0-9_-]+\.[a-zA-Z0-9]+$/.test(path)) return env.ASSETS.fetch(request);
        return new Response('Not found',{status:404});
      }
      if (!['GET','HEAD'].includes(request.method)) {
        const origin = request.headers.get('Origin');
        if ((origin && origin !== url.origin) || ['cross-site','same-site'].includes(request.headers.get('Sec-Fetch-Site'))) {
          return error('이 주소에서 요청을 다시 시도해 주세요.',403);
        }
      }
      if (request.method === 'POST' && path === '/admin/login') {
        if (!(request.headers.get('Content-Type') || '').startsWith('application/x-www-form-urlencoded')) return error('로그인 형식을 확인해 주세요.',400);
        const body = await request.text();
        if (body.length > 4096) return error('비밀번호를 확인해 주세요.',400);
        const password = new URLSearchParams(body).get('password') || '';
        if (!matchesSecret(await hash(password), env.ADMIN_PASSWORD_HASH)) {
          return protectedAsset(request,env,'/editor-assets/login.html',true);
        }
        const raw = hex(crypto.getRandomValues(new Uint8Array(32)));
        await env.DB.batch([
          env.DB.prepare('DELETE FROM admin_sessions WHERE expires<=?').bind(now()),
          env.DB.prepare('INSERT INTO admin_sessions VALUES(?,?)').bind(await hash(raw),now()+SESSION_AGE)
        ]);
        return redirect(cookie(raw,SESSION_AGE));
      }
      const key = await session(request,env);
      if (path === '/admin' && ['GET','HEAD'].includes(request.method)) {
        return protectedAsset(request,env,key ? '/editor-assets/editor.html' : '/editor-assets/login.html');
      }
      if (!key) return error('관리자 로그인이 필요합니다.',401);
      if (request.method === 'POST' && path === '/admin/logout') {
        await env.DB.prepare('DELETE FROM admin_sessions WHERE token_hash=?').bind(key).run();
        return redirect(cookie('',0));
      }
      if (path.startsWith('/editor-assets/') && /^[a-zA-Z0-9_.-]+$/.test(path.slice('/editor-assets/'.length)) && ['GET','HEAD'].includes(request.method)) {
        return protectedAsset(request,env,path);
      }
      if (path.startsWith(API + '/')) {
        const route = path.slice(API.length);
        return await fileApi(request,env,route) || await decksApi(request,env,route,context);
      }
      return error('요청한 기능을 찾을 수 없습니다.',404);
    } catch (cause) {
      console.error(cause);
      return error('요청을 처리하지 못했습니다. 다시 시도해 주세요.',500);
    }
  }
};
