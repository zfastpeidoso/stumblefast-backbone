'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '5000', 10);
const GAME_ID = process.env.GAME_ID || 'paststumble';
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'tournaments.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const GEM_DEFAULTS = '4,gems,gem,Gems,Gem,GEMS,GEM,gema,gemas,Gemas,hard_currency,premium_currency,hardcurrency,premium,gem_currency,gems_currency,crystals,diamonds,diamond,2,1'.split(',');
const GEM_IDS = (process.env.GEM_ID ? process.env.GEM_ID.split(',') : []).concat(GEM_DEFAULTS).map(x => x.trim()).filter(Boolean).filter(x => x !== '1').filter((v, i, arr) => arr.indexOf(v) === i);
let gemDebug = process.env.GEM_DEBUG === '1';
const DEBUG_IDS = GEM_IDS.concat(['', 'coins', 'coin', 'Coins', 'Coin', 'COINS', 'soft_currency', 'softcurrency', 'moedas', 'hard', 'soft', 'Hard', 'Soft', 'HARD', 'SOFT', 'gold', 'Gold', 'money', 'cash', 'tokens', 'stars', 'trophies', 'crowns', 'tickets', 'currency', 'Currency', 'virtual_currency', 'VirtualCurrency', 'gemstones', 'gemstone', 'jewels', 'crystal', 'Crystals', 'GemsCurrency', 'currency_gems', 'currency_gem', 'gold_coins', 'gems_amount', 'premium_gems', 'sc', 'hc', 'SC', 'HC']).concat(Array.from({ length: 31 }, (_, n) => String(n))).filter((v, i, a) => a.indexOf(v) === i);
const itemIds = () => (gemDebug ? DEBUG_IDS : GEM_IDS);
const prizeItems = (amount, place, firstPlace) => itemIds().map((gid, i) => ({ '@id': String(i + 1), '@type': '1', '@amount': String(gemDebug ? (place === firstPlace ? (i + 1) * 1000000 + amount : 0) : amount), '@external-id': gid }));
const REQUIRED_VERSION = process.env.REQUIRED_VERSION || '0.37';
const STATUS = { NotStarted: 0, InvitationOpen: 1, InvitationClose: 2, Finished: 3, Canceled: 4, Running: 5 };
const STATUS_STR = { 0: 'not_started', 1: 'open', 2: 'closed', 3: 'finished', 4: 'canceled', 5: 'running' };


const AUTO_ENABLED = process.env.AUTO_SCHEDULE !== '0';
const AUTO_LEAD_MS = Number(process.env.AUTO_LEAD_MINUTES || 15) * 60000;
const AUTO_LIFETIME_MS = Number(process.env.AUTO_LIFETIME_HOURS || 36) * 3600000;
const AUTO_UTC_OFFSET_MIN = parseInt(process.env.SCHEDULE_UTC_OFFSET_MINUTES || '0', 10) || 0;
const AUTO_CHECK_EVERY_MS = 15000;
const AUTO_SCHEDULE = (() => {
  const fallback = {
    EU: { region: 'eu', times: ['12:00', '16:30', '19:30'] },
    US: { region: 'us', times: ['13:00', '18:30', '20:30'] },
    ASIA: { region: 'asia', times: ['04:30', '06:30', '11:30'] },
    SA: { region: 'sa', times: ['15:30', '22:00', '23:30'] }
  };
  if (!process.env.AUTO_SCHEDULE_JSON) return fallback;
  try { return JSON.parse(process.env.AUTO_SCHEDULE_JSON); } catch (e) { console.error('[auto] invalid AUTO_SCHEDULE_JSON, using the default schedule:', e.message); return fallback; }
})();
const AUTO_TEMPLATE = {
  name: 'Tourney 1v1 (.gg/stumblepast)',
  description: '',
  additionalDescription: '',
  imageUrl: '',
  iconUrl: '',
  sponsorName: '',
  sponsorImageUrl: '',
  themeColor: '#006EFF',
  maxPlayers: 128,
  partySize: 1,
  teamsPerMatch: 2,
  entryFee: 10,
  phases: [
    { type: 2, maxLoses: 1, maxTeams: 128, maxPlayers: 128, rounds: [1, 2, 3, 4, 5].map(() => ({ maxLength: 10, winScore: 1 })) },
    { type: 2, maxLoses: 1, maxTeams: 128, maxPlayers: 128, rounds: [1, 2, 3, 4].map(() => ({ maxLength: 10, winScore: 1 })) },
    { type: 2, maxLoses: 1, maxTeams: 128, maxPlayers: 128, rounds: [1, 2, 3].map(() => ({ maxLength: 10, winScore: 1 })) }
  ],
  prizePool: { 1: 100, 2: 50, 3: 25, 4: 10, 5: 5 }
};
let lastAutoCheck = 0;

let db = { nextId: 1, tournaments: [], users: [], nextUserId: 1, nextPartyId: 1, nextInviteId: 1, nextMatchId: 1, nextSessionId: 1, invites: [], secret: '' };

function ensureDb() {
  let changed = false;
  if (!Array.isArray(db.users)) { db.users = []; changed = true; }
  if (!db.nextUserId) { db.nextUserId = 1; changed = true; }
  if (!db.nextPartyId) { db.nextPartyId = 1; changed = true; }
  if (!db.nextInviteId) { db.nextInviteId = 1; changed = true; }
  if (!db.nextMatchId) { db.nextMatchId = 1; changed = true; }
  if (!db.nextSessionId) { db.nextSessionId = 1; changed = true; }
  if (!Array.isArray(db.invites)) { db.invites = []; changed = true; }
  db.tournaments.forEach(t => {
    if (t.run && Array.isArray(t.run.matches) && Array.isArray(t.run.history)) {
      const byId = new Map(t.run.history.map(h => [h.id, h]));
      t.run.matches = t.run.matches.map(m => byId.get(m.id) || m);
    }
    if (!Array.isArray(t.parties)) { t.parties = []; changed = true; }
    if (!Array.isArray(t.signups)) { t.signups = []; changed = true; }
    if (!t.checkins || typeof t.checkins !== 'object') { t.checkins = {}; changed = true; }
    if (t.run === undefined) { t.run = null; changed = true; }
    if (!(t.teamsPerMatch >= 2)) { t.teamsPerMatch = 32; changed = true; }
    if (typeof t.mapScene !== 'string') { t.mapScene = ''; changed = true; }
    if (typeof t.regions !== 'string') { t.regions = ''; changed = true; }
    if (!(t.partySize >= 1)) { t.partySize = 1; changed = true; }
    if (!Array.isArray(t.phases) || !t.phases.length) { t.phases = [{ id: 1, type: 2, maxLoses: 1, maxTeams: t.maxPlayers || 128, maxPlayers: t.maxPlayers || 128, rounds: [{ id: 1, maxLength: 10, winScore: 1, qualify: 0 }] }]; changed = true; }
    t.phases.forEach(p => {
      if (!Array.isArray(p.rounds) || !p.rounds.length) { p.rounds = [{ id: 1, maxLength: 10, winScore: 1, qualify: 0 }]; changed = true; }
      if (!(p.maxTeams >= 1)) { p.maxTeams = p.maxPlayers || t.maxPlayers || 128; changed = true; }
      if (!(p.maxLoses >= 0)) { p.maxLoses = 1; changed = true; }
      p.rounds.forEach((r, i) => {
        if (!(r.id >= 1)) { r.id = i + 1; changed = true; }
        if (!(r.maxLength >= 1)) { r.maxLength = 10; changed = true; }
        if (typeof r.winScore !== 'number') { r.winScore = 1; changed = true; }
        if (typeof r.qualify !== 'number') { r.qualify = 0; changed = true; }
      });
    });
  });
  if (!db.secret) { db.secret = crypto.randomBytes(32).toString('hex'); changed = true; }
  if (changed) saveDb();
}

const MONGO_URL = process.env.MONGO_URL || '';
const MONGO_DB = process.env.MONGO_DB || 'sgpastbackendgztxx7';
const MONGO_COLLECTION = process.env.MONGO_COLLECTION || 'tournaments';
const META_KEYS = ['nextId', 'nextUserId', 'nextPartyId', 'nextInviteId', 'nextMatchId', 'nextSessionId', 'secret', 'invites'];
let mongo = null;
const saved = { tournaments: new Map(), users: new Map(), meta: '' };
let saveTimer = null;
let chain = Promise.resolve();

const unId = d => { const o = Object.assign({}, d); delete o._id; return o; };
const metaOf = () => { const o = {}; META_KEYS.forEach(k => { o[k] = db[k]; }); return o; };

