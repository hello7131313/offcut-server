/*
  One test for every hub that speaks PROTOCOL.md, whatever it is written in.

      node test.mjs ws://127.0.0.1:8080            everything
      node test.mjs ws://127.0.0.1:8080 party relay   only tests with these words in their name

  Start the hub with HOLD=4 (server.js) or -hubhold 4 (the one inside the game) and it takes about a minute;
  with the normal 30 seconds a lost seat is kept, about two.

  It sends in about a hundred pretend players. On a server on the internet it therefore only starts when nobody is there
  (FORCE=1 does it anyway), and it keeps out of other people's lobbies.
*/
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';

const url = new URL(process.argv[2] || 'ws://127.0.0.1:8080');
const only = process.argv.slice(3).map((s) => s.toLowerCase());
const secure = url.protocol === 'wss:';
const port = +url.port || (secure ? 443 : 80);
const here = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname); /* anywhere else real people may be playing */
const LETTERS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PATIENCE = Number(process.env.PATIENCE) || 1; /* on a very busy PC: 4 waits four times as long before it calls something broken */
const FAR = secure || process.env.FAR ? 12000 : 0; /* behind the front door of a web host a broken line is noticed later: this much longer */
const everybody = new Set();

function check(ok, what, ...more) {
  if (!ok) throw new Error(what + (more.length ? '  ' + JSON.stringify(more).slice(0, 600) : ''));
}
const same = (a, b, what) => check(JSON.stringify(a) === JSON.stringify(b), what + ':', a, 'should be', b);

// ------------------------------------------------------------ a tiny game
class Game {
  constructor(name = 'KID', more = {}) {
    this.name = name;
    this.more = more;
    this.secret = more.secret || crypto.randomBytes(16).toString('hex');
    this.run = more.run || crypto.randomBytes(8).toString('hex');
    this.box = []; /* control messages nobody has asked for yet */
    this.data = []; /* match traffic */
    this.lobby = null;
    this.party = [];
    this.friends = new Map();
    this.waiting = new Set();
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.got = 0;
    this.start = null;
    everybody.add(this);
  }
  async connect(headers = '') {
    this.socket = secure ? tls.connect({ port, host: url.hostname, servername: url.hostname }) : net.connect(port, url.hostname);
    this.socket.setNoDelay(true);
    this.socket.on('error', () => {});
    this.socket.on('close', () => {
      this.closed = true;
      clearInterval(this.beat);
      this.wake();
    });
    const key = crypto.randomBytes(16).toString('base64');
    let done;
    const ready = new Promise((r) => (done = r));
    let head = Buffer.alloc(0);
    this.socket.on('data', (d) => {
      if (done) {
        head = Buffer.concat([head, d]);
        const at = head.indexOf('\r\n\r\n');
        if (at < 0) return;
        this.head = head.toString('latin1', 0, at);
        d = head.subarray(at + 4);
        const f = done;
        done = null;
        f();
      }
      this.take(d);
    });
    this.socket.on('close', () => done && done());
    this.socket.write(`GET / HTTP/1.1\r\nHost: ${url.host}\r\nUpgrade: websocket\r\nConnection: keep-alive, Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n${headers}\r\n`);
    await ready;
    check(/^HTTP\/1.1 101 /.test(this.head || ''), 'the hub opens the door', this.head);
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    check(new RegExp('sec-websocket-accept: *' + accept.replace(/[+/]/g, '\\$&'), 'i').test(this.head), 'the answer to the key is right');
    return this;
  }
  async hello(more = {}) {
    this.say('hello', { v: 1, secret: this.secret, run: this.run, name: this.name, look: 'kes||||||wave,laugh,point,dance', pack: '0,1,0.1.2.3,-1', level: 3, friends: [], asked: [], blocked: [], ...this.more, ...more, secret: this.secret });
    const w = await this.want('welcome');
    this.id = w.id;
    this.code = w.code;
    this.tail = w.code.split('#').pop();
    this.shift = w.now - performance.now() / 1000;
    /* a sign of life every two seconds, like the real game */
    clearInterval(this.beat);
    this.beat = setInterval(() => this.mute || this.closed || this.say('ping', { c: -1 }), 2000);
    this.beat.unref();
    return this;
  }
  take(d) {
    this.buffer = Buffer.concat([this.buffer, d]);
    for (;;) {
      const b = this.buffer;
      if (b.length < 2) return;
      let n = b[1] & 127;
      let at = 2;
      check(!(b[1] & 128), 'a hub never masks');
      if (n === 126) {
        if (b.length < 4) return;
        n = b.readUInt16BE(2);
        at = 4;
      } else if (n === 127) {
        if (b.length < 10) return;
        n = b.readUInt32BE(6);
        at = 10;
      }
      if (b.length < at + n) return;
      let op = b[0] & 15;
      let body = Buffer.from(b.subarray(at, at + n));
      this.buffer = b.subarray(at + n);
      if (op < 8 && (!op || !(b[0] & 128))) {
        /* a long message in pieces: front doors do that */
        if (op) this.pieces = { op, list: [] };
        this.pieces.list.push(body);
        if (!(b[0] & 128)) continue;
        op = this.pieces.op;
        body = Buffer.concat(this.pieces.list);
        this.pieces = null;
      }
      if (op === 1) this.hear(JSON.parse(body.toString('utf8')));
      else if (op === 2) {
        this.data.push({ from: body[0], flags: body[1], body: body.subarray(2), at: performance.now() });
        if (!(body[1] & 1)) this.got++;
      } else if (op === 9 && !this.deaf) this.raw(10, body);
      else if (op === 10) this.pong = body;
      else if (op === 8) {
        this.closeCode = n >= 2 ? body.readUInt16BE(0) : 0;
        this.hangUp();
      }
      this.wake();
    }
  }
  hear(m) {
    if (m.t === 'lobby') this.lobby = m;
    if (m.t === 'out') this.lobby = null;
    if (m.t === 'party') this.party = m.people;
    if (m.t === 'bye') this.hangUp();
    if (m.t === 'friend') this.friends.set(m.id, m);
    if (m.t === 'unfriend') this.friends.delete(m.id);
    if (m.t === 'start') {
      this.start = m;
      this.got = 0;
    }
    this.box.push(m);
  }
  wake() {
    for (const f of [...this.waiting]) f();
  }
  /** Waits until f() gives something. */
  until(f, what, ms = 2500) {
    ms = ms * PATIENCE + FAR;
    return new Promise((good, bad) => {
      let timer;
      const look = () => {
        let v;
        try {
          v = f();
        } catch (e) {
          v = null;
        }
        if (!v) return false;
        clearTimeout(timer);
        this.waiting.delete(look);
        good(v);
        return true;
      };
      if (look()) return;
      this.waiting.add(look);
      timer = setTimeout(() => {
        this.waiting.delete(look);
        bad(new Error(`${this.name} waited in vain for: ${what}${this.closed ? ' (line closed)' : ''}  last: ${JSON.stringify(this.box.slice(-3)).slice(0, 500)}`));
      }, ms);
    });
  }
  /** The next message of this kind (and only once). */
  want(t, f = () => true, ms) {
    return this.until(() => {
      const i = this.box.findIndex((m) => m.t === t && f(m));
      return i >= 0 && this.box.splice(i, 1)[0];
    }, t + ' ' + f, ms);
  }
  /** Nothing of this kind may come. */
  async quiet(t, f = () => true, ms = 250) {
    await sleep(ms);
    const m = this.box.find((x) => x.t === t && f(x));
    check(!m, `${this.name} should not hear ${t}`, m);
  }
  state(f, what, ms) {
    return this.until(() => this.lobby && f(this.lobby) && this.lobby, 'lobby: ' + (what || f), ms);
  }
  raw(op, body, { fin = 128, mask = true, rsv = 0, length = null } = {}) {
    const n = length ?? body.length;
    const head = [fin | rsv | op];
    if (n < 126) head.push(n);
    else if (n < 65536) head.push(126, n >> 8, n & 255);
    else head.push(127, 0, 0, 0, 0, (n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255);
    if (mask) head[1] |= 128;
    const key = crypto.randomBytes(4);
    const out = Buffer.from(body);
    if (mask) for (let i = 0; i < out.length; i++) out[i] ^= key[i & 3];
    if (!this.closed) this.socket.write(Buffer.concat(mask ? [Buffer.from(head), key, out] : [Buffer.from(head), out]));
  }
  say(t, more = {}) {
    this.raw(1, Buffer.from(JSON.stringify({ t, ...more })));
  }
  send(body, to = 255, drop = false, match = null) {
    const n = match ?? (this.lobby ? this.lobby.match : 0);
    this.raw(2, Buffer.concat([Buffer.from([to, ((n & 15) << 4) | (drop ? 1 : 0)]), Buffer.from(body)]));
  }
  /** Everything said so far has been dealt with. */
  async sync() {
    const c = Math.random();
    this.say('ping', { c });
    await this.want('pong', (m) => m.c === c);
  }
  /** Goodbye, the way the game says it: a close frame, then the end, and nobody waits long for an answer. */
  hangUp() {
    if (this.hung || this.closed) return;
    this.hung = true;
    this.raw(8, Buffer.from([3, 232]));
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 1500).unref();
  }
  /** The player closes the game. */
  quit() {
    if (this.closed || !this.socket) return;
    this.say('bye');
    this.hangUp();
  }
  /** The line breaks: no goodbye. */
  cut() {
    this.socket.destroy();
    this.closed = true;
  }
  /** Same running game, new line. */
  async again(was, more) {
    const g = new Game(this.name, { ...this.more, secret: this.secret, run: this.run, ...more });
    g.match = this.match;
    await g.connect();
    await g.hello({ was });
    return g;
  }
  was(got = this.got) {
    const L = this.lobby;
    return { code: L.code, key: L.key, you: L.you, host: L.host, referee: L.referee, playing: L.playing, match: L.match, seed: this.start ? this.start.seed : 1, auto: L.auto, clock: this.now() + L.shift, got, rules: L.rules, seats: L.seats };
  }
  now() {
    return performance.now() / 1000 + this.shift;
  }
  get mine() {
    return this.lobby && this.lobby.seats.find((s) => s.slot === this.lobby.you);
  }
}
const game = async (name, more) => (await new Game(name, more).connect()).hello();
const games = (...names) => Promise.all(names.map((n) => game(n)));
const PRIVATE = { mode: 1, map: 2, level: 2, clock: 1, style: 0, seats: 8, fill: true, open: false, vote: true };
/** The first hosts, the others join by code. Nobody else can wander in. */
async function gather(names, rules = {}) {
  const all = await games(...names);
  all[0].say('host', { rules: { ...PRIVATE, ...rules } });
  const L = await all[0].state(() => true);
  for (const g of all.slice(1)) {
    g.say('join', { code: L.code });
    await g.state((x) => x.code === L.code);
  }
  for (const g of all) await g.state((x) => x.seats.length === all.length, 'everybody is in');
  return all;
}
async function play(all) {
  all[0].say('go');
  const starts = await Promise.all(all.map((g) => g.want('start', undefined, 4500)));
  return starts;
}
/** One match from start to end; afterwards everybody has the vote in front of them. */
async function playThrough(all, end = {}) {
  await play(all);
  all[0].say('end', { map: 3, won: 1, ...end });
  await Promise.all(all.map((g) => g.state((x) => !x.playing, 'the match is over')));
}
const ballot = (g) => g.state((x) => x.ballot && x.ballot.won < 0, 'a vote is on');
async function befriend(a, b) {
  a.say('befriend', { tail: b.tail });
  const ask = await b.want('ask', (m) => m.kind === 0 && m.from.id === a.id);
  b.say('answer', { kind: 0, id: ask.from.id, yes: true });
  await a.want('friend', (m) => m.id === b.id && m.made);
  await b.want('friend', (m) => m.id === a.id && m.made);
}
const web = (path, method = 'GET') =>
  new Promise((good, bad) => {
    const q = (secure ? https : http).request({ host: url.hostname, port, path, method, agent: false }, (r) => {
      let s = '';
      r.on('data', (d) => (s += d));
      r.on('end', () => good({ status: r.statusCode, body: s, type: r.headers['content-type'] || '' }));
    });
    q.on('error', bad);
    q.setTimeout(4000 * PATIENCE, () => q.destroy(new Error('the web page is slow')));
    q.end();
  });
