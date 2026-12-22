'use strict';
/*
  OFFCUT hub: the meeting place for the online part of the game.
  One file, no packages, nothing written to disk. Needs Node 18 or newer.

      node server.js                      only this PC can reach it (127.0.0.1:8080)
      HOST=0.0.0.0 PORT=8080 node server.js   everybody who knows the address can

  What the messages mean is written down in PROTOCOL.md. The same hub exists in C# inside the
  game (Online/Hub.cs); test.mjs checks both. Keep the three in step.
*/
const http = require('http');
const crypto = require('crypto');

const env = process.env;
const setting = (key, normal) => (Number.isFinite(parseFloat(env[key])) ? parseFloat(env[key]) : normal);
const PORT = setting('PORT', 8080);
const HOST = env.HOST || (env.RENDER ? '0.0.0.0' : '127.0.0.1');
const HOLD = setting('HOLD', 30); /* seconds a lost connection keeps its place */
const VOTE = setting('VOTE', 22); /* seconds to choose the next match; in the first few the winners are still on the podium */
const MODES = 4, MAPS = 6; /* how many games and places there are to choose from */
const MAX_PEOPLE = setting('MAX_PEOPLE', 1000);
const MAX_PER_ADDRESS = setting('MAX_PER_ADDRESS', 100);

const VERSION = 1;
const SEATS = 8;
const PARTY = 8;
const COUNTDOWN = 3;
const AGAIN = 20; /* a lobby that runs by itself starts the next match this long after the last one */
const REFEREE_WAIT = 3; /* a match goes this long without its referee */
const OUT_AFTER = 5; /* then the others play on without somebody whose line broke */
const TEXT_MAX = 32768;
const DATA_MAX = 60002;
const LOG_FRAMES = 600;
const LOG_BYTES = 131072;
const BACKLOG = 16384; /* more than this waiting to go out: skip what may be skipped */
const BACKLOG_MAX = 786432; /* more than this: cut the line, it comes back by itself */
const LETTERS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; /* friend codes: no 0 O 1 I L */
const CODE_LETTERS = '23456789BCDFGHJKMNPQRSTVWXZ'; /* lobby codes: no vowels either, so a code is never a word */
const HUB = crypto.randomBytes(8).toString('hex');

const people = new Map(); /* id -> person, only while connected or holding a place */
const tails = new Map(); /* the six letters of a friend code -> people */
const lobbies = new Map(); /* code -> lobby */
const parties = new Set();
const lines = new Set(); /* every open connection */
const addresses = new Map(); /* address -> open connections */
const clock = () => performance.now() / 1000;

// ------------------------------------------------------------ nothing that arrives is trusted
const whole = (v, low, high, normal) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(high, Math.max(low, Math.trunc(v))) : normal);
const yes = (v, normal) => (typeof v === 'boolean' ? v : normal);
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
const thing = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const text = (v, max) => (typeof v === 'string' && v.length <= max ? v : '');
const isId = (v) => typeof v === 'string' && /^[0-9a-f]{20}$/.test(v);
const isTail = (v) => typeof v === 'string' && v.length === 6 && [...v].every((c) => LETTERS.includes(c));
const isCode = (v) => typeof v === 'string' && v.length === 5 && [...v].every((c) => CODE_LETTERS.includes(c));
const VISIBLE = new Set('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 !"$%&\'()*+,-./:;=?@[]_');

/** One line of plain text that can't be mistaken for markup. Accents go, everything the game can't draw goes. */
function plain(v, max) {
  if (typeof v !== 'string') return '';
  let out = '';
  for (const c of v.slice(0, 400).normalize('NFD')) {
    if (!VISIBLE.has(c) || (c === ' ' && (out === '' || out.endsWith(' ')))) continue;
    out += c;
    if (out.length >= max) break;
  }
  return out.trimEnd();
}
function cleanName(v) {
  const n = plain(v, 12);
  return n.replace(/ /g, '').length >= 2 ? n : 'NEW KID';
}
/** Looks and loadouts travel as short strings of ids; the game checks them again when it unpacks them. */
const word = (v, max) => (typeof v === 'string' && v.length <= max ? v.replace(/[^A-Za-z0-9_|,.:-]/g, '') : '');
/** The menus only send ready-made lines. Anything with a link in it is not one of them. */
function cleanChat(v) {
  const s = plain(typeof v === 'string' && v.length <= 60 ? v : '', 60);
  return /:\/\/|www|http|[A-Za-z0-9]\.[A-Za-z0-9]/i.test(s) ? '' : s;
}
function cleanRules(v, old) {
  const r = thing(v);
  return {
    mode: whole(r.mode, 0, 15, old.mode),
    map: whole(r.map, -1, 63, old.map),
    level: whole(r.level, 0, 9, old.level),
    clock: whole(r.clock, 0, 9, old.clock),
    style: whole(r.style, 0, 2, old.style),
    seats: whole(r.seats, 2, SEATS, old.seats),
    fill: yes(r.fill, old.fill),
    open: yes(r.open, old.open),
    vote: yes(r.vote, old.vote),
  };
}
const RULES = { mode: 0, map: -1, level: 1, clock: 0, style: 0, seats: 6, fill: true, open: true, vote: true };
const pick = (letters, n) => Array.from({ length: n }, () => letters[crypto.randomInt(letters.length)]).join('');

/** A bucket that fills at `rate` per second up to `size`. False when it is empty. */
class Bucket {
  constructor(rate, size) {
    this.rate = rate;
    this.size = size;
    this.left = size;
    this.at = clock();
  }
  take(n = 1) {
    const now = clock();
    this.left = Math.min(this.size, this.left + (now - this.at) * this.rate);
    this.at = now;
    if (this.left < n) return false;
    this.left -= n;
    return true;
  }
}

// ------------------------------------------------------------ people
class Person {
  constructor(id, tail) {
    this.id = id;
    this.tail = tail;
    this.name = 'NEW KID';
    this.look = '';
    this.pack = '';
    this.level = 1;
    this.show = true;
    this.busy = false; /* in the story: ask before moving them anywhere */
    this.friends = new Set();
    this.asked = new Set(); /* tails of people they want as friends */
    this.blocked = new Set();
    this.invites = []; /* {kind, from, code, at} waiting for a yes or no */
    this.run = '';
    this.line = null;
    this.lostAt = 0;
    this.lobby = null;
    this.seat = null;
    this.party = null;
    this.shown = ''; /* what friends were last told */
    this.move = new Bucket(1, 10);
    this.social = new Bucket(0.4, 12);
    this.talk = new Bucket(0.8, 5);
  }
  get code() {
    return this.name + '#' + this.tail;
  }
}
const tell = (p, message) => {
  if (p && p.line) p.line.send(message);
};
const friends = (a, b) => a.friends.has(b.id) && b.friends.has(a.id);
/** a asked b to be friends, by code or (from the same lobby) by id. */
const asked = (a, b) => a.asked.has(b.tail) || a.asked.has(b.id);
const unask = (a, b) => {
  a.asked.delete(b.tail);
  a.asked.delete(b.id);
};
const blocks = (a, b) => a.blocked.has(b.id) || b.blocked.has(a.id);