async function connectMongo() {
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(MONGO_URL);
  await client.connect();
  const d = client.db(MONGO_DB);
  mongo = {
    client,
    tournaments: d.collection(MONGO_COLLECTION),
    users: d.collection(MONGO_COLLECTION + '_users'),
    meta: d.collection(MONGO_COLLECTION + '_meta')
  };
}

async function loadFromMongo() {
  const [meta, ts, us] = await Promise.all([
    mongo.meta.findOne({ _id: 'meta' }),
    mongo.tournaments.find({}).toArray(),
    mongo.users.find({}).toArray()
  ]);
  if (!meta && !ts.length && !us.length) return false;
  db = Object.assign(
    { nextId: 1, nextUserId: 1, nextPartyId: 1, nextInviteId: 1, nextMatchId: 1, nextSessionId: 1, invites: [], secret: '' },
    meta ? unId(meta) : {},
    { tournaments: ts.map(unId).sort((x, y) => x.id - y.id), users: us.map(unId).sort((x, y) => x.id - y.id) }
  );
  db.tournaments.forEach(t => saved.tournaments.set(t.id, JSON.stringify(t)));
  db.users.forEach(u => saved.users.set(u.id, JSON.stringify(u)));
  saved.meta = JSON.stringify(metaOf());
  return true;
}

async function doFlush() {
  if (!mongo) return;
  const tOps = [];
  const tDone = [];
  const ids = new Set();
  db.tournaments.forEach(t => {
    ids.add(t.id);
    const j = JSON.stringify(t);
    if (saved.tournaments.get(t.id) !== j) {
      tOps.push({ replaceOne: { filter: { _id: t.id }, replacement: Object.assign({ _id: t.id }, t), upsert: true } });
      tDone.push([t.id, j]);
    }
  });
  const gone = Array.from(saved.tournaments.keys()).filter(id => !ids.has(id));
  gone.forEach(id => tOps.push({ deleteOne: { filter: { _id: id } } }));
  if (tOps.length) await mongo.tournaments.bulkWrite(tOps, { ordered: false });
  tDone.forEach(x => saved.tournaments.set(x[0], x[1]));
  gone.forEach(id => saved.tournaments.delete(id));

  const uOps = [];
  const uDone = [];
  db.users.forEach(u => {
    const j = JSON.stringify(u);
    if (saved.users.get(u.id) !== j) {
      uOps.push({ replaceOne: { filter: { _id: u.id }, replacement: Object.assign({ _id: u.id }, u), upsert: true } });
      uDone.push([u.id, j]);
    }
  });
  if (uOps.length) await mongo.users.bulkWrite(uOps, { ordered: false });
  uDone.forEach(x => saved.users.set(x[0], x[1]));

  const mj = JSON.stringify(metaOf());
  if (mj !== saved.meta) {
    await mongo.meta.replaceOne({ _id: 'meta' }, Object.assign({ _id: 'meta' }, metaOf()), { upsert: true });
    saved.meta = mj;
  }
}
function flushMongo() {
  chain = chain.then(doFlush).catch(e => console.error('[mongo] save error:', e.message));
  return chain;
}

async function loadDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (MONGO_URL) {
    try {
      await connectMongo();
      if (await loadFromMongo()) { ensureDb(); return; }
      console.log('[mongo] database is empty, starting fresh (or importing the local file if it exists)');
    } catch (e) {
      console.error('[mongo] FAILED, using the local file (data is lost on every deploy):', e.message);
      mongo = null;
    }
  } else {
    console.warn('[warning] MONGO_URL is not set: tournaments are kept only on the Render disk and are lost on every deploy.');
  }
  if (fs.existsSync(DB_FILE)) {
    try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); ensureDb(); saveDb(); return; }
    catch (e) { console.error('[db] corrupted file, creating a backup and starting over:', e.message);
      fs.copyFileSync(DB_FILE, DB_FILE + '.corrupt-' + Date.now()); }
  }
  seed();
  ensureDb();
  saveDb();
}
function saveDb() {
  if (mongo) {
    if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; flushMongo(); }, 300);
    return;
  }
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}
function seed() {
  db = { nextId: 1, tournaments: [] };
}
function withId(t) { t.id = db.nextId++; return t; }

const str = (v, d = '', max = 2000) => (v == null ? d : String(v).trim().slice(0, max));
const int = (v, d = 0, min = -1e9, max = 1e9) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d; };
const color = (v, d) => (/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(String(v || '')) ? String(v) : d);
const iso = (v, d) => { const t = new Date(v); return v && !isNaN(t) ? t.toISOString() : d; };


function prizeValue(v) {
  if (v && typeof v === 'object') {
    const f = [v.gems, v.gem, v.gemas, v.amount, v.value, v.prize, v.total, v.quantity, v.qtd].find(x => x !== undefined && x !== '');
    return int(f, 0, 0);
  }
  return int(String(v == null ? 0 : v).replace(/[^0-9-]/g, ''), 0, 0);
}
function parsePrizes(src) {
  const out = {};
  if (typeof src === 'string') {
    try { src = JSON.parse(src); } catch (e) {
      src = src.split(/[,;\n]+/).map(x => x.split(/[:=]/)).filter(x => x.length === 2).map(x => ({ place: x[0], gems: x[1] }));
    }
  }
  if (Array.isArray(src)) {
    src.forEach((p, idx) => {
      if (p == null) return;
      if (typeof p !== 'object') { out[idx + 1] = prizeValue(p); return; }
      const place = int(p.place !== undefined ? p.place : (p.position !== undefined ? p.position : (p.to !== undefined ? p.to : p.pos)), idx + 1);
      if (place > 0) out[place] = prizeValue(p);
    });
  } else if (src && typeof src === 'object') {
    Object.keys(src).forEach(k => { const place = int(k, 0); if (place > 0) out[place] = prizeValue(src[k]); });
  }
  return out;
}

