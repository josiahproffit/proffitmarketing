// Shared saving for /secret-santa/. Runs on Vercel; the page itself is served by GitHub Pages.
// Needs an Upstash Redis database connected to the Vercel project (it supplies the two env vars).
const crypto = require('crypto');

const PEOPLE = ['Joey', 'Josiah', 'Liv', 'Sarah', 'Michelle', 'Chris'];
const ENTRY = ['Josiah', 'Joey', 'Liv', 'Sarah'];
const LAST = ['Michelle', 'Chris'];
const ORIGINS = ['https://proffitmarketing.com', 'https://www.proffitmarketing.com'];
const TTL = 60 * 60 * 24 * 60; // drawings delete themselves after 60 days
const DAILY_LIMIT = 40;        // new drawings per day, all visitors together

const envEnding = (...ends) => {
  for (const end of ends) {
    const key = Object.keys(process.env).find(k => k.endsWith(end) && process.env[k]);
    if (key) return process.env[key];
  }
};
const DB_URL = envEnding('KV_REST_API_URL', 'REDIS_REST_URL');
const DB_TOKEN = envEnding('KV_REST_API_TOKEN', 'REDIS_REST_TOKEN');

async function db(...command) {
  const r = await fetch(DB_URL, {
    method: 'POST',
    headers: {Authorization: 'Bearer ' + DB_TOKEN, 'Content-Type': 'application/json'},
    body: JSON.stringify(command.map(String)),
  });
  const out = await r.json();
  if (!r.ok || out.error) throw new Error('database');
  return out.result;
}

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
// Names are stored only as keyed hashes or encrypted, so the database screen shows no assignments.
const tag = (game, s) => crypto.createHmac('sha256', DB_TOKEN + game).update(s).digest('hex').slice(0, 32);
const boxKey = game => crypto.createHash('sha256').update('box' + DB_TOKEN + game).digest();
function seal(game, value) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', boxKey(game), iv);
  const body = Buffer.concat([c.update(value.padEnd(16)), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
function open(game, text) {
  const b = Buffer.from(text, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', boxKey(game), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString().trim();
}

// Each script runs as one step, so two phones can never save over each other.
const CLAIM = `if redis.call('EXISTS',KEYS[1])==0 then return 'nogame' end
local c=redis.call('HGET',KEYS[1],'claim:'..ARGV[1])
if c and c~=ARGV[2] then return 'claimed' end
redis.call('HSET',KEYS[1],'claim:'..ARGV[1],ARGV[2]) return 'ok'`;
const PICK = `if redis.call('HGET',KEYS[1],'claim:'..ARGV[1])~=ARGV[2] then return 'notyou' end
if redis.call('HEXISTS',KEYS[1],'sent:'..ARGV[1])==1 then return 'already' end
if redis.call('HEXISTS',KEYS[1],'used:'..ARGV[3])==1 then return 'refused' end
redis.call('HSET',KEYS[1],'used:'..ARGV[3],'1','sent:'..ARGV[1],'1') return 'ok'`;
const FINAL = `if redis.call('HGET',KEYS[1],'round')~=ARGV[1] or redis.call('HEXISTS',KEYS[1],'final:Michelle')==1 then return 0 end
redis.call('HSET',KEYS[1],'final:Michelle',ARGV[2],'final:Chris',ARGV[3]) return 1`;
const REVEAL = `if redis.call('HGET',KEYS[1],'claim:'..ARGV[1])~=ARGV[2] then return false end
local f=redis.call('HGET',KEYS[1],'final:'..ARGV[1])
if f then redis.call('HSET',KEYS[1],'seen:'..ARGV[1],'1') end return f`;
const FREE = `if redis.call('HGET',KEYS[1],'admin')~=ARGV[1] then return 'notadmin' end
if redis.call('HEXISTS',KEYS[1],'sent:'..ARGV[2])==1 or redis.call('HEXISTS',KEYS[1],'seen:'..ARGV[2])==1 then return 'finished' end
redis.call('HDEL',KEYS[1],'claim:'..ARGV[2]) return 'ok'`;
const RESET = `if redis.call('HGET',KEYS[1],'admin')~=ARGV[1] then return 'notadmin' end
redis.call('DEL',KEYS[1]) redis.call('HSET',KEYS[1],'admin',ARGV[1],'round',ARGV[2]) redis.call('EXPIRE',KEYS[1],ARGV[3]) return 'ok'`;

async function readGame(key) {
  const flat = await db('HGETALL', key) || [], g = {};
  for (let i = 0; i < flat.length; i += 2) g[flat[i]] = flat[i + 1];
  return g;
}

// Once four picks are in, the two unpicked names go to Michelle and Chris, once only.
async function drawFinalTwo(game, key, g) {
  const [a, b] = PEOPLE.filter(n => !g['used:' + tag(game, n)]);
  const orders = [[a, b], [b, a]].filter(o => o[0] !== 'Michelle' && o[1] !== 'Chris');
  const [m, c] = orders[crypto.randomInt(orders.length)];
  await db('EVAL', FINAL, 1, key, g.round, seal(game, m), seal(game, c));
}

async function handle(q) {
  const str = (v, re) => typeof v === 'string' && re.test(v) ? v : null;
  const token = str(q.token, /^[a-f0-9]{32}$/);

  if (q.action === 'create') {
    if (!token) return [400, {error: 'bad'}];
    const day = 'santa:day:' + new Date().toISOString().slice(0, 10);
    const n = await db('INCR', day);
    if (n === 1) await db('EXPIRE', day, 172800);
    if (n > DAILY_LIMIT) return [429, {error: 'busy'}];
    const game = crypto.randomBytes(9).toString('hex'), key = 'santa:' + sha(game);
    await db('HSET', key, 'admin', sha(token), 'round', crypto.randomBytes(6).toString('hex'));
    await db('EXPIRE', key, TTL);
    return [200, {game}];
  }

  const game = str(q.game, /^[a-f0-9]{18}$/);
  if (!game) return [404, {error: 'nogame'}];
  const key = 'santa:' + sha(game);
  const name = PEOPLE.includes(q.name) ? q.name : null;

  if (q.action === 'status') {
    let g = await readGame(key);
    if (!g.round) return [404, {error: 'nogame'}];
    const waiting = ENTRY.filter(n => !g['sent:' + n]);
    if (!waiting.length && !g['final:Michelle']) await drawFinalTwo(game, key, g);
    const me = token && PEOPLE.find(n => g['claim:' + n] === sha(token));
    return [200, {
      waiting, me: me || null, sent: !!(me && g['sent:' + me]),
      joined: PEOPLE.filter(n => g['claim:' + n]),
      admin: typeof q.admin === 'string' && sha(q.admin) === g.admin,
    }];
  }
  if (q.action === 'claim') {
    if (!name || !token) return [400, {error: 'bad'}];
    const r = await db('EVAL', CLAIM, 1, key, name, sha(token));
    return r === 'ok' ? [200, {ok: true}] : [r === 'nogame' ? 404 : 409, {error: r}];
  }
  if (q.action === 'pick') {
    if (!ENTRY.includes(name) || !token || !PEOPLE.includes(q.pick)) return [400, {error: 'bad'}];
    if (q.pick === name) return [400, {error: 'self'}];
    const r = await db('EVAL', PICK, 1, key, name, sha(token), tag(game, q.pick));
    return r === 'ok' ? [200, {ok: true}] : [409, {error: r}];
  }
  if (q.action === 'reveal') {
    if (!LAST.includes(name) || !token) return [400, {error: 'bad'}];
    const f = await db('EVAL', REVEAL, 1, key, name, sha(token));
    return f ? [200, {recipient: open(game, f)}] : [409, {error: 'notready'}];
  }
  if (q.action === 'free' || q.action === 'reset') {
    if (typeof q.admin !== 'string' || (q.action === 'free' && !name)) return [400, {error: 'bad'}];
    const r = q.action === 'free'
      ? await db('EVAL', FREE, 1, key, sha(q.admin), name)
      : await db('EVAL', RESET, 1, key, sha(q.admin), crypto.randomBytes(6).toString('hex'), TTL);
    return r === 'ok' ? [200, {ok: true}] : [409, {error: r}];
  }
  return [400, {error: 'bad'}];
}

module.exports = async (req, res) => {
  const origin = req.headers.origin;
  res.setHeader('Vary', 'Origin');
  res.setHeader('Cache-Control', 'no-store');
  if (ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  const ready = !!(DB_URL && DB_TOKEN);
  if (req.method === 'GET') return res.status(200).json({ready});
  if (req.method !== 'POST') return res.status(405).json({error: 'bad'});
  if (!ready) return res.status(503).json({error: 'setup'});
  try {
    const [code, body] = await handle(req.body && typeof req.body === 'object' ? req.body : {});
    res.status(code).json(body);
  } catch {
    res.status(500).json({error: 'server'}); // no details and no logging, so nothing about picks leaks
  }
};