/** What `to` may know about p. */
function card(p, to) {
  const mates = p.party && p.party === to.party;
  const hidden = !p.line || (!p.show && !mates);
  const L = hidden ? null : p.lobby;
  const join = !!L && L !== to.lobby && room(L) > 0 && (L.rules.open || !!mates) && !shut(L, to);
  return { id: p.id, name: p.name, code: p.code, look: p.look, level: p.level, doing: hidden ? 0 : L ? (L.playing ? 3 : 2) : 1, lobby: join ? L.code : '', join };
}
/** Name, code, look and level: for somebody who isn't a friend yet. */
const face = (p) => ({ id: p.id, name: p.name, code: p.code, look: p.look, level: p.level });

/** Tells friends and party when what they see of p changed. */
function pulse(p) {
  const L = p.line ? p.lobby : null;
  const now = [p.line ? 1 : 0, p.show, L ? L.code : '', L ? L.playing : '', L ? L.rules.open && room(L) > 0 : '', p.name, p.look, p.level].join('~');
  if (now === p.shown) return;
  p.shown = now;
  for (const id of p.friends) {
    const f = people.get(id);
    if (f && f.line && f.friends.has(p.id)) tell(f, { t: 'friend', ...card(p, f) });
  }
  if (p.party) p.party.dirty = true;
}

/** a wants to be friends with b, both are here. */
function askFriend(a, b) {
  if (friends(a, b)) {
    unask(a, b);
    tell(a, { t: 'friend', made: true, ...card(b, a) });
  } else if (b.friends.has(a.id) || asked(b, a)) befriend(a, b);
  else if (!b.blocked.has(a.id)) tell(b, { t: 'ask', kind: 0, from: face(a) });
}
function befriend(a, b) {
  unask(a, b);
  unask(b, a);
  a.friends.add(b.id);
  b.friends.add(a.id);
  tell(a, { t: 'friend', made: true, ...card(b, a) });
  tell(b, { t: 'friend', made: true, ...card(a, b) });
}
/** Somebody arrived: settle everything that was waiting between them and the people who are here. */
function meet(p) {
  for (const f of people.values()) {
    if (f === p || !f.line) continue;
    const mine = p.friends.has(f.id);
    const theirs = f.friends.has(p.id);
    if (mine && theirs) tell(p, { t: 'friend', ...card(f, p) });
    else if (asked(p, f)) askFriend(p, f);
    else if (asked(f, p)) askFriend(f, p);
    else if (mine) {
      p.friends.delete(f.id);
      tell(p, { t: 'unfriend', id: f.id });
    } else if (theirs) {
      f.friends.delete(p.id);
      tell(f, { t: 'unfriend', id: p.id });
    }
  }
  p.shown = '';
  pulse(p);
}
function forget(p) {
  if (p.line) p.line.person = null;
  p.line = null;
  leaveLobby(p);
  leaveParty(p);
  pulse(p);
  people.delete(p.id);
  const same = tails.get(p.tail);
  if (same) {
    same.delete(p);
    if (!same.size) tails.delete(p.tail);
  }
}
/** The line broke without a goodbye: the place in lobby and party waits a while. Friends only hear of it when it lasts. */
function lost(p) {
  p.line = null;
  p.lostAt = clock();
  if (!p.seat) return;
  p.seat.lost = p.lostAt;
  p.lobby.dirty = true;
}