function normalize(i, old) {
  i = i || {};
  const o = old || {};
  const pick = (k, d) => (i[k] !== undefined ? i[k] : (o[k] !== undefined ? o[k] : d));

  const phasesIn = Array.isArray(pick('phases', null)) ? pick('phases', []) : [{ type: 2, rounds: [{ maxLength: 10, winScore: 1 }] }];
  const phases = phasesIn.slice(0, 10).map((p, pi) => {
    const roundsIn = Array.isArray(p.rounds) && p.rounds.length ? p.rounds : [{ maxLength: 10, winScore: 1 }];
    return {
      id: pi + 1,
      type: int(p.type, 2, 1, 5),
      maxLoses: int(p.maxLoses, 1, 0, 99),
      maxTeams: int(p.maxTeams, int(p.maxPlayers, 128, 1, 100000), 1, 100000),
      maxPlayers: int(p.maxPlayers, 128, 1, 100000),
      rounds: roundsIn.slice(0, 30).map((r, ri) => ({
        id: ri + 1, maxLength: int(r.maxLength, 10, 5, 600), winScore: int(r.winScore, 1, 0, 99), qualify: int(r.qualify, 0, 0, 1000)
      }))
    };
  });

  const prizePool = parsePrizes((['prizePool', 'prizes', 'prize_pool', 'prizepool', 'rewards'].map(k => i[k]).find(v => v !== undefined)) !== undefined
    ? ['prizePool', 'prizes', 'prize_pool', 'prizepool', 'rewards'].map(k => i[k]).find(v => v !== undefined)
    : pick('prizePool', {}));

  const startsAt = iso(pick('startsAt', null), new Date(Date.now() + 3600000).toISOString());
  const endsAtRaw = pick('endsAt', null);
  const t = {
    id: o.id,
    name: str(pick('name', ''), 'New tournament', 80) || 'New tournament',
    description: str(pick('description', ''), '', 1200),
    additionalDescription: str(pick('additionalDescription', ''), '', 1200),
    imageUrl: str(pick('imageUrl', ''), '', 500),
    iconUrl: str(pick('iconUrl', ''), '', 500),
    sponsorName: str(pick('sponsorName', ''), '', 80),
    sponsorImageUrl: str(pick('sponsorImageUrl', ''), '', 500),
    streamUrl: str(pick('streamUrl', ''), '', 500),
    highlightsUrl: str(pick('highlightsUrl', ''), '', 500),
    themeColor: color(pick('themeColor', ''), '#F1B221'),
    themeSecondary: color(pick('themeSecondary', ''), '#FF6B35'),
    themeText: color(pick('themeText', ''), '#FFFFFF'),
    status: int(pick('status', 0), 0, 0, 5),
    autoStatus: !!pick('autoStatus', true),
    startsAt,
    endsAt: endsAtRaw ? iso(endsAtRaw, null) : null,
    maxPlayers: int(pick('maxPlayers', 128), 128, 2, 100000),
    partySize: int(pick('partySize', 1), 1, 1, 8),
    mapScene: str(pick('mapScene', ''), '', 300),
    regions: str(pick('regions', ''), '', 100).toLowerCase().split(',').map(x => x.trim()).filter(x => /^[a-z]{2,5}$/.test(x)).join(','),
    teamsPerMatch: int(pick('teamsPerMatch', 32), 32, 2, 64),
    entryFee: num(pick('entryFee', 0), 0),
    currentPhaseId: int(pick('currentPhaseId', 1), 1, 0, 10),
    phases,
    prizePool,
    signups: Array.isArray(o.signups) ? o.signups : [],
    parties: Array.isArray(o.parties) ? o.parties : [],
    run: o.run || null,
    autoCanceled: !!o.autoCanceled,
    auto: !!o.auto,
    autoKey: o.autoKey || '',
    expiresAt: o.expiresAt || null,
    checkins: o.checkins || {},
    createdAt: o.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  return t;
}

function totalMinutes(t) { return t.phases.reduce((a, p) => a + p.rounds.reduce((b, r) => b + r.maxLength, 0), 0) || 30; }
function endTime(t) { return t.endsAt ? new Date(t.endsAt) : new Date(new Date(t.startsAt).getTime() + totalMinutes(t) * 60000); }

function effectiveStatus(t, now = new Date()) {
  if (t.status === STATUS.Canceled) return STATUS.Canceled;
  if (!t.autoStatus) return t.status;
  if (now.getTime() < new Date(t.startsAt).getTime()) return STATUS.InvitationOpen;
  if (t.run && t.run.finished) return STATUS.Finished;
  if (t.run) return STATUS.Running;
  return STATUS.InvitationClose;
}

function runInfo(t) {
  if (!t.run) return null;
  const r = t.run;
  return {
    finished: !!r.finished,
    endReason: r.endReason || null,
    teams: r.teams ? r.teams.length : 0,
    matches: r.matches ? r.matches.length : 0,
    phase: r.phaseIdx === undefined ? null : r.phaseIdx + 1,
    round: r.roundIdx === undefined ? null : r.roundIdx + 1
  };
}

function toLegacy(t) {
  const st = effectiveStatus(t);
  return {
    id: String(t.id),
    name: t.name,
    description: t.description,
    max_players: t.maxPlayers,
    starts_at: t.startsAt,
    status: STATUS_STR[st],
    entry_fee: t.entryFee,
    theme_primary: t.themeColor,
    theme_secondary: t.themeSecondary,
    theme_text: t.themeText,
    banner_url: t.imageUrl,
    icon_url: t.iconUrl,
    sponsor_name: t.sponsorName,
    sponsor_image_url: t.sponsorImageUrl,
    current_players: t.signups.length
  };
}
function toDto(t) {
  const st = effectiveStatus(t);
  const prizePool = {};
  Object.keys(t.prizePool).sort((a, b) => a - b).forEach(k => { prizePool[k] = t.prizePool[k]; });
  return {
    id: t.id,
    tournamentName: t.name,
    description: t.description,
    additionalDescription: t.additionalDescription,
    imageUrl: t.imageUrl,
    iconUrl: t.iconUrl,
    sponsorName: t.sponsorName,
    sponsorImageUrl: t.sponsorImageUrl,
    themeColor: t.themeColor,
    status: st,
    currentPhaseId: st === STATUS.Running ? Math.max(1, t.currentPhaseId) : (st === STATUS.Finished ? t.phases.length : 0),
    phaseCount: t.phases.length,
    time: String(Math.floor(new Date(t.startsAt).getTime() / 1000)),
    currentInvites: t.signups.length,
    maxInvites: t.maxPlayers,
    entryFee: t.entryFee,
    partySize: t.partySize,
    phases: t.phases.map(p => ({ id: p.id, type: p.type, maxLoses: p.maxLoses, maxTeams: p.maxTeams, maxPlayers: p.maxPlayers,
      rounds: p.rounds.map(r => ({ id: r.id, maxLength: r.maxLength, winScore: r.winScore })) })),
    prizePool,
    prizes: Object.keys(prizePool).sort((a, b) => a - b).map(k => ({ place: int(k), gems: prizePool[k] }))
  };
}
function toAdmin(t) {
  return Object.assign({}, t, { signups: undefined, parties: undefined, run: undefined, checkins: undefined, signupCount: t.signups.length, runInfo: runInfo(t), effectiveStatus: effectiveStatus(t),
    endsAtComputed: endTime(t).toISOString(), totalMinutes: totalMinutes(t) });
}

function send(res, code, body, headers) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Game-Id, X-Admin-Key, BACKBONE_APP_ID, ACCESS_TOKEN',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS'
  }, headers || {}));
  res.end(data);
}
const fail = (res, code, message, errCode) => send(res, code, { code: errCode == null ? code : errCode, message });

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > 1e6) { reject(new Error('payload too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const ct = (req.headers['content-type'] || '').toLowerCase();
      try {
        if (!raw) return resolve({});
        if (ct.includes('application/json')) return resolve(JSON.parse(raw));
        if (ct.includes('application/x-www-form-urlencoded')) return resolve(Object.fromEntries(new URLSearchParams(raw)));
        if (ct.includes('multipart/form-data')) {
          const out = {}; const re = /name="([^"]+)"\r?\n\r?\n([\s\S]*?)\r?\n--/g; let m;
          while ((m = re.exec(raw))) out[m[1]] = m[2];
          return resolve(out);
        }
        try { resolve(JSON.parse(raw)); } catch (_) { resolve({}); }
      } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function adminOk(req) {
  if (!ADMIN_KEY) return true;
  const a = Buffer.from(String(req.headers['x-admin-key'] || ''));
  const b = Buffer.from(ADMIN_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const ACCESS_TTL_MS = 3600 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 3600 * 1000;

function signToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', db.secret).update(body).digest('base64url');
  return body + '.' + sig;
}
function readToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac('sha256', db.secret).update(parts[0]).digest('base64url');
  const a = Buffer.from(parts[1]);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { return JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); } catch (e) { return null; }
}
function issueAccess(user) {
  const exp = Date.now() + ACCESS_TTL_MS;
  return { accessToken: signToken({ u: user.id, t: 'a', e: exp }), expireAt: new Date(exp).toISOString() };
}
function issueRefresh(user, deviceId) {
  return signToken({ u: user.id, t: 'r', d: String(deviceId || ''), e: Date.now() + REFRESH_TTL_MS });
}
function authUser(req, body) {
  const token = req.headers['access_token'] || (body && body.accessToken);
  const payload = readToken(token);
  if (!payload || payload.t !== 'a' || payload.e <= Date.now()) return null;
  return db.users.find(u => u.id === payload.u) || null;
}
function findOrCreateUser(externalId, nick) {
  let user = db.users.find(u => u.externalId === externalId);
  if (!user) {
    const id = db.nextUserId++;
    user = { id, externalId, nick: nick || 'Player', nickHash: 1000 + (id % 9000), createdAt: new Date().toISOString() };
    db.users.push(user);
    saveDb();
  } else if (nick && user.nick !== nick) {
    user.nick = nick;
    saveDb();
  }
  return user;
}

const GRACE_MS = 15000;
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const nickOf = id => { const u = db.users.find(x => x.id === id); return u ? u.nick : 'Player'; };
const WAIT_MS = 7 * 60000;
const lenOf = r => Math.max(9, r.maxLength);
const minGameOf = r => Math.max(1, Math.min(2, lenOf(r) - 1));

function buildPlan(t, teamCount) {
  const plan = [];
  let n = Math.max(1, teamCount);
  t.phases.forEach((p, pi) => p.rounds.forEach((r, ri) => {
    const last = pi === t.phases.length - 1 && ri === p.rounds.length - 1;
    const matches = Math.ceil(n / t.teamsPerMatch);
    const minTeams = Math.floor(n / matches);
    const maxTeams = Math.ceil(n / matches);
    const k = last ? 1 : (r.qualify > 0 ? r.qualify : Math.max(1, Math.floor(minTeams / 2)));
    plan.push({ phaseId: p.id, roundId: r.id, teams: n, matches, maxTeams, minTeams, k });
    n = Math.max(1, Math.min(n, matches * k));
  }));
  return plan;
}
function roundEntry(t, phaseId, roundId) {
  if (t.run && t.run.entries && t.run.entries[phaseId + '_' + roundId]) return t.run.entries[phaseId + '_' + roundId];
  const n = t.run && t.run.teams ? t.run.teams.length : Math.max(1, t.parties.filter(p => p.members.length).length);
  return buildPlan(t, n).find(e => e.phaseId === phaseId && e.roundId === roundId);
}

