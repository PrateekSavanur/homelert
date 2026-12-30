import { createHash, createHmac, timingSafeEqual } from 'crypto';

const COOKIE = 'homelert_session';
const SESSION_SECONDS = 90 * 24 * 60 * 60;
const password = process.env.DASHBOARD_PASSWORD || '';

// Reachable without signing in: other services post webhooks and check health, and the
// browser needs the login page and app icons.
const PUBLIC_ROUTES = new Set(['/webhook/:source', '/health', '/login']);
const PUBLIC_FILES = new Set(['/login.html', '/favicon.svg', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png']);

function safeEqual(a, b) {
  const hash = value => createHash('sha256').update(String(value)).digest();
  return timingSafeEqual(hash(a), hash(b));
}

// Signed with the password, so changing the password signs every device out
function sign(expires) {
  return createHmac('sha256', password).update(`homelert-session:${expires}`).digest('hex');
}

function hasSession(request) {
  const cookie = (request.headers.cookie || '').split(';')
    .map(c => c.trim()).find(c => c.startsWith(`${COOKIE}=`));
  if (!cookie) return false;
  const [expires, signature] = cookie.slice(COOKIE.length + 1).split('.');
  return Number(expires) > Date.now() / 1000 && safeEqual(signature, sign(expires));
}

// Call on the root instance before registering routes, so the hook covers all of them
export function registerAuth(fastify) {
  if (!password) fastify.log.error('DASHBOARD_PASSWORD is not set: the dashboard is locked');

  fastify.addHook('onRequest', async (request, reply) => {
    const path = request.raw.url.split('?')[0];
    if (PUBLIC_ROUTES.has(request.routeOptions.url) || PUBLIC_FILES.has(path)) return;
    if (!password) return reply.code(503).send({ error: 'DASHBOARD_PASSWORD is not set' });
    if (hasSession(request)) return;
    if (path === '/' || path === '/index.html') return reply.redirect('/login.html');
    return reply.code(401).send({ error: 'Not signed in' });
  });

  fastify.post('/login', async (request, reply) => {
    if (!password) return reply.code(503).send({ error: 'DASHBOARD_PASSWORD is not set' });
    if (!safeEqual(request.body?.password ?? '', password)) {
      request.log.warn('Failed dashboard sign-in');
      return reply.code(401).send({ error: 'Wrong password' });
    }

    const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
    const secure = request.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    reply.header('Set-Cookie',
      `${COOKIE}=${expires}.${sign(expires)}; Path=/; Max-Age=${SESSION_SECONDS}; HttpOnly; SameSite=Strict${secure}`);
    return { ok: true };
  });
}