// ------------------------------------------------------------ lobbies
class Lobby {
  constructor(code, rules) {
    this.code = code;
    this.key = crypto.randomBytes(16).toString('hex'); /* proof of having been here, for coming back after the hub itself restarted */
    this.rules = rules;
    this.seats = new Array(SEATS).fill(null);
    this.host = 0;
    this.referee = 0;
    this.playing = false;
    this.match = 0;
    this.seed = 1;
    this.auto = false;
    this.goAt = 0;
    this.begun = 0;
    this.shift = 0;
    this.pinged = 0;
    this.banned = new Set();
    this.dirty = true;
    this.told = 0;
    this.order = 0;
    this.ballot = null; /* the vote on the next match, while there is one */
    this.votedAt = 0;
    this.wish = rules.map; /* the place the host picked by hand (-1: a new one every time) */
    this.place = -1; /* the last one we played in */
  }
}
const seated = (L) => L.seats.filter(Boolean);
const present = (L) => L.seats.filter((s) => s && s.person && s.person.line);
const room = (L) => L.rules.seats - seated(L).length;
const hostOf = (L) => L.seats[L.host];
/** Closed to this one person: thrown out before, or on bad terms with the host. */
function shut(L, p) {
  const h = hostOf(L);
  return L.banned.has(p.id) || !!(h && h.person && h.person.blocked.has(p.id));
}
function newSeat(slot, p) {
  return { slot, person: p, id: p.id, name: p.name, look: p.look, pack: p.pack, level: p.level, team: 0, ready: false, vote: -1, wins: 0, lost: 0, out: false, order: 0, echo: 0, took: 0, sent: 0, log: [], logBytes: 0 };
}
function sit(L, p, slot = -1) {
  if (slot < 0) slot = L.seats.indexOf(null);
  const s = newSeat(slot, p);
  const side = [0, 0];
  for (const o of seated(L)) side[o.team]++;
  s.team = side[0] <= side[1] ? 0 : 1;
  s.order = ++L.order;
  if (!seated(L).length) L.host = slot;
  L.seats[slot] = s;
  p.lobby = L;
  p.seat = s;
  L.dirty = true;
  return s;
}
/** The longest here who is really here. */
function next(L) {
  const all = present(L).length ? present(L) : seated(L);
  return all.sort((a, b) => a.order - b.order)[0] || null;
}
function newReferee(L) {
  const h = hostOf(L);
  const s = h && h.person && h.person.line ? h : next(L);
  if (s) L.referee = s.slot;
  L.dirty = true;
}
function vacate(L, s) {
  L.seats[s.slot] = null;
  if (s.person) {
    s.person.lobby = null;
    s.person.seat = null;
  }
  L.dirty = true;
  if (!seated(L).length) {
    lobbies.delete(L.code);
    return;
  }
  if (L.host === s.slot) L.host = next(L).slot;
  if (L.playing && L.referee === s.slot) newReferee(L);
}
function leaveLobby(p) {
  if (p.seat) vacate(p.lobby, p.seat);
}
function stateFor(L, s) {
  return {
    t: 'lobby', you: s.slot, echo: s.echo, code: L.code, key: L.key, host: L.host, rules: L.rules, playing: L.playing, match: L.match, referee: L.referee, go: L.goAt, auto: L.auto, shift: L.shift, ballot: L.ballot,
    seats: seated(L).map((o) => ({ slot: o.slot, id: o.id, name: o.name, look: o.look, pack: o.pack, level: o.level, team: o.team, ready: o.ready, vote: o.vote, wins: o.wins, gone: !!o.lost, out: o.out, ping: o.person && o.person.line ? o.person.line.ping : 0 })),
  };
}
function show(L) {
  L.dirty = false;
  L.told = clock();
  for (const s of present(L)) tell(s.person, stateFor(L, s));
  for (const s of seated(L)) if (s.person) pulse(s.person);
}
/** How far away everybody is, every few seconds. */
function showPings(L) {
  L.pinged = clock();
  const pings = L.seats.map((s) => (s && s.person && s.person.line ? s.person.line.ping : 0));
  for (const s of present(L)) tell(s.person, { t: 'pings', pings });
}
/** Everything a game needs to put up the same match as everybody else. */
function sendStart(L, s, running) {
  const { seats, rules } = stateFor(L, s);
  tell(s.person, { t: 'start', match: L.match, seed: L.seed, referee: L.referee, you: s.slot, running, took: s.took, sent: s.sent, rules, seats });
}
function start(L) {
  L.goAt = 0;
  if (!present(L).length) return;
  L.playing = true;
  L.match++;
  noVote(L);
  L.seed = crypto.randomInt(1, 1 << 30);
  L.begun = clock();
  newReferee(L);
  for (const s of seated(L)) {
    s.took = s.sent = s.logBytes = 0;
    s.log = [];
    s.ready = false;
  }
  show(L);
  for (const s of present(L)) sendStart(L, s, false);
}
/** vote: the match was played to its end, now everybody has a say in what comes next. */
function over(L, vote = false) {
  L.playing = false;
  for (const s of seated(L)) {
    s.ready = false;
    s.log = [];
    s.logBytes = 0;
  }
  if (vote && L.rules.vote) openVote(L);
  else if (L.auto) L.goAt = clock() + AGAIN;
  show(L);
}
const shuffled = (n, ...not) => {
  const o = [];
  for (let i = 0; i < n; i++) if (!not.includes(i)) o.splice(crypto.randomInt(o.length + 1), 0, i);
  return o;
};
/** Three ways to go on: the same game first, then two others. Everywhere it's somewhere new, unless the host has picked a place by hand. */
function openVote(L) {
  noVote(L);
  const modes = shuffled(MODES, L.rules.mode);
  const maps = shuffled(MAPS, L.wish, L.place);
  const opts = [{ mode: L.rules.mode, map: L.wish >= 0 ? L.wish : maps[0] }];
  for (let i = 1; i < 3; i++) opts.push({ mode: modes[i], map: maps[i] });
  L.ballot = { end: clock() + VOTE, won: -1, opts };
  L.goAt = 0;
}
function noVote(L) {
  L.ballot = null;
  for (const s of seated(L)) s.vote = -1;
  L.dirty = true;
}
const votes = (L) => present(L).filter((s) => s.vote >= 0);
/** Most votes win, dice settle a draw. When nobody voted, only a lobby that runs by itself goes on. */
function decide(L) {
  const n = [0, 0, 0];
  for (const s of votes(L)) n[s.vote]++;
  const most = Math.max(...n);
  if (!most && !L.auto) return noVote(L);
  const top = [0, 1, 2].filter((i) => n[i] === most);
  L.ballot.won = top[crypto.randomInt(top.length)];
  L.rules = { ...L.rules, ...L.ballot.opts[L.ballot.won] };
  L.goAt = clock() + COUNTDOWN;
  L.dirty = true;
}
/** Party members who come along when their leader walks into L. Whoever is in a running match stays there. */
function followers(p, L) {
  if (!p.party || p.party.lead !== p) return [];
  return p.party.people.filter((q) => q !== p && q.line && !(L && q.lobby === L) && !(q.lobby && q.lobby.playing) && !(L && L.banned.has(q.id)));
}
function enter(p, L, slot = -1) {
  if (p.lobby === L) {
    L.dirty = true;
    if (L.playing) sendStart(L, p.seat, true);
    return;
  }
  const group = followers(p, L);
  leaveLobby(p);
  seatIn(p, L, slot);
  for (const q of group) {
    if (room(L) < 1) break;
    if (q.busy) {
      invite(p, q, 2, L);
      continue;
    }
    leaveLobby(q);
    seatIn(q, L);
  }
}
function seatIn(p, L, slot = -1) {
  if (L.playing && !present(L).length) over(L); /* nobody left who could explain the match */
  const s = sit(L, p, slot);
  show(L);
  if (L.playing) sendStart(L, s, true);
}
function open(p, rules, auto) {
  const need = 1 + followers(p, null).length;
  let code;
  do code = pick(CODE_LETTERS, 5);
  while (lobbies.has(code));
  rules.seats = Math.max(rules.seats, Math.min(SEATS, need));
  const L = new Lobby(code, rules);
  lobbies.set(code, L);
  L.auto = auto;
  if (auto) L.goAt = clock() + COUNTDOWN;
  enter(p, L);
}
function join(p, L) {
  const need = 1 + followers(p, L).length;
  if (L !== p.lobby && room(L) < need) return no(p, 'join', room(L) > 0 ? 'party' : 'full', { free: Math.max(0, room(L)), need });
  enter(p, L);
}
/** Best place for somebody who just wants to play: the fullest open lobby that still has room for them and their party. */
function quick(p, mode, rules) {
  const need = 1 + followers(p, null).length;
  let best = null;
  let top = -1;
  for (const L of lobbies.values()) {
    if (L === p.lobby || !L.rules.open || (mode >= 0 && L.rules.mode !== mode) || room(L) < need || !present(L).length || shut(L, p)) continue;
    if (seated(L).some((s) => s.person && blocks(s.person, p))) continue;
    const score = seated(L).length * 10 + (L.playing ? Math.max(0, 4 - (clock() - L.begun) / 60) : 5);
    if (score > top) {
      top = score;
      best = L;
    }
  }
  if (best) return enter(p, best);
  rules.open = true;
  if (mode >= 0) rules.mode = mode;
  open(p, rules, true);
}
function rooms(p) {
  const all = [...lobbies.values()].filter((L) => L.rules.open && present(L).length && L !== p.lobby && !shut(L, p));
  all.sort((a, b) => (room(b) > 0) - (room(a) > 0) || seated(b).length - seated(a).length);
  tell(p, { t: 'rooms', rooms: all.slice(0, 30).map((L) => ({ code: L.code, host: hostOf(L).name, mode: L.rules.mode, map: L.rules.map, style: L.rules.style, people: seated(L).length, seats: L.rules.seats, playing: L.playing })) });
}