function createRound(t, now) {
  const run = t.run;
  const p = t.phases[run.phaseIdx];
  const r = p.rounds[run.roundIdx];
  const last = run.phaseIdx === t.phases.length - 1 && run.roundIdx === p.rounds.length - 1;
  const n = run.teams.length;
  const m = Math.ceil(n / t.teamsPerMatch);
  const minTeams = Math.floor(n / m);
  const k = last ? 1 : (r.qualify > 0 ? r.qualify : Math.max(1, Math.floor(minTeams / 2)));
  run.entries[p.id + '_' + r.id] = { phaseId: p.id, roundId: r.id, teams: n, matches: m, maxTeams: Math.ceil(n / m), minTeams, k };
  const groups = Array.from({ length: m }, () => []);
  shuffle(run.teams.slice()).forEach((pid, i) => groups[i % m].push(pid));
  run.matches = groups.map((g, idx) => ({
    id: db.nextMatchId++,
    secret: crypto.randomBytes(8).toString('hex'),
    phaseId: p.id, roundId: r.id, groupId: 1, matchId: idx + 1,
    status: 1,
    roundStart: now,
    startDeadline: now + WAIT_MS,
    roundEnd: now + WAIT_MS + minGameOf(r) * 60000 + 15000,
    deadline: now + WAIT_MS,
    teams: g.map((pid, ti) => {
      const party = t.parties.find(x => x.id === pid);
      return { teamId: ti + 1, partyId: pid, members: party ? party.members.slice() : [], points: 0, winner: false, rank: 0 };
    }),
    checked: {},
    played: 0,
    sessionId: 0,
    k
  }));
  run.history.push(...run.matches);
  run.roundStart = now;
  t.currentPhaseId = p.id;
}

function startRun(t, now) {
  const parties = [];
  t.signups.forEach(k => {
    if (!/^\d+$/.test(String(k))) return;
    const uid = parseInt(k, 10);
    const party = ensureParty(t, { id: uid });
    if (!parties.includes(party)) parties.push(party);
  });
  t.run = { phaseIdx: 0, roundIdx: 0, teams: parties.map(p => p.id), entries: {}, matches: [], history: [], elim: {}, finished: false, winners: [], places: {}, startedAt: now, phaseStart: now, roundStart: now, seq: 0 };
  console.log('[run] tournament ' + t.id + ' "' + t.name + '" started with ' + parties.length + ' registered player(s) out of ' + t.signups.length + ' signup(s)');
  if (!parties.length) {
    finishRun(t, now, [], 'no registered players at start time');
    t.status = STATUS.Canceled;
    t.autoCanceled = true;
    return;
  }
  createRound(t, now);
}

function finishRun(t, now, winnerTeams, reason) {
  const run = t.run;
  run.finished = true;
  run.endReason = reason || (winnerTeams.length ? 'completed' : 'no qualified players');
  run.finishedAt = now;
  run.matches = run.matches || [];
  const winnerSet = new Set(winnerTeams);
  const places = {};
  let place = 1;
  const setPlace = (partyId, pl) => {
    const party = t.parties.find(x => x.id === partyId);
    if (party) party.members.forEach(uid => { places[uid] = pl; });
  };
  winnerTeams.forEach(pid => setPlace(pid, 1));
  place = 1 + winnerTeams.length;
  Object.keys(run.elim).map(k => ({ pid: parseInt(k, 10), e: run.elim[k] }))
    .filter(x => !winnerSet.has(x.pid))
    .sort((a, b) => (b.e.seq - a.e.seq) || (a.e.rank - b.e.rank))
    .forEach(x => { setPlace(x.pid, place++); });
  run.places = places;
  run.winners = [].concat(...winnerTeams.map(pid => { const party = t.parties.find(x => x.id === pid); return party ? party.members : []; }));
  t.currentPhaseId = t.phases.length;
}

function finalizeRound(t, now) {
  const run = t.run;
  const qualified = [];
  run.matches.forEach(m => {
    m.teams.forEach(tm => {
      if (tm.winner) qualified.push(tm.partyId);
      else run.elim[tm.partyId] = { phaseId: m.phaseId, roundId: m.roundId, rank: tm.rank || 99, seq: ++run.seq };
    });
  });
  if (!qualified.length) return finishRun(t, now, [], run.matches.every(m => m.noShow) ? 'nobody joined the matches in time' : 'no qualified players');
  const p = t.phases[run.phaseIdx];
  if (run.roundIdx + 1 < p.rounds.length) {
    run.roundIdx += 1;
  } else if (run.phaseIdx + 1 < t.phases.length) {
    run.phaseIdx += 1;
    run.roundIdx = 0;
    run.phaseStart = now;
  } else {
    return finishRun(t, now, qualified);
  }
  run.teams = qualified;
  createRound(t, now);
}

function resolveMatch(t, m, placeByUser, now) {
  const teams = m.teams.map(tm => {
    const ps = tm.members.map(uid => placeByUser[uid]).filter(v => typeof v === 'number');
    return { tm, place: ps.length ? Math.min.apply(null, ps) : Infinity, checked: tm.members.some(uid => m.checked[uid]) };
  });
  teams.sort((a, b) => (a.place - b.place) || ((b.checked ? 1 : 0) - (a.checked ? 1 : 0)) || (a.tm.teamId - b.tm.teamId));
  const eligible = teams.some(x => isFinite(x.place)) ? teams.filter(x => isFinite(x.place)) : teams.filter(x => x.checked);
  const winners = new Set(eligible.slice(0, m.k).map(x => x.tm.teamId));
  teams.forEach((x, i) => {
    x.tm.rank = i + 1;
    x.tm.winner = winners.has(x.tm.teamId);
    x.tm.points = Math.max(0, teams.length - i);
  });
  m.played = 1;
  m.status = 5;
}

function tickTournament(t, now) {
  if (t.status === STATUS.Canceled || !t.autoStatus) return false;
  const start = new Date(t.startsAt).getTime();
  let changed = false;
  if (now < start + GRACE_MS) return false;
  if (!t.run) {
    const stale = now > start + 6 * 3600000;
    if (stale) { t.run = { finished: true, endReason: 'server was down for more than 6h after the start time', entries: {}, matches: [], history: [], elim: {}, winners: [], places: {}, phaseStart: start }; return true; }
    startRun(t, now);
    return true;
  }
  const run = t.run;
  if (run.finished) return false;
  run.matches.forEach(m => {
    if (m.status === 5 || m.status === 8) return;
    if (m.status < 2 && now >= m.startDeadline) {
      const anyChecked = m.teams.some(tm => tm.members.some(uid => m.checked[uid]));
      const firstRound = run.phaseIdx === 0 && run.roundIdx === 0;
      if (!anyChecked && firstRound && now < run.startedAt + 30 * 60000) {
        m.startDeadline = now + 60000;
        m.deadline = m.startDeadline;
        m.roundEnd = Math.max(m.roundEnd, m.startDeadline + 195000);
        changed = true;
      } else if (!anyChecked) { m.status = 8; m.noShow = true; m.teams.forEach(tm => { tm.rank = 99; }); changed = true; }
    }
    if (m.status >= 2 && m.status < 5 && now >= m.roundEnd + 240000) {
      resolveMatch(t, m, {}, now);
      changed = true;
    }
  });
  if (run.matches.length && run.matches.every(m => m.status === 5 || m.status === 8)) {
    finalizeRound(t, now);
    changed = true;
  }
  return changed;
}

function autoSlots(now) {
  const out = [];
  const zoned = new Date(now + AUTO_UTC_OFFSET_MIN * 60000);
  Object.keys(AUTO_SCHEDULE).forEach(name => {
    const cfg = AUTO_SCHEDULE[name];
    (cfg.times || []).forEach(time => {
      const m = /^(\d{1,2}):(\d{2})$/.exec(String(time));
      if (!m) return;
      for (let day = -1; day <= 1; day++) {
        const start = Date.UTC(zoned.getUTCFullYear(), zoned.getUTCMonth(), zoned.getUTCDate() + day, parseInt(m[1], 10), parseInt(m[2], 10)) - AUTO_UTC_OFFSET_MIN * 60000;
        out.push({ name, region: cfg.region, time, start, key: name + '|' + new Date(start).toISOString() });
      }
    });
  });
  return out.sort((a, b) => a.start - b.start);
}

function buildAutoTournament(slot) {
  const input = JSON.parse(JSON.stringify(AUTO_TEMPLATE));
  input.name = AUTO_TEMPLATE.name + ' - ' + slot.name;
  input.regions = slot.region;
  input.startsAt = new Date(slot.start).toISOString();
  const t = withId(normalize(input, null));
  t.auto = true;
  t.autoKey = slot.key;
  t.expiresAt = new Date(slot.start + AUTO_LIFETIME_MS).toISOString();
  return t;
}