const health = async () => JSON.parse((await web('/health')).body);
let HOLD = 30;

// ------------------------------------------------------------ what a hub must do
const tests = {
  async 'web page and health'() {
    const p = await web('/');
    check(p.status === 200 && /html/.test(p.type) && /OFFCUT/.test(p.body), 'there is a friendly page', p);
    const h = await health();
    check(h.ok === true && h.v === 1 && h.people >= 0 && h.lobbies >= 0 && h.hold > 0, 'health says so', h);
    check((await web('/nope')).status === 404, 'other pages do not exist');
    check((await web('/', 'POST')).status === 405, 'only GET');
  },
  async 'identity comes from the secret'() {
    const g = await game('KES');
    const h = crypto.createHash('sha256').update(g.secret).digest();
    same(g.id, h.toString('hex', 0, 10), 'id');
    let tail = '';
    for (let i = 0; i < 6; i++) tail += LETTERS[h.readUInt16BE(10 + i * 2) % 31];
    same(g.code, 'KES#' + tail, 'friend code');
    g.cut();
    const again = await game('OTHER NAME', { secret: g.secret });
    same(again.id, g.id, 'same secret, same id');
    same(again.code, 'OTHER NAME#' + tail, 'the code follows the name');
  },
  async 'names are cleaned'() {
    const cases = [
      ['  DOT  ', 'DOT'],
      ['<size=900>BIG', 'size=900BIG'],
      ['a\\u003cb>x', 'au003cbx'],
      ['two   words', 'two words'],
      ['tab\there\n', 'tabhere'],
      ['x', 'NEW KID'],
      ['', 'NEW KID'],
      ['\u202Eevil\u200B', 'evil'],
      ['José Ñandú', 'Jose Nandu'],
      ['ABCDEFGHIJKLMNOPQ', 'ABCDEFGHIJKL'],
      ['ABCDEFGHIJK LMN', 'ABCDEFGHIJK'],
      ['\ud83d\ude00\ud83d\ude00', 'NEW KID'],
      ['a#b#c', 'abc'],
      [42, 'NEW KID'],
      [null, 'NEW KID'],
      [{ a: 1 }, 'NEW KID'],
    ];
    for (const [sent, right] of cases) {
      const g = await game(sent);
      same(g.code.split('#')[0], right, 'name ' + JSON.stringify(sent));
      g.cut();
    }
    const g = await game('KES');
    g.say('dress', { name: 'NEW<b>NAME', look: 'dot|<b>|x', pack: '1,2,<3>', level: 1000 });
    g.say('host', { rules: PRIVATE });
    await g.state((L) => L.seats[0].name === 'NEWbNAME' && L.seats[0].look === 'dot|b|x' && L.seats[0].pack === '1,2,3' && L.seats[0].level === 99);
  },
  async 'the door: version, secret, hello first'() {
    let g = await new Game('OLD').connect();
    g.say('hello', { v: 0, secret: g.secret });
    await g.want('bye', (m) => m.why === 'version');
    await g.until(() => g.closed, 'closed');
    g = await new Game('SHORT').connect();
    g.say('hello', { v: 1, secret: 'abc' });
    await g.want('bye', (m) => m.why === 'secret');
    g = await new Game('RUDE').connect();
    g.say('host', { rules: PRIVATE });
    await g.until(() => g.closed, 'closed');
    g = await new Game('NOISE').connect();
    g.raw(1, Buffer.from('not json'));
    await g.until(() => g.closed, 'closed');
  },
  async 'one shared clock'() {
    const [a, b] = await games('CLOCK A', 'CLOCK B');
    const look = async (g) => {
      let best = [9, 0];
      for (let i = 0; i < 12; i++) {
        const c = performance.now() / 1000;
        g.say('ping', { c });
        const m = await g.want('pong', (x) => x.c === c);
        const now = performance.now() / 1000;
        if (now - c < best[0]) best = [now - c, m.h + (now - c) / 2 - now];
      }
      return best[1];
    };
    const [x, y] = [await look(a), await look(b)];
    check(Math.abs(x - y) < 0.01, 'two games agree within 10 ms', x, y);
  },
  async 'friends: ask, yes, status, no more'() {
    const [a, b] = await games('ANNA', 'BEN');
    await befriend(a, b);
    same([a.friends.get(b.id).name, a.friends.get(b.id).code, a.friends.get(b.id).doing], ['BEN', b.code, 1], 'what Anna sees');
    b.say('host', { rules: { ...PRIVATE, mode: 12, open: true } }); /* a mode the game doesn't have, so that nobody real lands here */
    const L = await b.state(() => true);
    await a.until(() => a.friends.get(b.id).doing === 2 && a.friends.get(b.id).join && a.friends.get(b.id).lobby === L.code, 'Ben is in a lobby and can be joined');
    b.say('rules', { rules: { open: false }, echo: 5 });
    await a.until(() => !a.friends.get(b.id).join && a.friends.get(b.id).lobby === '', 'private: no code');
    check((await b.state((x) => !x.rules.open)).echo === 5, 'the hub says which change it has seen');
    b.say('rules', { rules: { open: true } });
    await a.until(() => a.friends.get(b.id).join, 'open again');
    a.say('join', { friend: b.id });
    await a.state((x) => x.code === L.code);
    b.say('go');
    await a.want('start', undefined, 4500);
    a.say('leave');
    await a.until(() => a.friends.get(b.id).doing === 3, 'Ben plays');
    b.say('dress', { show: false });
    await a.until(() => a.friends.get(b.id).doing === 0, 'Ben hides');
    b.say('dress', { show: true });
    await a.until(() => a.friends.get(b.id).doing === 3, 'Ben shows up');
    b.say('bye');
    await a.until(() => a.friends.get(b.id).doing === 0, 'Ben went home');
    const c = await game('BEN', { secret: b.secret, friends: [a.id] });
    await a.until(() => a.friends.get(b.id).doing === 1, 'Ben is back');
    await c.want('friend', (m) => m.id === a.id && !m.made);
    c.say('unfriend', { id: a.id });
    await a.want('unfriend', (m) => m.id === b.id);
  },
  async 'friends: both must want it'() {
    const [a, b] = await games('ONE', 'TWO');
    /* a claims to be friends with b: b never heard of it */
    const liar = await game('LIAR', { friends: [b.id] });
    await liar.want('unfriend', (m) => m.id === b.id);
    await b.quiet('friend', (m) => m.id === liar.id);
    check(!liar.friends.has(b.id), 'nothing about b');
    a.say('befriend', { tail: b.tail });
    await b.want('ask', (m) => m.from.id === a.id && m.from.name === 'ONE' && m.from.doing === undefined);
    b.say('answer', { kind: 0, id: a.id, yes: false });
    await a.want('unasked', (m) => m.tail === b.tail);
    await a.quiet('friend');
    /* saying yes to somebody who never asked */
    b.say('answer', { kind: 0, id: liar.id, yes: true });
    await b.want('unfriend', (m) => m.id === liar.id);
    /* both ask each other: done */
    a.say('befriend', { tail: b.tail });
    b.say('befriend', { tail: a.tail });
    await a.want('friend', (m) => m.id === b.id && m.made);
    await b.want('friend', (m) => m.id === a.id && m.made);
    a.say('befriend', { tail: 'O0I1LL' });
    await a.want('no', (m) => m.re === 'befriend' && m.why === 'code');
    a.say('befriend', { tail: a.tail });
    await a.want('no', (m) => m.re === 'befriend' && m.why === 'code');
  },
  async 'friends: a request waits for somebody who is away'() {
    const secret = crypto.randomBytes(16).toString('hex');
    const b0 = await game('LATER', { secret });
    const tail = b0.tail;
    b0.say('bye');
    await b0.until(() => b0.closed, 'gone');
    const a = await game('EARLY');
    a.say('befriend', { tail });
    await a.want('asked', (m) => m.tail === tail);
    a.say('bye');
    await sleep(50);
    /* the sender's game keeps the request and brings it along */
    const a2 = await game('EARLY', { secret: a.secret, asked: [tail] });
    const b = await game('LATER', { secret });
    const ask = await b.want('ask', (m) => m.kind === 0 && m.from.id === a.id);
    /* the answer comes while the sender is away: their game brings the request again, ours already has them as a friend */
    a2.say('bye');
    await sleep(50);
    b.say('answer', { kind: 0, id: ask.from.id, yes: true });
    await sleep(50);
    const a3 = await game('EARLY', { secret: a.secret, asked: [tail] });
    await a3.want('friend', (m) => m.id === b.id && m.made);
    await b.want('friend', (m) => m.id === a.id && m.made);
  },
  async 'blocked people get nowhere'() {
    const b = await game('CALM');
    const a = await game('PEST');
    await befriend(a, b);
    b.say('block', { id: a.id });
    await a.want('unfriend', (m) => m.id === b.id);
    a.say('befriend', { tail: b.tail });
    await a.want('asked');
    await b.quiet('ask');
    b.say('host', { rules: { ...PRIVATE, mode: 12, open: true } });
    const L = await b.state(() => true);
    a.say('join', { code: L.code });
    await a.want('no', (m) => m.re === 'join' && m.why === 'shut');
    a.say('rooms');
    const r = await a.want('rooms');
    check(!r.rooms.some((x) => x.code === L.code), 'not in the list');
    a.say('quick', { mode: 12, rules: {} });
    check((await a.state(() => true)).code !== L.code, 'quick match keeps them apart');
    /* in the same lobby by way of somebody else: no chat from a to b */
    const c = await game('HOST');
    c.say('host', { rules: PRIVATE });
    const M = await c.state(() => true);
    b.say('join', { code: M.code });
    await b.state((x) => x.code === M.code);
    a.say('join', { code: M.code });
    await a.state((x) => x.code === M.code);
    a.say('say', { text: 'hello!' });
    await c.want('chat', (m) => m.text === 'hello!' && m.name === 'PEST');
    await b.quiet('chat');
    const b2 = await game('CALM', { secret: b.secret, blocked: [a.id], friends: [a.id] });
    await b2.quiet('friend');
    b2.say('unblock', { id: a.id });
    await b2.sync();
    a.say('befriend', { tail: b.tail });
    await b2.want('ask', (m) => m.from.id === a.id);
  },
  async 'lobby: seats, rules, ready, team, chat'() {
    const [a, b, c] = await gather(['HOST', 'GUEST', 'THIRD'], { seats: 3 });
    check(/^[2-9BCDFGHJKMNPQRSTVWXZ]{5}$/.test(a.lobby.code) && /^[0-9a-f]{32}$/.test(a.lobby.key), 'code and key', a.lobby.code);
    same(a.lobby.seats.map((s) => [s.slot, s.name]), [[0, 'HOST'], [1, 'GUEST'], [2, 'THIRD']], 'seats');
    same([a.lobby.you, b.lobby.you, c.lobby.you, a.lobby.host], [0, 1, 2, 0], 'who is who');
    same(a.lobby.rules, { ...PRIVATE, seats: 3 }, 'rules arrive as sent');
    same(a.lobby.seats.map((s) => s.team), [0, 1, 0], 'teams even out');
    const d = await game('FOURTH');
    d.say('join', { code: a.lobby.code });
    await d.want('no', (m) => m.re === 'join' && m.why === 'full');
    d.say('join', { code: 'ZZZZZ' });
    await d.want('no', (m) => m.re === 'join' && m.why === 'nolobby');
    b.say('rules', { rules: { mode: 5 } });
    a.say('rules', { rules: { mode: 2, map: 99, level: -4, clock: 'x', style: 1.9, seats: 1, fill: 'no', open: null }, echo: 7 });
    const L = await b.state((x) => x.rules.mode === 2);
    same(L.rules, { mode: 2, map: 63, level: 0, clock: 1, style: 1, seats: 3, fill: true, open: false, vote: true }, 'every field is checked, and there is always room for who is here');
    b.say('ready', { on: true, echo: 3 });
    await a.state((x) => x.seats[1].ready);
    check((await b.state((x) => x.echo === 3)).seats[1].ready, 'echo');
    b.say('team', { team: 0 });
    await a.state((x) => x.seats[1].team === 0);
    b.say('say', { text: 'nice hat <b>' });
    const line = await a.want('chat');
    same([line.name, line.text, line.id], ['GUEST', 'nice hat b', b.id], 'chat');
    for (const bad of ['go to www.x.yz', 'http://a', 'evil.com', 'x'.repeat(61), '', 7]) b.say('say', { text: bad });
    await a.quiet('chat');
    a.say('leave');
    await b.state((x) => x.seats.length === 2 && x.host === 1, 'the next one gets the crown');
    d.say('join', { code: b.lobby.code.toLowerCase() });
    check((await d.state(() => true)).you === 0, 'the free seat is used again');
  },
  async 'countdown and start'() {
    const [a, b, c] = await gather(['ALPHA', 'BETA', 'GAMMA'], { style: 1 });
    b.say('go');
    await a.quiet('lobby', (m) => m.go > 0, 200);
    a.say('go');
    const L = await b.state((x) => x.go > 0);
    check(L.go - b.now() > 2 && L.go - b.now() < 3.2, 'three seconds', L.go - b.now());
    a.say('stopgo');
    await b.state((x) => x.go === 0);
    await b.quiet('start', undefined, 200);
    const s = await play([a, b, c]);
    for (const m of s) same([m.seed, m.referee, m.rules, m.seats.map((x) => [x.slot, x.id, x.name, x.team, x.pack]), m.running, m.match], [s[0].seed, 0, s[0].rules, s[0].seats.map((x) => [x.slot, x.id, x.name, x.team, x.pack]), false, 1], 'the same for everybody');
    same(s.map((m) => m.you), [0, 1, 2], 'you');
    check(s[0].seed > 0 && a.lobby.playing && a.lobby.match === 1, 'playing', a.lobby);
    b.say('end');
    await a.quiet('lobby', (m) => !m.playing && m.match === 1, 150);
    a.box = [];
    a.say('end');
    await c.state((x) => !x.playing && x.match === 1 && x.go === 0, 'over');
    const t = await play([a, b, c]);
    check(t[0].match === 2 && t[0].seed !== s[0].seed, 'the second match is another one');
  },
  async 'kick and crown'() {
    const [a, b, c] = await gather(['BOSS', 'RUDE', 'NICE']);
    const key = a.lobby.key;
    b.say('kick', { id: c.id });
    b.say('crown', { id: b.id });
    await sleep(100);
    check(a.lobby.seats.length === 3 && a.lobby.host === 0, 'only the host can');
    const was = b.was();
    a.say('kick', { id: b.id });
    await b.want('out', (m) => m.why === 'kick');
    await a.state((x) => x.seats.length === 2 && x.key !== key, 'gone, and the key changed');
    b.say('join', { code: a.lobby.code });
    await b.want('no', (m) => m.re === 'join' && m.why === 'shut');
    b.cut();
    const b2 = await b.again(was);
    await b2.want('out', (m) => m.why === 'gone');
    a.say('crown', { id: c.id });
    await c.state((x) => x.host === 2);
    c.say('rules', { rules: { mode: 3 } });
    await a.state((x) => x.rules.mode === 3, 'the new host decides');
  },
  async 'parties follow their leader'() {
    const [a, b, c] = await games('LEAD', 'SECOND', 'THIRD');
    await befriend(a, b);
    await befriend(a, c);
    a.say('invite', { id: b.id });
    a.say('invite', { id: c.id });
    const ask = await b.want('ask', (m) => m.kind === 1 && m.from.id === a.id);
    b.say('answer', { kind: 1, id: ask.from.id, yes: true });
    c.say('answer', { kind: 1, id: a.id, yes: true });
    await c.until(() => c.party.length === 3 && c.party[0].leader && c.party[0].id === a.id, 'three in the party');
    a.say('host', { rules: { ...PRIVATE, seats: 2 } });
    const L = await a.state((x) => x.seats.length === 3, 'they come along');
    check(L.rules.seats >= 3 && L.host === 0, 'and there is room for them');
    await b.state((x) => x.code === L.code);
    b.say('leave');
    await a.state((x) => x.seats.length === 2);
    await b.until(() => b.party.find((p) => p.id === a.id).join, 'can come back, though the lobby is private');
    a.say('leave');
    const d = await game('OTHER');
    d.say('host', { rules: { ...PRIVATE, seats: 3 } });
    const M = await d.state(() => true);
    a.say('join', { code: M.code });
    await a.want('no', (m) => m.why === 'party' && m.free === 2 && m.need === 3);
    d.say('rules', { rules: { seats: 4 } });
    await d.state((x) => x.rules.seats === 4);
    a.say('join', { code: M.code });
    await d.state((x) => x.seats.length === 4);
    /* somebody busy with something else is asked, not dragged */
    c.say('dress', { busy: true });
    await c.sync();
    a.say('host', { rules: PRIVATE });
    await c.want('ask', (m) => m.kind === 2 && m.from.id === a.id);
    check(c.lobby.code === M.code, 'c stays');
    await b.state((x) => x.code === a.lobby.code && x.code !== M.code);
    a.say('leaveparty');
    await b.until(() => b.party.length === 2 && b.party.find((p) => p.leader).id === b.id, 'the next one leads');
    c.say('bye');
    await b.until(() => b.party.length === 0, 'one is not a party');
  },
  async 'invites into a lobby'() {
    const [a, b, c] = await games('HOST', 'FRIEND', 'STRANGER');
    await befriend(a, b);
    a.say('host', { rules: PRIVATE });
    const L = await a.state(() => true);
    a.say('invite', { id: c.id });
    await a.want('no', (m) => m.re === 'invite' && m.why === 'away');
    await c.quiet('ask', undefined, 100);
    a.say('invite', { id: b.id });
    const ask = await b.want('ask', (m) => m.kind === 2);
    same([ask.from.name, ask.code, ask.mode], ['HOST', L.code, 1], 'what it says');
    b.say('answer', { kind: 2, id: a.id, code: L.code, yes: false });
    await a.want('declined', (m) => m.name === 'FRIEND');
    b.say('answer', { kind: 2, id: a.id, code: L.code, yes: true });
    await b.want('no', (m) => m.re === 'answer' && m.why === 'late');
    await sleep(50);
    a.say('invite', { id: b.id });
    await b.want('ask', (m) => m.kind === 2);
    b.say('answer', { kind: 2, id: a.id, code: L.code, yes: true });
    await a.state((x) => x.seats.length === 2);
    /* thrown out, then invited back by the host */
    a.say('kick', { id: b.id });
    await b.want('out');
    a.say('invite', { id: b.id });
    await b.want('ask', (m) => m.kind === 2);
    b.say('answer', { kind: 2, id: a.id, code: L.code, yes: true });
    await a.state((x) => x.seats.length === 2);
    c.say('host', { rules: PRIVATE });
    await c.state(() => true);
    c.say('join', { code: a.lobby.code });
    await a.state((x) => x.seats.length === 3);
    c.say('befriend', { id: b.id });
    await b.want('ask', (m) => m.kind === 0 && m.from.id === c.id);
  },
  async 'quick match never waits'() {
    const mode = 13;
    const a = await game('QUICK A');
    a.say('quick', { mode, rules: { mode: 1, map: -1, seats: 6 } });
    const L = await a.state(() => true);
    check(L.auto && L.go > 0 && L.rules.open && L.rules.mode === mode && L.seats.length === 1, 'a new lobby that starts by itself', L);
    await a.want('start', (m) => !m.running, 4500);
    const b = await game('QUICK B');
    b.say('quick', { mode, rules: {} });
    const s = await b.want('start');
    check(s.running && s.you === 1 && s.referee === 0 && s.seed === a.start.seed && s.match === 1 && b.lobby.code === L.code, 'dropped into the running match', s);
    await a.state((x) => x.seats.length === 2);
    const c = await game('QUICK C');
    c.say('quick', { mode: 14, rules: {} });
    check((await c.state(() => true)).code !== L.code, 'another mode is another lobby');
    c.say('rooms');
    const r = (await c.want('rooms')).rooms.find((x) => x.code === L.code);
    same(r, { code: L.code, host: 'QUICK A', mode, map: -1, style: 0, people: 2, seats: 6, playing: true }, 'the list');
    /* a full one is no use */
    a.say('end');
    await b.state((x) => !x.playing && x.ballot, 'everybody may choose the next one');
    if (process.env.VOTE) {
      const n = await b.state((x) => x.ballot && x.ballot.won >= 0 && x.go > 0, 'nobody chooses: the next match comes by itself', (+process.env.VOTE + 2) * 1000);
      same([n.rules.mode, n.rules.map], [n.ballot.opts[n.ballot.won].mode, n.ballot.opts[n.ballot.won].map], 'one of the three');
    }
    a.say('rules', { rules: { seats: 2 } });
    await b.state((x) => x.rules.seats === 2 && !x.ballot && x.go > 0, 'the host changes something: no vote, but it still goes on by itself');
    const d = await game('QUICK D');
    d.say('quick', { mode, rules: {} });
    check((await d.state(() => true)).code !== L.code, 'no room, so a new one');
    for (const g of [a, b, c, d]) g.say('bye');
    if (!here) return; /* 'anything goes' could end in a real lobby */
    const e = await game('ANY');
    e.say('quick', { mode: -1, rules: { mode: 15 } });
    await e.state((x) => x.rules.open);
    e.say('bye');
  },
  async 'relay: order, addresses, senders'() {
    const all = await gather(['R ZERO', 'R ONE', 'R TWO', 'R THREE']);
    const [a, b, c, d] = all;
    a.send('too early');
    await play(all);
    for (let i = 0; i < 300; i++) {
      a.send([i & 255, i >> 8], 255, i % 3 === 0);
      if (i % 3 === 0) b.send([i & 255, i >> 8, 7], 2);
      if (i % 50 === 49) await sleep(10);
    }
    c.send('only you', 0);
    c.send('nobody there', 6);
    c.send('myself', 2);
    c.send('last match', 255, false, 0);
    c.send('the end', 255);
    await d.until(() => d.data.some((m) => m.from === 2), 'the last one');
    await sleep(100);
    const from = (g, s) => g.data.filter((m) => m.from === s);
    for (const g of [b, c, d]) same(from(g, 0).map((m) => m.body[0] | (m.body[1] << 8)), Array.from({ length: 300 }, (_, i) => i), g.name + ' gets everything from 0 in order');
    check(from(c, 0).every((m, i) => (m.flags & 1) === (i % 3 === 0 ? 1 : 0) && m.flags >> 4 === 1), 'the flags arrive as sent');
    same([from(c, 1).length, from(a, 1).length, from(d, 1).length], [100, 0, 0], 'addressed to one');
    same(from(a, 2).map((m) => m.body.toString()), ['only you', 'the end'], 'what 0 hears from 2');
    check(!c.data.some((m) => m.from === 2), 'nobody hears themselves');
    a.send(Buffer.alloc(60000, 5));
    await b.until(() => b.data.some((m) => m.body.length === 60000), 'big ones too');
  },
  async 'late joiner'() {
    const all = await gather(['FIRST', 'SECOND']);
    const [a, b] = all;
    const s = await play(all);
    a.send('before');
    const c = await game('LATE');
    c.say('join', { code: a.lobby.code });
    const m = await c.want('start');
    check(m.running && m.you === 2 && m.seed === s[0].seed && m.seats.length === 3 && m.referee === 0, 'gets the running match', m);
    await a.state((x) => x.seats.length === 3);
    c.send('state please', 0);
    await a.until(() => a.data.some((x) => x.from === 2 && x.body.toString() === 'state please'), 'can ask the referee');
    a.send('here', 2);
    await c.until(() => c.data.length === 1 && c.data[0].body.toString() === 'here', 'and gets an answer, nothing older');
    check(!b.data.some((x) => x.from === 2), 'b is not bothered');
  },
  async 'broken line: back within seconds, nothing lost'() {
    const all = await gather(['KEEP', 'DROP', 'WATCH']);
    let [a, b, c] = all;
    await play(all);
    for (let i = 0; i < 5; i++) a.send([i]);
    b.send('b1');
    await b.until(() => b.data.length === 5, 'five');
    await a.until(() => a.data.length === 1, 'one');
    b.cut();
    await a.state((x) => x.seats[1].gone && !x.seats[1].out, 'shown as gone');
    for (let i = 5; i < 9; i++) a.send([i]);
    a.send([99], 255, true); /* may be lost */
    a.send([9], 1);
    a.send([50], 2);
    await sleep(300);
    const b2 = await b.again(b.was());
    const r = await b2.want('resume');
    same([r.match, r.took], [1, 1], 'the hub says what it has');
    await b2.until(() => b2.data.length === 5, 'what was missed');
    same(b2.data.map((m) => m.body[0]), [5, 6, 7, 8, 9], 'in order');
    await a.state((x) => !x.seats[1].gone, 'back');
    await b2.quiet('start', undefined, 100);
    b2.send('b2');
    await c.until(() => c.data.some((m) => m.body.toString() === 'b2'), 'and can speak');
    /* the hub has not noticed that the old line is dead: the new one takes over */
    const b3 = await b2.again(b2.was(5 + 5));
    await b3.want('resume');
    await b2.until(() => b2.closed, 'old line closed');
    check(!a.lobby.seats[1].gone, 'nobody noticed');
    /* a line that has forgotten too much starts over */
    b3.cut();
    const b4 = await b3.again({ ...b3.was(), got: 99999 });
    check((await b4.want('start')).running, 'fresh start instead of nonsense');
  },
  async 'broken line: too long, seat given up'() {
    const all = await gather(['STAY', 'SLOW', 'LOST']);
    const [a, b, c] = all;
    await play(all);
    b.cut();
    c.cut();
    await a.state((x) => x.seats[1].gone && x.seats[2].gone);
    const out = HOLD > 6;
    if (out) {
      await a.state((x) => x.seats[1].out, 'after 5 seconds the others play on', 7000);
      const b2 = await b.again(b.was());
      check((await b2.want('start')).running, 'has to ask for the state');
      await a.state((x) => !x.seats[1].out && !x.seats[1].gone);
    }
    await a.state((x) => !x.seats.some((s) => s.slot === 2), 'the seat is free', (HOLD + 3) * 1000);
    const c2 = await c.again({ ...c.was(), key: '0'.repeat(32) });
    await c2.want('out', (m) => m.why === 'gone');
  },
  async 'referee leaves, referee drops'() {
    const all = await gather(['REF ONE', 'REF TWO', 'REF THREE']);
    const [a, b, c] = all;
    await play(all);
    a.say('leave');
    await c.state((x) => x.referee === 1 && x.host === 1 && x.playing, 'the next one takes over at once');
    a.say('end');
    b.say('crown', { id: c.id });
    await c.state((x) => x.host === 2 && x.referee === 1 && x.playing, 'a new host is not a new referee');
    b.cut();
    await c.state((x) => x.referee === 2, 'and after 3 seconds when the line breaks', 4500);
    const b2 = await b.again(b.was());
    await b2.state((x) => x.referee === 2 && x.host === 2, 'the old referee is a player now');
    c.say('end');
    await b2.state((x) => !x.playing);
  },
  async 'somebody goes silent, whoever answers the pings'() {
    if (h.kind !== 'server') return; /* the hub inside the game has no front door before it */
    const all = await gather(['HEARS', 'SILENT', 'HEARS TOO']);
    const [a, b, c] = all;
    await play(all);
    await sleep(1000);
    b.mute = true; /* its cable is out, but the front door goes on answering pings */
    await a.state((x) => x.seats[1].gone, 'noticed', 11000);
    await b.want('bye', (m) => m.why === 'silent'); /* whoever was only stuck should know, and come back */
    check(!a.lobby.seats[0].gone && !a.lobby.seats[2].gone, 'and only that one');
    const b2 = await b.again(b.was());
    await b2.want('resume');
    await c.state((x) => !x.seats[1].gone, 'back');
  },
  async 'how far away somebody is'() {
    if (h.kind !== 'server') return;
    const [a, b] = await gather(['NEAR', 'FAR']);
    b.say('ping', { c: 1, ms: 87.4 });
    await a.want('pings', (m) => m.pings[1] === 87, 4500);
    b.say('ping', { c: 1, ms: 123456 });
    await a.want('pings', (m) => m.pings[1] === 999, 4500);
    b.say('ping', { c: 1, ms: 'fast' });
    b.say('ping', { c: 1, ms: -5 });
    await b.sync();
    await a.want('pings', (m) => m.pings[1] === 999, 4500);
  },
  async 'the host drops in the lobby'() {
    const all = await gather(['H GONE', 'H NEXT']);
    const [a, b] = all;
    a.cut();
    await b.state((x) => x.seats[0].gone && x.host === 0, 'a moment of patience');
    await b.state((x) => x.host === 1, 'then the next one gets the crown', 7000);
    b.say('go');
    await b.want('start', undefined, 4500);
  },
  async 'a fresh copy of the game is offered the way back'() {
    const all = await gather(['HOME', 'CRASH']);
    const [a, b] = all;
    await play(all);
    b.cut();
    await sleep(100);
    const b2 = await game('CRASH', { secret: b.secret });
    const ask = await b2.want('ask', (m) => m.kind === 2 && m.code === a.lobby.code);
    await a.state((x) => x.seats.length === 1, 'the seat is free');
    b2.say('answer', { kind: 2, id: ask.from.id, code: ask.code, yes: true });
    check((await b2.want('start')).running, 'and back in');
  },
  async 'the same person twice'() {
    const a = await game('TWIN');
    const b = await game('TWIN', { secret: a.secret });
    await a.want('bye', (m) => m.why === 'twice');
    await a.until(() => a.closed, 'closed');
    b.say('rooms');
    await b.want('rooms');
  },
  async 'a hub that forgot everything'() {
    /* what happens after the hub itself was restarted: nobody knows the code, the games bring their lobby along */
    const [a, b, c] = await gather(['MEM A', 'MEM B', 'MEM C'], { mode: 2 });
    await play([a, b, c]);
    const code = 'XX' + Array.from({ length: 3 }, () => '23456789BCDFGHJKMNPQRSTVWXZ'[crypto.randomInt(27)]).join('');
    const key = crypto.randomBytes(16).toString('hex');
    const mem = (g) => ({ ...g.was(), code, key, match: 5, seed: 777, referee: 1, clock: 5000 });
    const [ma, mb, mc] = [mem(a), mem(b), mem(c)];
    for (const g of [a, b, c]) g.say('bye');
    await sleep(100);
    const b2 = await b.again(mb);
    const L = await b2.state(() => true);
    same([L.code, L.you, L.host, L.referee, L.playing, L.match, L.rules.mode, L.seats.map((s) => [s.name, s.gone])], [code, 1, 0, 1, true, 5, 2, [['MEM A', true], ['MEM B', false], ['MEM C', true]]], 'rebuilt');
    same((await b2.want('resume')).took, -1, 'but what was under way may be lost');
    check(Math.abs(b2.now() + L.shift - 5000) < 0.5, 'the clock goes on', b2.now() + L.shift);
    const thief = await new Game('THIEF').connect();
    await thief.hello({ was: { ...ma, key: 'f'.repeat(32) } });
    await thief.want('out', (m) => m.why === 'gone');
    const a2 = await a.again(ma);
    await a2.want('resume');
    check((await a2.state((x) => x.seats.length === 3)).you === 0, 'own seat again');
    a2.send('still here', 255, false, 5);
    await b2.until(() => b2.data.some((m) => m.from === 0 && m.body.toString() === 'still here'), 'and it goes on');
    const c2 = await c.again(mc);
    await a2.state((x) => x.seats.every((s) => !s.gone), 'everybody is back');
    c2.say('leave');
    const d = await game('NEWCOMER');
    d.say('join', { code });
    check((await d.want('start')).running && d.start.seed === 777, 'others can still join');
    /* nonsense in the memory */
    for (const w of [{ ...ma, code: 'AEIOU' }, { ...ma, code: 'XXXXX', seats: 'no', rules: 7, you: -9, host: 99, referee: 'x', clock: 'later', match: 1e99, seed: {}, playing: 1 }, { ...ma, code: 'XXXX2', seats: Array(50).fill({ slot: 1, id: a.id }) }, [], { code: null }]) {
      const g = await new Game('CONFUSED').connect();
      await g.hello({ was: w });
      await g.until(() => g.box.some((m) => m.t === 'out' || m.t === 'lobby'), 'an answer');
      g.say('bye');
    }
  },
  async 'too much is too much'() {
    const [a, b] = await gather(['FLOOD', 'VICTIM']);
    await play([a, b]);
    for (let i = 0; i < 400; i++) a.say('ready', { on: i % 2 === 0 });
    await a.until(() => a.closed, 'a flood of words ends the call', 4000);
    b.say('rooms');
    await b.want('rooms');
    const c = await game('PACKETS');
    c.say('join', { code: b.lobby.code });
    await c.want('start');
    for (let i = 0; i < 9000; i++) c.send([1, 2, 3], 255);
    await c.until(() => c.closed, 'so does a flood of packets', 4000);
    check(b.data.length < 7000, 'and most of it never arrives', b.data.length);
    b.say('rooms');
    await b.want('rooms');
    const d = await game('GUESSER');
    for (let i = 0; i < 25; i++) d.say('join', { code: 'QQQQ' + '23456789'[i % 8] });
    await d.want('no', (m) => m.why === 'slow');
    const e = await game('CHATTER');
    e.say('host', { rules: PRIVATE });
    for (let i = 0; i < 9; i++) e.say('say', { text: 'hi ' + i });
    await e.want('no', (m) => m.re === 'say' && m.why === 'slow');
    check(e.box.filter((m) => m.t === 'chat').length <= 6, 'chat has a pace');
  },
  async 'broken frames'() {
    const bad = [
      ['no mask', (g) => g.raw(1, Buffer.from('{"t":"rooms"}'), { mask: false }), 1002],
      ['reserved bits', (g) => g.raw(1, Buffer.from('{"t":"rooms"}'), { rsv: 64 }), 1002],
      ['unknown kind', (g) => g.raw(3, Buffer.from('x')), 1002],
      ['long ping', (g) => g.raw(9, Buffer.alloc(126)), 1002],
      ['ping in pieces', (g) => g.raw(9, Buffer.alloc(3), { fin: 0 }), 1002],
      ['a piece of nothing', (g) => g.raw(0, Buffer.from('x')), 1002],
      ['text too big', (g) => g.raw(1, Buffer.alloc(40000, 32)), 1009],
      ['data too big', (g) => g.raw(2, Buffer.alloc(70000)), 1009],
      ['announces 4 GB', (g) => g.raw(2, Buffer.alloc(10), { length: 0xffffffff }), 1009],
      ['not utf-8', (g) => g.raw(1, Buffer.from([0x7b, 0xff, 0xfe, 0x7d])), 1007],
    ];
    await Promise.all(
      bad.map(async ([what, f, code]) => {
        if (FAR && what.includes('ping')) return; /* those never get past the front door */
        const g = await game('BROKEN');
        f(g);
        await g.until(() => g.closed, 'closed after: ' + what);
        if (!FAR) same(g.closeCode, code, 'close code after: ' + what);
      })
    );
    const g = await game('PIECES');
    const s = Buffer.from('{"t":"rooms"}');
    g.raw(1, s.subarray(0, 4), { fin: 0 });
    g.raw(9, Buffer.from('hey'));
    g.raw(0, s.subarray(4, 9), { fin: 0 });
    g.raw(0, s.subarray(9));
    await g.want('rooms');
    await g.until(() => g.pong && g.pong.toString() === 'hey', 'a ping in between is answered');
    /* one byte at a time */
    const whole = [];
    const write = g.socket.write;
    g.socket.write = (b) => whole.push(b);
    g.say('rooms');
    g.socket.write = write;
    g.deaf = g.mute = true; /* an answer to a ping would land in the middle */
    for (const byte of Buffer.concat(whole)) {
      g.socket.write(Buffer.from([byte]));
      await sleep(1);
    }
    g.deaf = g.mute = false;
    await g.want('rooms');
    /* somebody who isn't a game at all */
    for (const noise of ['GET / HTTP/1.1\r\n\r\n', 'hello?\r\n\r\n', '\x16\x03\x01\x02\x00', 'GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n', 'GET /' + 'x'.repeat(20000), 'GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: short\r\n\r\n']) {
      const k = secure ? tls.connect({ port, host: url.hostname, servername: url.hostname }) : net.connect(port, url.hostname);
      let heard = '';
      k.on('error', () => {});
      k.on('data', (d) => (heard += d));
      k.write(noise, 'latin1');
      await sleep(60);
      check(!/ 101 /.test(heard), 'no upgrade for ' + noise.slice(0, 30), heard);
      k.destroy();
    }
  },
  async 'vote: three different games, most votes win, and off it goes'() {
    const all = await gather(['ANNA', 'BEN', 'CLEO'], { map: -1 });
    const [a, b, c] = all;
    await playThrough(all, { won: 5 });
    const L = await ballot(a);
    const o = L.ballot.opts;
    same([o.length, new Set(o.map((x) => x.mode)).size, new Set(o.map((x) => x.map)).size, o[0].mode], [3, 3, 3, 1], 'three games in three places, the same game first');
    check(o.every((x) => x.map >= 0 && x.map < 6 && x.map !== 3 && x.mode >= 0 && x.mode < 4), 'real places, and not the one we come from', o);
    same(L.seats.map((s) => s.wins), [1, 0, 1], 'who has won so far');
    same(L.seats.map((s) => s.vote), [-1, -1, -1], 'nobody has voted yet');
    same((await ballot(c)).ballot.opts, o, 'everybody sees the same three');
    b.say('vote', { pick: 2, echo: 7 });
    check((await b.state((x) => x.seats[1].vote === 2, 'Ben has voted')).echo === 7, 'the hub says which vote it has seen');
    a.say('vote', { pick: 1 });
    a.say('vote', { pick: 2 });
    c.say('vote', { pick: 0 });
    const D = await a.state((x) => x.ballot && x.ballot.won >= 0, 'decided');
    same([D.ballot.won, D.rules.mode, D.rules.map, D.rules.level], [2, o[2].mode, o[2].map, 2], 'most votes win, everything else stays');
    a.say('vote', { pick: 0 });
    const s = await Promise.all(all.map((g) => g.want('start', undefined, 4500)));
    same(s.map((x) => [x.rules.mode, x.rules.map]), all.map(() => [o[2].mode, o[2].map]), 'everybody starts the game that won');
    const P = await a.state((x) => x.playing, 'playing');
    same([P.ballot ?? null, P.seats.map((x) => x.vote)], [null, [-1, -1, -1]], 'the vote is gone');
  },
  async 'vote: the host skips it, stops it, picks by hand, or switches it off'() {
    const all = await gather(['ANNA', 'BEN']);
    const [a, b] = all;
    await playThrough(all);
    const o = (await ballot(b)).ballot.opts;
    same(o[0], { mode: 1, map: 2 }, 'the host picked this place by hand: it stays');
    b.say('go');
    b.say('ballot', { on: false });
    await sleep(150);
    check((await b.state(() => true)).ballot, 'only the host can');
    b.say('vote', { pick: 1 });
    await a.state((x) => x.seats[1].vote === 1, 'Ben has voted');
    a.say('go', { again: true });
    const again = await b.want('start', undefined, 4500);
    same([again.rules.mode, again.rules.map], [1, 2], 'play again: the same game, whatever the votes say');
    await a.want('start');
    a.say('end', { map: 2 });
    await ballot(b);
    b.say('vote', { pick: 1 });
    await a.state((x) => x.seats[1].vote === 1, 'Ben has voted again');
    a.say('go');
    const D = await b.state((x) => x.ballot && x.ballot.won >= 0, 'start now takes what is in front');
    same(D.ballot.won, 1, 'the only vote');
    a.say('stopgo');
    const S = await b.state((x) => !x.go, 'stopped');
    same([S.ballot ?? null, S.rules.mode], [null, D.ballot.opts[1].mode], 'no vote, but the game that won stays set');
    a.say('ballot', { on: true });
    await ballot(b);
    const other = (S.rules.mode + 1) % 4;
    a.say('rules', { rules: { mode: other } });
    same((await b.state((x) => x.rules.mode === other, 'picked by hand')).ballot ?? null, null, 'then there is nothing to vote on');
    a.say('ballot', { on: true });
    await ballot(b);
    a.say('ballot', { on: false });
    await b.state((x) => !x.ballot, 'called off');
    a.say('rules', { rules: { vote: false } });
    await b.state((x) => x.rules.vote === false, 'no more votes');
    await playThrough(all);
    same((await b.state(() => true)).ballot ?? null, null, 'the match ends without one');
  },
  async 'vote: who leaves does not count, who comes may vote, nobody votes'() {
    const all = await gather(['ANNA', 'BEN', 'CLEO']);
    const [a, b, c] = all;
    await playThrough(all);
    const L = await ballot(a);
    a.say('vote', { pick: 1 });
    b.say('vote', { pick: 1 });
    await a.state((x) => x.seats[1].vote === 1, 'two have voted');
    const d = await game('DEV');
    d.say('join', { code: L.code });
    same((await ballot(d)).ballot.opts, L.ballot.opts, 'somebody new sees it too');
    c.say('leave');
    await sleep(1200);
    check((await a.state((x) => x.seats.length === 3)).ballot.won < 0, 'still waiting for the new one');
    d.say('vote', { pick: 0 });
    await a.state((x) => x.ballot && x.ballot.won === 1, 'decided');
    a.say('stopgo');
    await a.state((x) => !x.ballot, 'stopped');
    if (!process.env.VOTE) return;
    a.say('ballot', { on: true });
    await ballot(a);
    const N = await a.state((x) => !x.ballot, 'time is up', (+process.env.VOTE + 2) * 1000);
    same([N.go, N.playing], [0, false], 'nobody voted: nothing happens by itself');
  },
  async 'nonsense in every message'() {
    const words = ['ping', 'dress', 'host', 'quick', 'join', 'leave', 'rules', 'ready', 'team', 'go', 'stopgo', 'kick', 'crown', 'say', 'rooms', 'befriend', 'unasked', 'answer', 'unfriend', 'block', 'unblock', 'invite', 'leaveparty', 'end', 'vote', 'ballot', 'hello', 'nothing', '__proto__', 'constructor', 'toString'];
    const fields = ['c', 'name', 'look', 'pack', 'level', 'show', 'busy', 'rules', 'mode', 'code', 'friend', 'echo', 'on', 'team', 'id', 'text', 'tail', 'kind', 'yes', 'was', 'pick', 'again', 'map', 'won', '__proto__'];
    const said = here ? words : words.filter((w) => w !== 'host' && w !== 'quick'); /* with junk in them these two mean: any lobby will do */
    const junk = [null, true, -1, 1e308, -0.5, '', 'x', '<b>', [], {}, [[]], { a: { b: { c: 1 } } }, 'a'.repeat(5000), [null], '\u0000', 9007199254740993, '\ud800'];
    const rnd = (a) => a[crypto.randomInt(a.length)];
    await Promise.all(
      Array.from({ length: 6 }, async (_, k) => {
        let g = await game('FUZZ ' + k);
        for (let i = 0; i < 260; i++) {
          if (g.closed) g = await game('FUZZ ' + k);
          const m = {};
          for (let j = crypto.randomInt(6); j >= 0; j--) m[rnd(fields)] = rnd(junk);
          if (i % 3 === 0) m.rules = Object.fromEntries(['mode', 'map', 'level', 'clock', 'style', 'seats', 'fill', 'open', 'vote'].map((f) => [f, rnd(junk)]));
          g.say(rnd(said), m);
          if (i % 10 === 0) await sleep(12);
        }
        g.cut();
      })
    );
    const g = await game('DEEP');
    g.raw(1, Buffer.from('{"t":"rooms","x":' + '['.repeat(9000) + ']'.repeat(9000) + '}'));
    g.raw(1, Buffer.from('{"t":"rooms","x":'));
    g.raw(1, Buffer.from('[]'));
    await sleep(100);
    const ok = await game('AFTER');
    ok.say('rooms');
    await ok.want('rooms');
  },
  async 'somebody who never reads'() {
    const [a, b, c] = await gather(['TALKER', 'ASLEEP', 'AWAKE']);
    await play([a, b, c]);
    b.socket.pause();
    b.deaf = true;
    const block = Buffer.alloc(3000, 1);
    let worst = 0;
    let n = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < 3000) {
      block.writeDoubleBE(performance.now(), 0);
      a.send(block, 255, true);
      a.send([n & 255, n >> 8], 255);
      n++;
      await sleep(25);
    }
    await c.until(() => c.data.filter((m) => m.body.length === 2).length >= n, 'every message for the third one', 5000);
    for (const m of c.data) if (m.body.length === 3000) worst = Math.max(worst, m.at - m.body.readDoubleBE(0));
    same(c.data.filter((m) => m.body.length === 2).length, n, 'the third one hears everything');
    check(worst < 400 * PATIENCE, 'and in time', worst);
    b.cut();
  },
  async 'sixty at once'() {
    const all = [];
    for (let k = 0; k < 3; k++) all.push(...(await Promise.all(Array.from({ length: 20 }, (_, i) => game('N' + (k * 20 + i) + ' KID')))));
    const groups = [];
    for (let i = 0; i < 60; i += 6) groups.push(all.slice(i, i + 6));
    await Promise.all(
      groups.map(async (g) => {
        g[0].say('host', { rules: PRIVATE });
        const L = await g[0].state(() => true);
        for (const x of g.slice(1)) x.say('join', { code: L.code });
        for (const x of g) await x.state((y) => y.seats.length === 6, 'all six', 5000);
        await play(g);
      })
    );
    let late = 0;
    const t0 = performance.now();
    for (let n = 0; n < 60; n++) {
      for (const g of all) {
        const b = Buffer.alloc(60);
        b.writeDoubleBE(performance.now(), 0);
        b.writeUInt16BE(n, 8);
        g.send(b, 255, n % 2 === 0);
      }
      const until = t0 + (n + 1) * 33;
      await sleep(Math.max(1, until - performance.now()));
    }
    /* two kinds: the odd ones must all arrive, in order, always. The even ones may be skipped when a line is slow; on a quiet PC none is */
    const sure = (g) => g.data.filter((m) => m.body.readUInt16BE(8) % 2 === 1);
    await Promise.all(all.map((g) => g.until(() => sure(g).length >= 150, 'the 150 messages that may not be dropped', 5000)));
    await sleep(400);
    let loose = 0;
    for (const g of all) {
      same(sure(g).length, 150, 'everybody hears the other five, every time');
      const last = {};
      for (const m of sure(g)) {
        const n = m.body.readUInt16BE(8);
        check(last[m.from] === undefined ? n === 1 : n === last[m.from] + 2, 'in order', [m.from, last[m.from], n]);
        last[m.from] = n;
      }
      loose += g.data.length - 150;
      for (const m of g.data) late = Math.max(late, m.at - m.body.readDoubleBE(0));
    }
    console.log(`      9000 of 9000 that must arrive, ${loose} of 9000 that may be dropped, slowest ${late.toFixed(0)} ms`);
    if (PATIENCE === 1) same(loose, 9000, 'on a quiet PC nothing is skipped');
    check(late < 500 * PATIENCE, 'in time', late);
    for (const g of all) g.say('bye');
  },
};