/** Back in the same game after the line broke. What was missed is played back, so nothing is lost. */
function sitAgain(p, was) {
  const L = p.lobby;
  const s = p.seat;
  const out = s.out;
  s.lost = 0;
  s.out = false;
  show(L);
  if (!L.playing) return;
  const got = whole(was.got, 0, 1e9, -1);
  if (out || was.match !== L.match || got < s.sent - s.log.length || got > s.sent) return sendStart(L, s, true);
  tell(p, { t: 'resume', match: L.match, took: s.took });
  for (const frame of s.log.slice(s.log.length - (s.sent - got))) p.line.push(frame, false);
}
/** The hub itself went away and came back empty. Whoever was in a lobby brings its state along; the first one rebuilds it, the rest find their places again. */
function restore(p, was) {
  const code = was.code;
  if (!isCode(code) || typeof was.key !== 'string' || !/^[0-9a-f]{32}$/.test(was.key)) return false;
  let L = lobbies.get(code);
  if (L && L.key !== was.key) return false;
  const now = clock();
  const you = whole(was.you, 0, SEATS - 1, 0);
  const first = !L;
  let team = -1;
  if (first) {
    if (lobbies.size > MAX_PEOPLE) return false;
    L = new Lobby(code, cleanRules(was.rules, RULES));
    L.key = was.key;
    L.playing = yes(was.playing, false);
    L.match = whole(was.match, 0, 1e9, 0);
    L.seed = whole(was.seed, 1, 1 << 30, 1);
    L.auto = yes(was.auto, false);
    L.begun = now;
    if (typeof was.clock === 'number' && Number.isFinite(was.clock) && Math.abs(was.clock) < 1e8) L.shift = was.clock - now;
    for (const o of list(was.seats, SEATS)) {
      const q = thing(o);
      const slot = whole(q.slot, 0, SEATS - 1, -1);
      if (q.id === p.id) team = whole(q.team, 0, 1, -1);
      if (slot < 0 || slot === you || L.seats[slot] || !isId(q.id) || q.id === p.id || seated(L).some((x) => x.id === q.id)) continue;
      L.seats[slot] = Object.assign(newSeat(slot, p), { person: null, id: q.id, name: cleanName(q.name), look: word(q.look, 200), pack: word(q.pack, 80), level: whole(q.level, 1, 99, 1), team: whole(q.team, 0, 1, 0), lost: now + 7, order: slot + 1 });
    }
    L.order = SEATS;
    L.rules.seats = Math.max(L.rules.seats, seated(L).length + 1);
    lobbies.set(code, L);
    L.host = whole(was.host, 0, SEATS - 1, you);
    L.referee = whole(was.referee, 0, SEATS - 1, you);
    if (L.auto && !L.playing) L.goAt = now + AGAIN;
  }
  const mine = seated(L).find((s) => s.id === p.id && !s.person);
  if (!mine && (room(L) < 1 || shut(L, p))) return false;
  const smooth = mine ? !mine.out : first; /* nobody was told that this one left */
  let s = mine;
  if (mine) {
    Object.assign(mine, { person: p, name: p.name, look: p.look, pack: p.pack, level: p.level, lost: 0, out: false });
    p.lobby = L;
    p.seat = mine;
  } else {
    s = sit(L, p, L.seats[you] ? -1 : you);
    if (first) s.order = you + 1; /* the crown goes on in the same order as before */
    if (team >= 0) s.team = team;
  }
  if (!L.seats[L.host]) L.host = s.slot;
  if (!L.seats[L.referee]) L.referee = s.slot;
  show(L);
  if (L.playing) {
    if (smooth && was.match === L.match) tell(p, { t: 'resume', match: L.match, took: -1 });
    else sendStart(L, s, true);
  }
  return true;
}

// ------------------------------------------------------------ parties and invites
function joinParty(p, host) {
  if (p === host || (p.party && p.party === host.party)) return;
  if (host.party && host.party.people.length >= PARTY) return no(p, 'party', 'full');
  leaveParty(p);
  if (!host.party) {
    host.party = { lead: host, people: [host], dirty: true };
    parties.add(host.party);
  }
  const party = host.party;
  party.people.push(p);
  p.party = party;
  party.dirty = true;
  const L = party.lead.line ? party.lead.lobby : null;
  if (L && L !== p.lobby && room(L) > 0 && !shut(L, p) && !(p.lobby && p.lobby.playing)) enter(p, L);
}
function leaveParty(p) {
  const party = p.party;
  if (!party) return;
  p.party = null;
  party.people = party.people.filter((q) => q !== p);
  if (party.lead === p) party.lead = party.people.find((q) => q.line) || party.people[0];
  party.dirty = true;
  tell(p, { t: 'party', people: [] });
  if (party.people.length < 2) {
    parties.delete(party);
    for (const q of party.people) {
      q.party = null;
      tell(q, { t: 'party', people: [] });
    }
  }
}
function showParty(party) {
  party.dirty = false;
  for (const p of party.people) tell(p, { t: 'party', people: party.people.map((q) => ({ ...card(q, p), leader: q === party.lead })) });
}
function invite(p, q, kind, L) {
  const now = clock();
  const code = L ? L.code : '';
  const same = q.invites.find((i) => i.kind === kind && i.from === p.id && i.code === code);
  q.invites = q.invites.filter((i) => i !== same && now - i.at < 60).slice(-9);
  q.invites.push({ kind, from: p.id, code, at: now });
  if (!same || now - same.at > 4) tell(q, { t: 'ask', kind, from: face(p), code, mode: L ? L.rules.mode : -1 });
}
const no = (p, re, why, more) => tell(p, { t: 'no', re, why, ...more });