function runAutoScheduler(now) {
  if (!AUTO_ENABLED) return false;
  let changed = false;
  const before = db.tournaments.length;
  db.tournaments = db.tournaments.filter(t => !(t.auto && t.expiresAt && now > new Date(t.expiresAt).getTime()));
  if (db.tournaments.length !== before) {
    console.log('[auto] removed ' + (before - db.tournaments.length) + ' expired tournament(s)');
    changed = true;
  }
  autoSlots(now).forEach(slot => {
    if (now < slot.start - AUTO_LEAD_MS || now >= slot.start) return;
    if (db.tournaments.some(t => t.autoKey === slot.key)) return;
    const t = buildAutoTournament(slot);
    db.tournaments.push(t);
    changed = true;
    console.log('[auto] created tournament #' + t.id + ' "' + t.name + '" starts at ' + t.startsAt + ' (region ' + slot.region + '), expires at ' + t.expiresAt);
  });
  return changed;
}

function tickAll() {
  const now = Date.now();
  let dirty = false;
  if (now - lastAutoCheck >= AUTO_CHECK_EVERY_MS) {
    lastAutoCheck = now;
    try { if (runAutoScheduler(now)) dirty = true; } catch (e) { console.error('[auto] scheduler error', e); }
  }
  db.tournaments.forEach(t => { try { if (tickTournament(t, now)) dirty = true; } catch (e) { console.error('tick', e); } });
  if (dirty) saveDb();
}

function checkIn(t, user) {
  const run = t.run;
  if (!run || run.finished) { t.checkins[user.id] = true; return; }
  const m = run.matches.find(x => x.status < 5 && x.teams.some(tm => tm.members.includes(user.id)));
  if (!m) { t.checkins[user.id] = true; return; }
  m.checked[user.id] = true;
  if (m.status < 2) { m.status = 2; m.deadline = m.roundEnd; }
  saveDb();
}

function userMatches(t, user) {
  if (!t.run || !t.run.history) return [];
  return t.run.history.filter(m => m.teams.some(tm => tm.members.includes(user.id)));
}
function matchJson(m) {
  return {
    id: String(m.id),
    secret: m.secret,
    deadline: new Date(m.deadline).toISOString(),
    matchid: m.matchId,
    phaseid: m.phaseId,
    groupid: m.groupId,
    roundid: m.roundId,
    playedgamecount: m.played,
    status: m.status,
    users: [].concat(...m.teams.map(tm => tm.members.map(uid => ({
      '@user-id': String(uid),
      '@team-id': String(tm.teamId),
      '@checked-in': m.checked[uid] ? '1' : '0',
      '@user-score': '0',
      '@team-score': '0',
      '@user-points': String(tm.points || 0),
      '@team-points': String(tm.points || 0),
      '@match-points': String(tm.points || 0),
      '@match-winner': tm.winner ? '1' : '0',
      '@nick': nickOf(uid)
    }))))
  };
}
function userPositions(t, user) {
  const out = [];
  if (!t.run || !t.run.history) return out;
  t.phases.forEach(p => {
    const ms = t.run.history.filter(m => m.phaseId === p.id && m.teams.some(tm => tm.members.includes(user.id)));
    if (!ms.length) return;
    const done = ms.filter(m => m.status === 5 || m.status === 8);
    let lost = 0;
    let points = 0;
    done.forEach(m => {
      const tm = m.teams.find(x => x.members.includes(user.id));
      points += tm.points || 0;
      if (!tm.winner) lost = 1;
    });
    out.push({ phaseid: p.id, rankposition: 1, sameposition: 0, matchloses: lost, totalpoints: points, totalrounds: done.length, groupid: 1 });
  });
  return out;
}
function findMatchById(id) {
  for (const t of db.tournaments) {
    if (!t.run || !t.run.history) continue;
    const m = t.run.history.find(x => x.id === id);
    if (m) return { t, m };
  }
  return null;
}
function findMatchBySession(sid) {
  for (const t of db.tournaments) {
    if (!t.run || !t.run.history) continue;
    const m = t.run.history.find(x => x.sessionId === sid);
    if (m) return { t, m };
  }
  return null;
}
const xmlAttr = (tag, name) => { const r = new RegExp('\\b' + name + '="([^"]*)"').exec(tag); return r ? r[1] : null; };
const xmlUsers = xml => (String(xml || '').match(/<user\b[^>]*>/g) || []).map(tag => ({ userId: parseInt(xmlAttr(tag, 'user-id'), 10), place: parseInt(xmlAttr(tag, 'place'), 10) }));

const totalRounds = t => t.phases.reduce((a, p) => a + p.rounds.length, 0);

const partyOf = (t, userId) => (t.parties || []).find(p => p.members.includes(userId)) || null;
const isClosed = t => effectiveStatus(t) !== STATUS.InvitationOpen && effectiveStatus(t) !== STATUS.NotStarted;

function newPartyCode(t) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    let code = '';
    for (let i = 0; i < 6; i++) code += chars[crypto.randomInt(chars.length)];
    if (!(t.parties || []).some(p => p.code === code)) return code;
  }
}
function removeFromTournament(t, userId) {
  console.log('[signup] REMOVED user#' + userId + ' tournament=' + t.id);
  t.signups = t.signups.filter(k => k !== String(userId));
  const p = partyOf(t, userId);
  if (!p) return;
  p.members = p.members.filter(m => m !== userId);
  if (!p.members.length) t.parties = t.parties.filter(x => x !== p);
  else if (p.leader === userId) p.leader = p.members[0];
}
function ensureParty(t, user) {
  let party = partyOf(t, user.id);
  if (!party) {
    party = { id: db.nextPartyId++, code: newPartyCode(t), leader: user.id, members: [user.id] };
    t.parties.push(party);
    saveDb();
  }
  return party;
}
function signUp(t, user) {
  if (isClosed(t)) { console.log('[signup] REJECTED (registration closed) user=' + user.nick + '#' + user.id + ' tournament=' + t.id); return 5; }
  if (t.signups.includes(String(user.id))) { console.log('[signup] already registered user=' + user.nick + '#' + user.id + ' tournament=' + t.id); return 1; }
  if (t.signups.length >= t.maxPlayers) { console.log('[signup] REJECTED (full) user=' + user.nick + '#' + user.id); return 6; }
  t.signups.push(String(user.id));
  ensureParty(t, user);
  saveDb();
  console.log('[signup] OK user=' + user.nick + '#' + user.id + ' extId=' + user.externalId + ' tournament=' + t.id + ' total=' + t.signups.length);
  return 1;
}
function joinParty(t, user, party) {
  if (isClosed(t)) return 6;
  const current = partyOf(t, user.id);
  if (current === party) return 1;
  if (party.members.length >= t.partySize) return 4;
  if (current) removeFromTournament(t, user.id);
  if (!t.signups.includes(String(user.id))) {
    if (t.signups.length >= t.maxPlayers) return 6;
    t.signups.push(String(user.id));
  }
  party.members.push(user.id);
  saveDb();
  return 1;
}
function partyUsers(party) {
  return party.members.map(id => {
    const u = db.users.find(x => x.id === id);
    return { userId: String(id), status: 1, checkIn: false, isPartyLeader: party.leader === id, nick: u ? u.nick : 'Player' };
  });
}