// ------------------------------------------------------------ go
const wait = async () => {
  for (let i = 0; i < 60; i++) {
    try {
      return await health();
    } catch (e) {
      await sleep(500);
    }
  }
  throw new Error('nobody answers at ' + url.href);
};
const h = await wait();
if (!here && h.people && !process.env.FORCE) {
  console.log(`${h.people === 1 ? 'Somebody is' : h.people + ' people are'} on that server right now. This test sends in about a hundred pretend players, so try again when nobody is there. (FORCE=1 does it anyway.)`);
  process.exit(2);
}
HOLD = h.hold;
console.log(`testing ${url.href}  (${h.kind} hub, a lost seat waits ${HOLD} s)`);
const slow = new Set(['broken line: too long, seat given up', 'referee leaves, referee drops', 'the host drops in the lobby', 'somebody who never reads', 'somebody goes silent, whoever answers the pings', 'how far away somebody is']);
let good = 0;
const failed = [];
const run = async (name) => {
  const t = performance.now();
  try {
    await tests[name]();
    good++;
    console.log(`ok    ${name}  ${((performance.now() - t) / 1000).toFixed(1)} s`);
  } catch (e) {
    failed.push(name);
    console.log(`FAIL  ${name}\n      ${e.message}\n      ${String(e.stack).split('\n').filter((l) => /test\.mjs/.test(l)).slice(0, 3).map((l) => l.trim()).join(' ')}`);
  }
};
const names = Object.keys(tests).filter((n) => !only.length || only.some((o) => n.toLowerCase().includes(o)));
if (FAR) for (const n of names) if (/\.cut\(\)/.test(String(tests[n]))) slow.add(n); /* they mostly wait, so they wait together */
const side = Promise.all(names.filter((n) => slow.has(n)).map(run));
for (const n of names) if (!slow.has(n) && n !== 'sixty at once') await run(n);
await side;
for (const g of everybody) g.quit();
await sleep(300 + FAR / 4);
if (names.includes('sixty at once')) await run('sixty at once');
for (const g of everybody) g.quit();
/* and in the end nobody is left behind */
let left;
for (let i = 0; i < (HOLD + 9) * 2; i++) {
  left = await wait();
  if (left.people <= h.people && left.lobbies <= h.lobbies) break;
  await sleep(500);
}
if (left.people > h.people || left.lobbies > h.lobbies) {
  const what = `people left behind: ${left.people}, lobbies: ${left.lobbies}`;
  if (here) failed.push(what);
  else console.log(`note: ${what}. Or somebody real has come in meanwhile.`);
}
console.log(failed.length ? `${good} good, ${failed.length} FAILED: ${failed.join(', ')}` : `all ${good} good`);
process.exit(failed.length ? 1 : 0);