// ------------------------------------------------------------ what people can say. Every one of these gets the person and a plain object.
const heavy = (p, re) => p.move.take() || (no(p, re, 'slow'), false);
const polite = (p, re) => p.social.take() || (no(p, re, 'slow'), false);
const say = {
  ping(p, m) {
    /* how long an answer takes, measured by the game itself. Our own pings can't tell behind a web host: its front door answers them in no time */
    if (typeof m.ms === 'number' && m.ms > 0 && p.line) {
      p.line.ping = Math.min(999, Math.max(1, Math.round(m.ms)));
      p.line.told = true;
    }
    if (typeof m.c === 'number' && Number.isFinite(m.c)) tell(p, { t: 'pong', c: m.c, h: clock() });
  },
  bye(p) {
    const l = p.line;
    forget(p);
    if (l) l.close(1000, '');
  },
  dress(p, m) {
    if ('name' in m) p.name = cleanName(m.name);
    if ('look' in m) p.look = word(m.look, 200);
    if ('pack' in m) p.pack = word(m.pack, 80);
    if ('level' in m) p.level = whole(m.level, 1, 99, p.level);
    if ('show' in m) p.show = yes(m.show, p.show);
    if ('busy' in m) p.busy = yes(m.busy, p.busy);
    if (p.seat) {
      Object.assign(p.seat, { name: p.name, look: p.look, pack: p.pack, level: p.level });
      p.lobby.dirty = true;
    }
    pulse(p);
  },
  host(p, m) {
    if (heavy(p, 'host')) open(p, cleanRules(m.rules, RULES), false);
  },
  quick(p, m) {
    if (heavy(p, 'quick')) quick(p, whole(m.mode, -1, 15, -1), cleanRules(m.rules, RULES));
  },
  join(p, m) {
    if (!heavy(p, 'join')) return;
    let L = null;
    if (m.code === '*') {
      /* "whatever is going on at this address" */
      const all = [...lobbies.values()].filter((o) => o.rules.open && present(o).length && !shut(o, p));
      L = all.sort((a, b) => (room(b) > 0) - (room(a) > 0) || seated(b).length - seated(a).length)[0];
      if (!L) return no(p, 'join', 'nobody');
    }
    const friend = isId(m.friend) ? people.get(m.friend) : null;
    if (friend && friend.lobby && (friends(p, friend) || (p.party && p.party === friend.party)) && card(friend, p).join) L = friend.lobby;
    else if (!L && typeof m.code === 'string') L = lobbies.get(m.code.toUpperCase()) || null;
    if (!L) return no(p, 'join', 'nolobby');
    if (shut(L, p)) return no(p, 'join', 'shut');
    join(p, L);
  },
  leave(p) {
    leaveLobby(p);
    tell(p, { t: 'left' });
    pulse(p);
  },
  rules(p, m) {
    const L = p.lobby;
    if (!L) return;
    p.seat.echo = whole(m.echo, 0, 1e9, p.seat.echo);
    L.dirty = true;
    if (L.host !== p.seat.slot || L.playing) return;
    const before = L.rules.map;
    L.rules = cleanRules(m.rules, L.rules);
    if (L.rules.map !== before) L.wish = L.rules.map;
    if (L.ballot) noVote(L); /* the host decides by hand after all */
    L.rules.seats = Math.max(L.rules.seats, seated(L).length);
    if (L.goAt && L.auto) L.goAt = Math.max(L.goAt, clock() + 10);
  },
  ready(p, m) {
    if (!p.seat) return;
    p.seat.echo = whole(m.echo, 0, 1e9, p.seat.echo);
    p.seat.ready = yes(m.on, false);
    p.lobby.dirty = true;
  },
  team(p, m) {
    if (!p.seat) return;
    p.seat.echo = whole(m.echo, 0, 1e9, p.seat.echo);
    if (!p.lobby.playing) p.seat.team = whole(m.team, 0, 1, p.seat.team);
    p.lobby.dirty = true;
  },
  vote(p, m) {
    const L = p.lobby;
    if (!L) return;
    p.seat.echo = whole(m.echo, 0, 1e9, p.seat.echo);
    if (L.ballot && L.ballot.won < 0) {
      p.seat.vote = whole(m.pick, -1, 2, p.seat.vote);
      L.votedAt = clock();
    }
    L.dirty = true;
  },
  /** The host calls a vote in the lobby, or calls it off. */
  ballot(p, m) {
    const L = p.lobby;
    if (!L || L.playing || L.host !== p.seat.slot) return;
    if (yes(m.on, false)) openVote(L);
    else if (L.ballot) {
      noVote(L);
      L.goAt = 0;
    }
  },
  go(p, m) {
    const L = p.lobby;
    if (!L || L.playing || L.host !== p.seat.slot) return;
    if (L.ballot && L.ballot.won < 0) {
      /* enough waiting: what is in front now, or the same once more */
      if (votes(L).length && !yes(m.again, false)) return decide(L);
      noVote(L);
    }
    const at = clock() + COUNTDOWN;
    if (!L.goAt || L.goAt > at) L.goAt = at;
    L.dirty = true;
  },
  stopgo(p) {
    const L = p.lobby;
    if (!L || L.host !== p.seat.slot) return;
    L.goAt = 0;
    L.auto = false;
    noVote(L);
  },
  kick(p, m) {
    const L = p.lobby;
    if (!L || L.host !== p.seat.slot || m.id === p.id) return;
    const s = seated(L).find((o) => o.id === m.id);
    if (!s) return;
    L.banned.add(s.id);
    L.key = crypto.randomBytes(16).toString('hex');
    const q = s.person;
    vacate(L, s);
    tell(q, { t: 'out', why: 'kick' });
    if (q) pulse(q);
  },
  crown(p, m) {
    const L = p.lobby;
    if (!L || L.host !== p.seat.slot) return;
    const s = present(L).find((o) => o.id === m.id);
    if (!s) return;
    L.host = s.slot;
    L.dirty = true;
  },
  say(p, m) {
    const line = cleanChat(m.text);
    if (!line) return;
    if (!p.talk.take()) return no(p, 'say', 'slow');
    const all = p.lobby ? present(p.lobby).map((s) => s.person) : p.party ? p.party.people : [p];
    for (const q of all) if (!q.blocked.has(p.id)) tell(q, { t: 'chat', id: p.id, name: p.name, look: p.look, text: line });
  },
  rooms(p) {
    rooms(p);
  },
  /** By code (it waits until both are here) or by id (somebody in the same lobby or party). */
  befriend(p, m) {
    if (!polite(p, 'befriend')) return;
    if (isId(m.id)) {
      const q = people.get(m.id);
      if (!q || !q.line || q === p || !((p.lobby && p.lobby === q.lobby) || (p.party && p.party === q.party))) return no(p, 'befriend', 'away');
      if (p.asked.size < 40) p.asked.add(q.id);
      tell(p, { t: 'asked', id: q.id });
      askFriend(p, q);
      return;
    }
    if (!isTail(m.tail) || m.tail === p.tail) return no(p, 'befriend', 'code');
    if (p.asked.size < 40) p.asked.add(m.tail);
    const here = [...(tails.get(m.tail) || [])].filter((q) => q.line);
    for (const q of here) askFriend(p, q);
    tell(p, { t: 'asked', tail: m.tail });
  },
  /** Changed their mind before the other one answered. */
  unasked(p, m) {
    if (isTail(m.tail)) p.asked.delete(m.tail);
    if (isId(m.id)) p.asked.delete(m.id);
  },
  answer(p, m) {
    if (!polite(p, 'answer') || !isId(m.id)) return;
    const q = people.get(m.id);
    const here = q && q.line;
    if (m.kind === 0) {
      if (m.yes === true) {
        if (p.friends.size < 200) p.friends.add(m.id);
        if (here && (asked(q, p) || q.friends.has(p.id))) befriend(q, p);
        else if (here) {
          p.friends.delete(m.id);
          tell(p, { t: 'unfriend', id: m.id });
        }
      } else if (here) {
        if (q.asked.delete(p.tail)) tell(q, { t: 'unasked', tail: p.tail });
        if (q.asked.delete(p.id)) tell(q, { t: 'unasked', id: p.id });
      }
      return;
    }
    const at = p.invites.findIndex((i) => i.kind === m.kind && i.from === m.id && (m.kind === 1 || i.code === m.code));
    if (at < 0) return no(p, 'answer', 'late');
    const i = p.invites.splice(at, 1)[0];
    if (m.yes !== true) return tell(q, { t: 'declined', name: p.name });
    if (clock() - i.at > 60) return no(p, 'answer', 'late');
    if (i.kind === 1) return here ? joinParty(p, q) : no(p, 'answer', 'late');
    const L = lobbies.get(i.code);
    if (!L) return no(p, 'join', 'nolobby');
    if (hostOf(L) && hostOf(L).id === m.id) L.banned.delete(p.id);
    if (shut(L, p)) return no(p, 'join', 'shut');
    join(p, L);
  },
  unfriend(p, m) {
    if (!isId(m.id) || !p.friends.delete(m.id)) return;
    const q = people.get(m.id);
    if (q && q.friends.delete(p.id)) tell(q, { t: 'unfriend', id: p.id });
  },
  block(p, m) {
    if (!isId(m.id) || m.id === p.id) return;
    say.unfriend(p, m);
    if (p.blocked.size < 300) p.blocked.add(m.id);
    p.invites = p.invites.filter((i) => i.from !== m.id);
  },
  unblock(p, m) {
    if (isId(m.id)) p.blocked.delete(m.id);
  },
  /** To your lobby if you are in one, else to your party. */
  invite(p, m) {
    if (!polite(p, 'invite') || !isId(m.id)) return;
    const q = people.get(m.id);
    if (!q || !q.line || q === p || !(friends(p, q) || (p.party && p.party === q.party) || (p.lobby && p.lobby === q.lobby))) return no(p, 'invite', 'away');
    if (blocks(p, q)) return;
    if (p.lobby) {
      if (p.lobby !== q.lobby) invite(p, q, 2, p.lobby);
    } else if (!p.party || p.party !== q.party) invite(p, q, 1, null);
  },
  leaveparty(p) {
    leaveParty(p);
  },
  /** The referee knows when it is over, and it is the host's lobby. */
  end(p, m) {
    const L = p.lobby;
    if (!L || !L.playing || (L.referee !== p.seat.slot && L.host !== p.seat.slot)) return;
    const won = whole(m.won, 0, 255, 0);
    for (const s of seated(L)) if ((won >> s.slot) & 1) s.wins++;
    L.place = whole(m.map, -1, 63, -1);
    over(L, true);
  },
};
const CHEAP = new Set(['ping', 'bye']);