function phaseEndMs(t, start) {
  if (!t.run) return start.getTime();
  if (t.run.finished) return Date.now();
  const p = t.phases[t.run.phaseIdx];
  const planned = (t.run.phaseStart || start.getTime()) + p.rounds.reduce((a, r) => a + lenOf(r), 0) * 60000;
  const latest = (t.run.matches || []).reduce((a, m) => Math.max(a, m.roundEnd || 0, m.deadline || 0), 0);
  return Math.max(planned, latest + 120000, Date.now() + 300000);
}
function toGame(t, user) {
  const st = effectiveStatus(t);
  const start = new Date(t.startsAt);
  const o = {
    id: String(t.id),
    type: 0,
    currentphaseid: t.run ? (t.run.finished ? t.phases.length : t.run.phaseIdx + 1) : (st === STATUS.Finished ? t.phases.length : 0),
    status: st,
    tournamenttime: start.toISOString(),
    season: 1,
    seasonpart: 1,
    invitationopens: new Date(start.getTime() - 7 * 86400000).toISOString(),
    invitationcloses: start.toISOString(),
    openregistration: 0,
    maxinvites: t.maxPlayers,
    partysize: t.partySize,
    currentinvites: t.signups.length,
    phasecount: t.phases.length,
    roundcount: totalRounds(t),
    name: t.name,
    currentphasestarted: new Date(t.run && t.run.phaseStart ? t.run.phaseStart : start).toISOString(),
    nextphase: new Date(phaseEndMs(t, start)).toISOString(),
    'theme-color': t.themeColor,
    highlightsurl: t.highlightsUrl || '',
    streamurl: t.streamUrl || '',
    isAdministrator: false
  };
  if (t.imageUrl) o.image = t.imageUrl;
  if (t.iconUrl) o.icon = t.iconUrl;
  if (t.sponsorName) o.sponsorname = t.sponsorName;
  if (t.sponsorImageUrl) o.sponsorimage = t.sponsorImageUrl;
  if (user && t.signups.includes(String(user.id))) {
    o.inviteId = String(user.id);
    o.inviteStatus = 1;
    const party = ensureParty(t, user);
    o.invitePartyId = String(party.id);
    o.inviteIsPartyLeader = party.leader === user.id;
    o.invitePartyCode = party.code;
    o.checkIn = !!t.checkins[user.id];
    if (t.run && t.run.finished && t.run.places[user.id]) o.userPlace = t.run.places[user.id];
  }
  return o;
}
function toGameFull(t, user) {
  const o = toGame(t, user);
  const text = v => [{ '#text': [{ value: String(v || '') }] }];
  const prizeKeys = Object.keys(t.prizePool).sort((a, b) => a - b);
  const feeItems = t.entryFee > 0 ? itemIds().map((gid, i) => ({ '@id': String(i + 1), '@type': '1', '@amount': String(Math.round(t.entryFee)), '@add-to-pot': '0', '@external-id': gid })) : [];
  const invitation = {};
  if (t.regions) invitation.requirements = [{ 'custom-requirement': [{ '@name': 'server_region', '@value': t.regions }] }];
  if (feeItems.length) invitation['entry-fee'] = [{ item: feeItems }];
  o.data = {
    'tournament-data': {
      'invitation-setting': [invitation],
      'rules-setting': [{
        phase: t.phases.map(p => {
          const e0 = roundEntry(t, p.id, p.rounds[0].id);
          const cur = t.run && !t.run.finished && t.phases[t.run.phaseIdx] === p ? roundEntry(t, p.id, p.rounds[t.run.roundIdx].id) : e0;
          return {
            '@id': String(p.id),
            '@type': String(p.type),
            '@max-players': String(p.maxTeams),
            '@max-loses': String(p.maxLoses),
            '@min-teams-per-match': '1',
            '@max-teams-per-match': String(cur.maxTeams),
            '@min-checkins-per-team': '1',
            round: p.rounds.map(r => {
              const e = roundEntry(t, p.id, r.id);
              return {
                '@id': String(r.id),
                '@max-length': String(lenOf(r)),
                '@win-score': String(Math.max(1, r.winScore)),
                '@min-length': String(minGameOf(r)),
                '@max-game-count': '1',
                '@match-point-distribution': Array.from({ length: e.k }, () => '1').join(',')
              };
            })
          };
        })
      }],
      'prize-setting': [{
        reward: prizeKeys.map(k => ({
          '@position': String(k),
          item: prizeItems(t.prizePool[k], parseInt(k, 10), parseInt(prizeKeys[0], 10))
        }))
      }],
      'description-data': [{
        language: [{
          '@code': 'en',
          name: text(t.name),
          description: text(t.description),
          'additional-description': text(t.additionalDescription)
        }]
      }]
    }
  };
  const props = [];
  if (t.mapScene) props.push({ '@name': 'override_level', '@value': t.mapScene.split(',').map(x => x.trim()).filter(Boolean).join(',') });
  if (props.length) o.data['tournament-data']['property-setting'] = [{ properties: [{ property: props }] }];
  if (t.run && t.run.finished && t.run.winners.length) {
    o.data['tournament-data']['winner-data'] = [{ user: t.run.winners.map(uid => ({ '@user-id': String(uid), '@nick': nickOf(uid) })) }];
  }
  return o;
}