/** First words. The id is made here, from the secret: nobody can claim to be somebody else. */
function hello(l, m) {
  if (m.v !== VERSION) return l.end('version');
  if (typeof m.secret !== 'string' || m.secret.length < 6 || m.secret.length > 200) return l.end('secret');
  const h = crypto.createHash('sha256').update(m.secret, 'utf8').digest();
  const id = h.toString('hex', 0, 10);
  let tail = '';
  for (let i = 0; i < 6; i++) tail += LETTERS[h.readUInt16BE(10 + i * 2) % LETTERS.length];
  const run = text(m.run, 40);
  let p = people.get(id);
  const back = !!p && p.run === run; /* the same running game, its line broke */
  if (p && p.line) {
    const old = p.line;
    old.person = null;
    p.line = null;
    old.end(back ? 'back' : 'twice');
  }
  if (!p) {
    if (people.size >= MAX_PEOPLE) return l.end('full');
    p = new Person(id, tail);
    people.set(id, p);
    if (!tails.has(tail)) tails.set(tail, new Set());
    tails.get(tail).add(p);
  }
  p.line = l;
  l.person = p;
  p.run = run;
  p.name = cleanName(m.name);
  p.look = word(m.look, 200);
  p.pack = word(m.pack, 80);
  p.level = whole(m.level, 1, 99, 1);
  p.show = yes(m.show, true);
  p.busy = yes(m.busy, false);
  p.friends = new Set(list(m.friends, 200).filter((x) => isId(x) && x !== id));
  p.asked = new Set(list(m.asked, 40).filter((x) => (isTail(x) && x !== tail) || (isId(x) && x !== id)));
  p.blocked = new Set(list(m.blocked, 300).filter((x) => isId(x) && x !== id));
  for (const x of p.blocked) p.friends.delete(x);
  l.send({ t: 'welcome', v: VERSION, id, code: p.code, name: p.name, hub: HUB, now: clock(), hold: HOLD });
  meet(p);
  if (p.party) p.party.dirty = true;
  const was = m.was && typeof m.was === 'object' ? m.was : null;
  if (p.seat) {
    Object.assign(p.seat, { name: p.name, look: p.look, pack: p.pack, level: p.level });
    if (back) return sitAgain(p, was && was.code === p.lobby.code ? was : {});
    /* a fresh copy of the game: it knows nothing of the match, so offer the way back instead of dropping it in */
    const L = p.lobby;
    leaveLobby(p);
    if (lobbies.has(L.code) && hostOf(L).person) invite(hostOf(L).person, p, 2, L);
    return;
  }
  if (was && !restore(p, was)) tell(p, { t: 'out', why: 'gone' });
}

/** Sends out what changed. A lobby is told at most every 60 ms. */
function settle() {
  const now = clock();
  for (const L of lobbies.values()) if (L.dirty && now - L.told > 0.06) show(L);
  for (const party of parties) if (party.dirty) showParty(party);
}
let ticked = 0;
function tick() {
  const now = clock();
  const slept = ticked ? now - ticked : 0;
  ticked = now;
  /* the server itself stood still for a while (free hosts do that). Nobody was silent then, we just weren't listening */
  if (slept > 1) for (const l of lines) l.heard += slept;
  for (const l of lines) l.tick(now);
  for (const L of [...lobbies.values()]) {
    for (const s of seated(L)) {
      if (!s.lost) continue;
      const away = now - s.lost;
      if (away > HOLD) {
        vacate(L, s);
        continue;
      }
      if (away > REFEREE_WAIT && L.playing && L.referee === s.slot && present(L).length) newReferee(L);
      if (away > OUT_AFTER && !s.out) {
        s.out = true;
        s.log = [];
        s.logBytes = 0;
        if (L.host === s.slot && present(L).length) L.host = next(L).slot;
        L.dirty = true;
      }
    }
    if (L.ballot && L.ballot.won < 0 && !L.playing) {
      /* everybody has: a short breath, in case the last one slipped */
      const n = votes(L).length;
      if (now >= L.ballot.end || (n && n === present(L).length && now - L.votedAt > 0.8)) decide(L);
    }
    if (L.auto && !L.playing && !L.goAt && !L.ballot && present(L).length) L.goAt = now + AGAIN;
    if (L.goAt && now >= L.goAt) start(L);
    if (L.playing && now - L.begun > 3600) over(L);
    if (now - L.pinged > 3 && present(L).length > 1) showPings(L);
  }
  for (const p of [...people.values()]) {
    if (p.line) continue;
    const away = now - p.lostAt;
    if (away > HOLD || (away > OUT_AFTER && !p.seat && !p.party)) forget(p);
    else if (away > OUT_AFTER) pulse(p);
  }
  settle();
}

// ------------------------------------------------------------ WebSocket (RFC 6455), by hand
function frame(op, body) {
  const n = body.length;
  const head = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10);
  head[0] = 0x80 | op;
  if (n < 126) head[1] = n;
  else if (n < 65536) {
    head[1] = 126;
    head.writeUInt16BE(n, 2);
  } else {
    head[1] = 127;
    head.writeUInt32BE(n, 6);
  }
  return Buffer.concat([head, body]);
}
const utf8 = new TextDecoder('utf-8', { fatal: true });

class Line {
  constructor(socket, address) {
    this.socket = socket;
    this.address = address;
    this.person = null;
    this.open = true;
    this.chunks = [];
    this.have = 0;
    this.need = 2;
    this.parts = null; /* a message that arrives in pieces: {op, list, size} */
    this.born = this.heard = clock();
    this.pinged = 0;
    this.ping = 0;
    this.told = false; /* the game says itself how far away it is */
    this.strikes = 0; /* nonsense so far; it wears off */
    this.words = new Bucket(20, 60);
    this.packets = new Bucket(500, 1000);
    this.bytes = new Bucket(196608, 786432);
    lines.add(this);
    addresses.set(address, (addresses.get(address) || 0) + 1);
    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.on('data', (d) => this.data(d));
    socket.on('error', () => this.gone());
    socket.on('close', () => this.gone());
    socket.on('end', () => (this.open ? this.gone() : socket.end()));
  }
  send(message) {
    this.push(frame(1, Buffer.from(JSON.stringify(message), 'utf8')), false);
  }
  push(bytes, mayDrop) {
    if (!this.open) return;
    const waiting = this.socket.writableLength;
    if (mayDrop && waiting > BACKLOG) return;
    if (waiting > BACKLOG_MAX) return this.close(1013, 'slow');
    this.socket.write(bytes);
  }
  /** Says why, then hangs up. */
  end(why) {
    this.send({ t: 'bye', why });
    this.close(1008, why);
  }
  close(code, why, answer = false) {
    if (!this.open) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(why));
    body.writeUInt16BE(code, 0);
    body.write(why, 2);
    this.socket.write(frame(8, body));
    this.gone(true, answer);
  }
  gone(nicely, now) {
    if (!this.open) return;
    this.open = false;
    this.chunks = [];
    this.parts = null;
    lines.delete(this);
    const n = addresses.get(this.address) - 1;
    if (n > 0) addresses.set(this.address, n);
    else addresses.delete(this.address);
    if (nicely) {
      /* who hangs up first waits a moment for the other goodbye. Without that some front doors swallow ours */
      if (now) this.socket.end();
      else setTimeout(() => this.socket.end(), 1500).unref();
      setTimeout(() => this.socket.destroy(), 2500).unref();
    } else this.socket.destroy();
    const p = this.person;
    this.person = null;
    if (p && p.line === this) {
      lost(p);
      settle();
    }
  }
  strike(n) {
    this.strikes += n;
    if (this.strikes > 100) this.end('bad');
  }
  tick(now) {
    this.strikes = Math.max(0, this.strikes - 0.25);
    if (!this.person && now - this.born > 10) return this.end('quiet');
    const busy = this.person && this.person.lobby && this.person.lobby.playing;
    /* a game says something every second or two, whatever it is doing. Whoever was only stuck hears why and is back in a moment; whoever is really gone won't mind */
    if (now - this.heard > (busy ? 8 : 15)) return this.end('silent');
    if (now - this.pinged > (busy ? 2 : 8)) {
      this.pinged = now;
      const b = Buffer.alloc(8);
      b.writeDoubleBE(now);
      this.push(frame(9, b), false);
    }
  }
  data(d) {
    if (!this.open) return;
    this.chunks.push(d);
    this.have += d.length;
    while (this.open && this.have >= this.need) {
      const b = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.have);
      const used = this.parse(b);
      if (!this.open) return;
      if (used) {
        this.chunks = used < b.length ? [b.subarray(used)] : [];
        this.have = b.length - used;
        this.need = 2;
      } else this.chunks = [b];
    }
  }
  /** One frame from the front of b. Returns how many bytes it took, or 0 with this.need set to how many there must be. */
  parse(b) {
    const fin = b[0] & 128;
    const op = b[0] & 15;
    let n = b[1] & 127;
    let at = 2;
    if (b[0] & 0x70 || !(b[1] & 128)) return this.close(1002, 'frame'), 0;
    if (n === 126) {
      if (b.length < 4) return (this.need = 4), 0;
      n = b.readUInt16BE(2);
      at = 4;
    } else if (n === 127) {
      if (b.length < 10) return (this.need = 10), 0;
      if (b.readUInt32BE(2)) return this.close(1009, 'big'), 0;
      n = b.readUInt32BE(6);
      at = 10;
    }
    if (op >= 8) {
      if (op > 10 || n > 125 || !fin) return this.close(1002, 'frame'), 0;
    } else {
      if (op > 2 || (op === 0) !== !!this.parts) return this.close(1002, 'frame'), 0;
      const kind = this.parts ? this.parts.op : op;
      if (n + (this.parts ? this.parts.size : 0) > (kind === 1 ? TEXT_MAX : DATA_MAX)) return this.close(1009, 'big'), 0;
    }
    if (b.length < at + 4 + n) return (this.need = at + 4 + n), 0;
    const body = Buffer.allocUnsafe(n);
    for (let i = 0; i < n; i++) body[i] = b[at + 4 + i] ^ b[at + (i & 3)];
    this.take(op, body, fin);
    return at + 4 + n;
  }
  take(op, body, fin) {
    if (op === 8) return this.close(1000, '', true);
    if (op === 9) {
      if (this.words.take()) this.push(frame(10, body), true);
      else this.strike(3);
      return;
    }
    if (op === 10) {
      if (body.length === 8) {
        const sent = body.readDoubleBE(0);
        if (sent === this.pinged && !this.told) this.ping = Math.min(999, Math.max(1, Math.round((clock() - sent) * 1000)));
      }
      return;
    }
    /* only real words count as a sign of life. Pings don't: a web host's front door answers them, even for somebody whose cable is out */
    this.heard = clock();
    if (!fin || op === 0) {
      if (!this.parts) this.parts = { op, list: [], size: 0 };
      this.parts.list.push(body);
      this.parts.size += body.length;
      if (this.parts.list.length > 200) return this.close(1009, 'big');
      if (!fin) return;
      op = this.parts.op;
      body = Buffer.concat(this.parts.list);
      this.parts = null;
    }
    if (op === 2) this.relay(body);
    else this.words_(body);
  }
  words_(body) {
    let s;
    let m;
    try {
      s = utf8.decode(body);
    } catch (e) {
      return this.close(1007, 'text');
    }
    try {
      m = JSON.parse(s);
    } catch (e) {
      return this.person ? this.strike(20) : this.end('bad');
    }
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.t !== 'string') return this.person ? this.strike(20) : this.end('bad');
    try {
      if (!this.person) {
        if (m.t !== 'hello') return this.end('bad');
        hello(this, m);
      } else if (Object.prototype.hasOwnProperty.call(say, m.t)) {
        if (!this.words.take(CHEAP.has(m.t) ? 0.5 : 1)) return this.strike(4);
        say[m.t](this.person, m);
      } else return this.strike(5);
      settle();
    } catch (e) {
      console.error('a message went wrong:', e && e.stack); /* never what was in it */
      this.gone();
    }
  }
  /** Match traffic: [to, flags, ...]. The first byte becomes the sender. */
  relay(d) {
    const p = this.person;
    const s = p && p.seat;
    const L = p && p.lobby;
    if (!p || d.length < 2) return this.strike(5);
    if (!L || !L.playing || d[1] >> 4 !== (L.match & 15)) return;
    const mayDrop = !!(d[1] & 1);
    if (!mayDrop) s.took++;
    if (!this.packets.take() || !this.bytes.take(d.length)) return this.strike(mayDrop ? 0.2 : 1);
    const to = d[0];
    d[0] = s.slot;
    const f = frame(2, d);
    if (to === 255) {
      for (const o of L.seats) if (o && o !== s) pass(o, f, mayDrop);
    } else if (to < SEATS && to !== s.slot && L.seats[to]) pass(L.seats[to], f, mayDrop);
  }
}
function pass(o, f, mayDrop) {
  if (o.out) return;
  if (!mayDrop) {
    o.sent++;
    o.log.push(f);
    o.logBytes += f.length;
    while (o.log.length > LOG_FRAMES || o.logBytes > LOG_BYTES) o.logBytes -= o.log.shift().length;
  }
  if (o.person && o.person.line) o.person.line.push(f, mayDrop);
}