function buildScores(t, phaseId) {
  const hist = (t.run && t.run.history ? t.run.history : []).filter(m => m.phaseId === phaseId);
  const byParty = {};
  hist.forEach(m => {
    const done = m.status === 5 || m.status === 8;
    m.teams.forEach(tm => {
      const r = byParty[tm.partyId] = byParty[tm.partyId] || { partyId: tm.partyId, wins: 0, loses: 0, rounds: 0, points: 0, checked: false, members: tm.members };
      if (done) { r.rounds++; r.points += tm.points || 0; if (tm.winner) r.wins++; else r.loses++; }
      if (tm.members.some(u => m.checked[u])) r.checked = true;
      r.members = tm.members;
    });
  });
  const rows = Object.values(byParty);
  const finishedLast = !!(t.run && t.run.finished) && phaseId === t.phases.length;
  const placeOf = r => (finishedLast && t.run.places ? t.run.places[r.members[0]] : 0) || 0;
  rows.sort((a, b) => finishedLast ? ((placeOf(a) || 999) - (placeOf(b) || 999)) || (a.partyId - b.partyId) : (b.wins - a.wins) || (b.points - a.points) || (a.partyId - b.partyId));
  return rows.map((r, i) => ({
    partyid: String(r.partyId), phaseid: phaseId, groupid: 1,
    checkin: !!(r.checked || r.wins > 0), position: placeOf(r) || i + 1,
    totalpoints: r.points, matchwins: r.wins, matchloses: r.loses, gamewins: r.wins, gameloses: r.loses,
    stat1sum: 0, stat2sum: 0, loseweight: 0, totalrounds: r.rounds, seed: i + 1,
    users: r.members.map(u => ({ '@user-id': String(u), '@status': '1', '@checked-in': '1', '@is-party-leader': '0', '@nick': nickOf(u) }))
  }));
}
const paginated = (list, body) => {
  const maxResults = int(body.maxResults, 25, 1, 100);
  const page = int(body.page, 1, 1, 100000);
  return {
    items: list.slice((page - 1) * maxResults, page * maxResults),
    pagination: { totalResultCount: list.length, maxResults, currentPage: page }
  };
};

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const q = Object.fromEntries(url.searchParams);

  if (req.method === 'OPTIONS') return send(res, 204, '');

  if (req.method === 'GET' && (p === '/' || p === '/admin' || p === '/index.html')) {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(html);
  }

  if (p.startsWith('/admin/api')) {
    if (p === '/admin/api/schedule') {
      const now = Date.now();
      const upcoming = autoSlots(now).filter(s => s.start > now - 3600000 && s.start < now + 36 * 3600000).map(s => ({
        group: s.name, region: s.region, startsAt: new Date(s.start).toISOString(), appearsAt: new Date(s.start - AUTO_LEAD_MS).toISOString(),
        created: db.tournaments.some(t => t.autoKey === s.key)
      }));
      return send(res, 200, { enabled: AUTO_ENABLED, utcOffsetMinutes: AUTO_UTC_OFFSET_MIN, leadMinutes: AUTO_LEAD_MS / 60000, lifetimeHours: AUTO_LIFETIME_MS / 3600000, schedule: AUTO_SCHEDULE, upcoming });
    }
    if (p === '/admin/api/storage') {
      return send(res, 200, { mongo: !!mongo, database: mongo ? MONGO_DB : null, collection: mongo ? MONGO_COLLECTION : null, tournaments: db.tournaments.length, users: db.users.length, notice: mongo ? 'ok: tournaments are saved in MongoDB' : 'NO MONGO: tournaments are lost on every deploy (check MONGO_URL and that the mongodb package is in package.json)' });
    }
    if (p === '/admin/api/gem-debug') {
      if (q.on === '1') gemDebug = true; else if (q.on === '0') gemDebug = false;
      return send(res, 200, { gemDebug, howToRead: 'number in game = index*1000000 + 1st place prize. Example: 22001000 => index 22 => ' + JSON.stringify(DEBUG_IDS[21]), indexes: DEBUG_IDS.map((g, i) => (i + 1) + '=' + JSON.stringify(g)).join('  ') });
    }
    if (p === '/admin/api/auth') return send(res, 200, { required: !!ADMIN_KEY, ok: adminOk(req) });
    if (!adminOk(req)) return fail(res, 401, 'Invalid admin key.', 1);
    const m = p.match(/^\/admin\/api\/tournaments(?:\/(\d+))?(?:\/(duplicate|reset-signups|matches|prizes))?$/);
    if (!m) return fail(res, 404, 'Admin route not found.');
    const id = m[1] ? parseInt(m[1], 10) : null;
    const find = () => db.tournaments.find(t => t.id === id);

    if (req.method === 'GET' && !id) {
      const list = db.tournaments.slice().sort((a, b) => new Date(b.startsAt) - new Date(a.startsAt)).map(toAdmin);
      return send(res, 200, { tournaments: list, serverTime: new Date().toISOString() });
    }
    if (req.method === 'GET' && id && m[2] === 'prizes') {
      const t = find(); if (!t) return fail(res, 404, 'Tournament does not exist.');
      const total = Object.keys(t.prizePool).reduce((a, k) => a + t.prizePool[k], 0);
      return send(res, 200, { savedOnServer: t.prizePool, totalGems: total, notice: total > 0 ? 'ok: the game will show the prizepool' : 'EMPTY: no prize is saved for this tournament, so the game shows a blank prizepool', gemIdsSentToGame: GEM_IDS });
    }
    if (req.method === 'POST' && id && m[2] === 'prizes') {
      const t = find(); if (!t) return fail(res, 404, 'Tournament does not exist.');
      const body = await readBody(req);
      t.prizePool = parsePrizes(body.prizes !== undefined ? body.prizes : (body.prizePool !== undefined ? body.prizePool : body));
      saveDb();
      return send(res, 200, { savedOnServer: t.prizePool });
    }
    if (req.method === 'GET' && id && m[2] === 'matches') {
      const t = find(); if (!t) return fail(res, 404, 'Tournament does not exist.');
      const hist = t.run && t.run.history ? t.run.history : [];
      const rounds = {};
      hist.forEach(mt => {
        const key = 'phase ' + mt.phaseId + ' / round ' + mt.roundId;
        (rounds[key] = rounds[key] || []).push({
          match: mt.matchId, status: mt.status, noShow: !!mt.noShow,
          teams: mt.teams.map(tm => ({ team: tm.teamId, winner: tm.winner, position: tm.rank, players: tm.members.map(u => ({ id: u, nick: nickOf(u), joined: !!mt.checked[u] })) }))
        });
      });
      return send(res, 200, { finished: !!(t.run && t.run.finished), endReason: t.run && t.run.endReason, champions: t.run && t.run.winners ? t.run.winners.map(nickOf) : [], rounds: rounds });
    }
    if (req.method === 'GET' && id) { const t = find(); return t ? send(res, 200, { tournament: toAdmin(t), legacy: toLegacy(t), dto: toDto(t) }) : fail(res, 404, 'Tournament does not exist.'); }

    const body = await readBody(req);
    if (req.method === 'POST' && !id) { const t = withId(normalize(body, null)); db.tournaments.push(t); saveDb(); return send(res, 201, { tournament: toAdmin(t) }); }
    if (req.method === 'POST' && id && m[2] === 'duplicate') {
      const src = find(); if (!src) return fail(res, 404, 'Tournament does not exist.');
      const copy = withId(normalize(Object.assign({}, JSON.parse(JSON.stringify(src)), { name: src.name + ' (copy)', signups: [] }), null));
      db.tournaments.push(copy); saveDb(); return send(res, 201, { tournament: toAdmin(copy) });
    }
    if (req.method === 'POST' && id && m[2] === 'reset-signups') { const t = find(); if (!t) return fail(res, 404, 'Tournament does not exist.'); t.signups = []; t.parties = []; t.run = null; t.checkins = {}; if (t.autoCanceled) { t.status = STATUS.NotStarted; t.autoCanceled = false; } saveDb(); return send(res, 200, { tournament: toAdmin(t) }); }
    if (req.method === 'PUT' && id) {
      const i = db.tournaments.findIndex(t => t.id === id); if (i < 0) return fail(res, 404, 'Tournament does not exist.');
      db.tournaments[i] = normalize(body, db.tournaments[i]); saveDb(); return send(res, 200, { tournament: toAdmin(db.tournaments[i]) });
    }
    if (req.method === 'DELETE' && id) {
      const i = db.tournaments.findIndex(t => t.id === id); if (i < 0) return fail(res, 404, 'Tournament does not exist.');
      db.tournaments.splice(i, 1); saveDb(); return send(res, 200, { deleted: id });
    }
    return fail(res, 405, 'Method not allowed.');
  }

  if (p.startsWith('/api/v1/') || p.startsWith('/api/v2/')) {
    const route = p.slice('/api/vN/'.length);
    const gid = req.headers['backbone_app_id'] || req.headers['x-game-id'] || q.gameId;
    if (gid && gid !== GAME_ID) console.log('[gameId] recebido: ' + String(gid).slice(0, 80));

    if (route === 'ping') return send(res, 200, { ok: true, game: GAME_ID, time: new Date().toISOString() });

    const body = req.method === 'POST' ? await readBody(req) : {};
    const sorted = () => db.tournaments.slice().sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));

    if (route === 'tournamentGetListLegacy') return send(res, 200, { tournaments: sorted().map(toLegacy) });
    if (route === 'sgpast/tournaments' || route === 'tournamentGetListFull') return send(res, 200, { tournaments: sorted().map(toDto) });
    if (route === 'tournamentGetDataLegacy' || route === 'sgpast/tournament') {
      const lt = db.tournaments.find(x => x.id === parseInt(q.tournamentId || body.tournamentId, 10));
      if (!lt) return fail(res, 404, 'Tournament not found.');
      return send(res, 200, route === 'sgpast/tournament' ? toDto(lt) : toLegacy(lt));
    }

    if (route === 'userLoginExternal') {
      const externalId = str(body.userId, '', 200);
      if (!externalId) return fail(res, 400, 'Missing userId.', 2);
      const user = findOrCreateUser(externalId, str(body.nickName, 'Player', 40));
      const access = issueAccess(user);
      return send(res, 200, { accessToken: access.accessToken, refreshToken: issueRefresh(user, body.deviceId), expireAt: access.expireAt });
    }
    if (route === 'refreshAccessToken') {
      const payload = readToken(body.refreshToken);
      const user = payload && payload.t === 'r' && payload.e > Date.now() && payload.d === String(body.deviceId || '')
        ? db.users.find(u => u.id === payload.u) : null;
      if (!user) return fail(res, 401, 'Invalid refresh token.', 10);
      const access = issueAccess(user);
      return send(res, 200, { accessToken: access.accessToken, expireAt: access.expireAt });
    }

    const user = authUser(req, body);
    if (!user) return fail(res, 401, 'Invalid or expired access token.', 8);
    tickAll();
    if (/^(tournament|gameSession)/.test(route) && route !== 'tournamentGetList') {
      const lt = db.tournaments.find(x => x.id === parseInt(q.tournamentId || body.tournamentId, 10));
      const lm = lt && lt.run && lt.run.history ? lt.run.history.filter(m => m.teams.some(tm => tm.members.includes(user.id))).pop() : null;
      console.log('[api]', new Date().toISOString().slice(11, 19), route, 'user=' + user.nick + '#' + user.id, 'ready=' + (body.readyForNextMatch || '-'), lm ? 'match=' + lm.id + ' r' + lm.roundId + ' st=' + lm.status : 'no-match');
    }

    if (route === 'userGet') {
      const now = Date.now();
      return send(res, 200, {
        ban: false,
        createdAt: user.createdAt,
        nick: user.nick,
        nickhashnumber: user.nickHash,
        id: String(user.id),
        logins: [{ platformType: 7, platformId: user.externalId }],
        currencies: [],
        rank: 0,
        worldrank: 0,
        lastsync: new Date(now).toISOString(),
        remainingReports: 5,
        reportsResetAt: new Date(now + 86400000).toISOString(),
        seasonid: '1',
        season: 1,
        seasonday: 1,
        csseed: '1',
        psseed: '1',
        seasonseedend: new Date(now + 30 * 86400000).toISOString(),
        seasonprogress: 0,
        properties: [{ '@name': 'required_version', '@value': REQUIRED_VERSION }],
        ntfupdatedat: null
      });
    }
    if (route === 'userChangeNick') {
      user.nick = str(body.nickName, user.nick, 40) || user.nick;
      saveDb();
      return send(res, 200, { nickName: user.nick, nickNameHash: user.nickHash });
    }
    if (route === 'notificationGetActive') return send(res, 200, { notifications: [] });

    if (route === 'tournamentGetList') {
      const page = paginated(sorted(), body);
      return send(res, 200, { tournaments: page.items.map(t => toGameFull(t, user)), pagination: page.pagination });
    }

    const tid = parseInt(q.tournamentId || body.tournamentId, 10);
    const t = db.tournaments.find(x => x.id === tid);

    if (route === 'tournamentGetData') {
      if (!t) return fail(res, 404, 'Tournament not found.');
      if (String(body.readyForNextMatch) === '1' && t.signups.includes(String(user.id))) checkIn(t, user);
      const out = { tournamentData: [toGameFull(t, user)] };
      const mine = userMatches(t, user);
      out.userMatch = mine.length ? matchJson(mine[mine.length - 1]) : null;
      if (String(body.getAllData) === '1') {
        out.userMatches = mine.map(matchJson);
        out.userPosition = userPositions(t, user);
      }
      const myParty = t.signups.includes(String(user.id)) ? partyOf(t, user.id) : null;
      if (myParty) out.party = partyUsers(myParty);
      return send(res, 200, out);
    }
    if (route === 'tournamentSignup') {
      if (!t) return fail(res, 404, 'Tournament not found.');
      const status = signUp(t, user);
      return send(res, 200, status === 1 ? { status: 1, inviteId: String(user.id), inviteStatus: 1 } : { status, inviteId: null, inviteStatus: -1 });
    }
    if (route === 'tournamentProcessInvite') {
      if (!t) return fail(res, 404, 'Tournament not found.');
      if (String(body.action) === '2') {
        if (isClosed(t)) return send(res, 200, { status: 5, inviteId: String(user.id), inviteStatus: 1 });
        removeFromTournament(t, user.id);
        saveDb();
        return send(res, 200, { status: 1, inviteId: String(user.id), inviteStatus: 2 });
      }
      const status = signUp(t, user);
      return send(res, 200, { status, inviteId: String(user.id), inviteStatus: status === 1 ? 1 : -1 });
    }
    if (route === 'tournamentPartyCreateCode') {
      if (!t || t.partySize < 2) return send(res, 200, { status: 2, partyCode: null });
      if (signUp(t, user) !== 1) return send(res, 200, { status: 2, partyCode: null });
      const party = partyOf(t, user.id);
      if (!party) return send(res, 200, { status: 2, partyCode: null });
      if (String(body.recreate) === '1' && party.leader === user.id) { party.code = newPartyCode(t); saveDb(); }
      return send(res, 200, { status: 1, partyCode: party.code });
    }
    if (route === 'tournamentPartyJoinByCode') {
      if (!t) return send(res, 200, { status: 3 });
      const code = str(body.partyCode, '', 20).toUpperCase();
      const party = (t.parties || []).find(p => p.code === code);
      if (!party) return send(res, 200, { status: 5 });
      return send(res, 200, { status: joinParty(t, user, party) });
    }
    if (route === 'tournamentPartyCreateInvite') {
      if (!t || t.partySize < 2) return send(res, 200, { status: 2, partyInviteId: null });
      if (signUp(t, user) !== 1) return send(res, 200, { status: 2, partyInviteId: null });
      const party = partyOf(t, user.id);
      if (!party) return send(res, 200, { status: 2, partyInviteId: null });
      const nick = str(body.inviteUserNick, '', 40).toLowerCase();
      const target = db.users.find(u => String(u.id) === String(body.inviteUserId) || (nick && u.nick.toLowerCase() === nick));
      const invite = { id: db.nextInviteId++, tournamentId: t.id, partyId: party.id, from: user.id, to: target ? target.id : 0 };
      db.invites.push(invite);
      db.invites = db.invites.slice(-500);
      saveDb();
      return send(res, 200, { status: 1, partyInviteId: String(invite.id) });
    }
    if (route === 'tournamentPartyAcceptInvite') {
      const invite = db.invites.find(i => String(i.id) === String(body.partyInviteId));
      if (!invite) return send(res, 200, { status: 2 });
      const it = db.tournaments.find(x => x.id === invite.tournamentId);
      const party = it ? (it.parties || []).find(p => p.id === invite.partyId) : null;
      if (!party) return send(res, 200, { status: 5 });
      return send(res, 200, { status: joinParty(it, user, party) });
    }
    if (route === 'tournamentPartyRemoveUser') {
      if (!t) return send(res, 200, { status: 4 });
      const party = partyOf(t, user.id);
      if (!party) return send(res, 200, { status: 4 });
      if (isClosed(t)) return send(res, 200, { status: 3 });
      const targetId = parseInt(body.removeUserId, 10);
      if (targetId !== user.id && party.leader !== user.id) return send(res, 200, { status: 2 });
      if (!party.members.includes(targetId)) return send(res, 200, { status: 4 });
      removeFromTournament(t, targetId);
      saveDb();
      return send(res, 200, { status: 1 });
    }
    if (route === 'tournamentGetScores') {
      if (!t) return fail(res, 404, 'Tournament not found.');
      const rows = buildScores(t, int(body.phaseId, t.phases.length, 1, 100));
      const pg = paginated(rows, body);
      return send(res, 200, { scores: pg.items, pagination: pg.pagination });
    }
    if (route === 'tournamentGetMatches' || route === 'tournamentGetMatchesByIds') {
      if (!t) return fail(res, 404, 'Tournament not found.');
      let list = t.run && t.run.history ? t.run.history : [];
      if (route === 'tournamentGetMatchesByIds') {
        const ids = String(body.matchIds || '').split(',').map(x => parseInt(x, 10));
        list = list.filter(m => ids.includes(m.id));
      } else {
        const ph = parseInt(body.phaseId, 10);
        if (ph) list = list.filter(m => m.phaseId === ph);
        if (String(body.onlyInProgress) === '1') list = list.filter(m => m.status < 5);
      }
      const page = paginated(list, body);
      return send(res, 200, { matches: page.items.map(matchJson), pagination: page.pagination });
    }
    if (route === 'tournamentMatchGetGameSessions') return send(res, 200, { gameSessions: [] });
    if (route === 'gameSessionCreate') {
      const xml = String(body.gameSessionData || '');
      const mid = parseInt(xmlAttr((/<game-session\b[^>]*>/.exec(xml) || [''])[0], 'tournament-match-id'), 10);
      const found = mid ? findMatchById(mid) : null;
      if (!found) return send(res, 200, { id: String(db.nextSessionId++) });
      const m = found.m;
      if (m.status === 5 || m.status === 8) return fail(res, 400, 'Match already finished.', 20);
      xmlUsers(xml).forEach(u => { if (u.userId) m.checked[u.userId] = true; });
      if (!m.sessionId) m.sessionId = db.nextSessionId++;
      m.status = 3;
      saveDb();
      return send(res, 200, { id: String(m.sessionId) });
    }
    if (route === 'gameSessionSetResult') {
      const sid = parseInt(body.gameSessionId, 10);
      const found = findMatchBySession(sid);
      if (!found) return send(res, 200, {});
      const m = found.m;
      if (m.status !== 5 && m.status !== 8) {
        const placeByUser = {};
        xmlUsers(body.gameSessionData).forEach(u => { if (u.userId && isFinite(u.place)) placeByUser[u.userId] = u.place; });
        resolveMatch(found.t, m, placeByUser, Date.now());
        tickAll();
        saveDb();
      }
      return send(res, 200, {});
    }
    return fail(res, 404, 'Route "' + route + '" is not implemented yet.');
  }

  return fail(res, 404, 'Not found.');
}