// ------------------------------------------------------------ the web page, and the door for games
const page = () => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>OFFCUT hub</title>
<style>body{background:#14121f;color:#f4ead6;font:20px/1.5 system-ui,sans-serif;margin:12vh auto;max-width:34em;padding:0 1em}h1{color:#ff2e93;font-size:3em;margin:0;letter-spacing:-.03em}b{color:#ffc53d}</style>
<h1>OFFCUT</h1><p>This is where players find each other. The hub is <b>up and running</b>.</p><p><b>${people.size}</b> ${people.size === 1 ? 'person' : 'people'} online, <b>${lobbies.size}</b> ${lobbies.size === 1 ? 'lobby' : 'lobbies'} open.</p><p>There is nothing to do on this page. Start the game instead.</p>`;
const server = http.createServer((req, res) => {
  const path = String(req.url).split('?')[0];
  const answer = (status, type, body) => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Connection: 'close' });
    res.end(req.method === 'HEAD' ? undefined : body);
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') return answer(405, 'text/plain', 'only GET');
  if (path === '/health') return answer(200, 'application/json', JSON.stringify({ ok: true, kind: 'server', v: VERSION, people: people.size, lobbies: lobbies.size, hold: HOLD, up: Math.round(clock()) }));
  if (path === '/') return answer(200, 'text/html; charset=utf-8', page());
  answer(404, 'text/plain', 'nothing here');
});
server.on('upgrade', (req, socket, early) => {
  const h = req.headers;
  const refuse = (status) => {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    setTimeout(() => socket.destroy(), 1000).unref();
  };
  socket.on('error', () => socket.destroy());
  const key = String(h['sec-websocket-key'] || '');
  if (String(h.upgrade).toLowerCase() !== 'websocket' || h['sec-websocket-version'] !== '13' || !/^[A-Za-z0-9+/]{22}==$/.test(key)) return refuse('400 Bad Request');
  /* behind Render's front door the real address is in one of these. The first one is written by the front door itself; into the list anybody can put what they like */
  const address = (env.RENDER && String(h['cf-connecting-ip'] || h['x-forwarded-for'] || '').split(',')[0].trim()) || socket.remoteAddress || '?';
  if ((addresses.get(address) || 0) >= MAX_PER_ADDRESS || lines.size >= MAX_PEOPLE * 1.2) return refuse('503 Service Unavailable');
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const l = new Line(socket, address);
  if (early.length) l.data(early);
});
server.on('clientError', (e, socket) => socket.destroy());
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already taken. Try another one: PORT=8090 node server.js` : e.message);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log(`OFFCUT hub is open on ${HOST}:${server.address().port}${HOST === '127.0.0.1' ? ' (this PC only; set HOST=0.0.0.0 to let others in)' : ''}`);
});
setInterval(tick, 50);

/** Moving house: say so, then everybody comes back by themselves and brings their lobby along. */
function shutdown() {
  for (const l of [...lines]) {
    l.person = null;
    l.end('restart');
  }
  server.close();
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('uncaughtException', (e) => console.error('unexpected:', e && e.stack));