const shutdown = async () => {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (mongo) await flushMongo();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

(async () => {
  await loadDb();
  setInterval(tickAll, 1000);
  http.createServer((req, res) => {
    handle(req, res).catch(e => { console.error('[error]', req.method, req.url, e); if (!res.headersSent) fail(res, 500, 'Internal error: ' + e.message); });
  }).listen(PORT, () => {
    if (gemDebug) console.log('[gem-debug] ACTIVE. index => id: ' + DEBUG_IDS.map((g, i) => (i + 1) + '=' + JSON.stringify(g)).join('  '));
    console.log('[gem-ids] sent to the game: ' + GEM_IDS.join(',') + (process.env.GEM_ID ? '  (Render GEM_ID = ' + process.env.GEM_ID + ')' : ''));
    console.log('[auto] scheduler ' + (AUTO_ENABLED ? 'ON' : 'OFF') + ' | tournaments appear ' + AUTO_LEAD_MS / 60000 + ' min before start and are removed ' + AUTO_LIFETIME_MS / 3600000 + ' h after start | schedule times are UTC' + (AUTO_UTC_OFFSET_MIN >= 0 ? '+' : '') + AUTO_UTC_OFFSET_MIN / 60);
    console.log('[storage] ' + (mongo ? 'MongoDB connected: database=' + MONGO_DB + ' collection=' + MONGO_COLLECTION : 'local file ' + DB_FILE));
    console.log('[sgpast-backbone] listening on port ' + PORT + ' | gameId=' + GAME_ID + ' | tournaments=' + db.tournaments.length + ' | users=' + db.users.length + ' | signups=' + db.tournaments.reduce((a, t) => a + t.signups.length, 0));
    if (!ADMIN_KEY) console.warn('[warning] ADMIN_KEY is not set: the admin panel is OPEN to everyone!');
  });
})().catch(e => { console.error('[fatal]', e); process.exit(1); });
