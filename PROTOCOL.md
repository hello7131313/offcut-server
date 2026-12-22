# How games and hubs talk (protocol 1)

Two programs are a hub: `server.js` (Node, for the internet) and `Online/Hub.cs` (C#, runs inside the game so that anybody can host). They do the same, function by function, and `test.mjs` runs the same 34 tests against either (two of them only mean something for the server). Change one, change all three, and raise the version when old games would misunderstand.

The other end is `Online/OnlineLine.cs` (the line), `OnlineTalk.cs` (lobby and match) and `OnlineBook.cs` (friends).

## The line

- WebSocket (RFC 6455), any path. Text frames are JSON control messages with a field `t`, at most 32768 bytes. Binary frames are match traffic, at most 60002 bytes.
- The first message is `hello`, within 10 seconds.
- A game says something at least every 2 seconds, also while it is busy loading: `ping` if there is nothing else. In the Windows game a timer of its own does that, so it also works while the picture stands still. (A browser version would need such a timer too: browsers stop a game whose tab is hidden.) When no message came for 15 seconds, in a match 8 seconds, the server says `bye silent` and hangs up. Whoever was only stuck calls again and gets the seat back.
- WebSocket pings don't count as a sign of life. The front door of a web host answers them by itself, even for a player whose internet is gone. The hub still sends them, every 8 seconds and in a match every 2: on a direct line they measure the distance. (The hub inside the game has no front door. For that one an answered ping counts too, and it waits 25 or 8 seconds.)
- After `bye` nothing more comes. The game hangs up at once, because a front door may keep the line open for another 10 seconds.
- Before the hub hangs up on purpose it says `bye {why}`.
- `GET /` is a small page for people, `GET /health` is `{ok, kind: "server" | "game", v, people, lobbies, hold, up}`.
- The hub inside a game listens on 127.0.0.1 or not at all until the player hosts or invites. It only accepts browsers whose page comes from this PC or the same network.

## Who is who

A game sends its `secret` (made up once, kept in the player's profile). The hub computes h = SHA-256(secret) and from it
- `id` = the first 10 bytes as 20 hex digits,
- the letters of the friend code = for i in 0..5: (h[10+2i] * 256 + h[11+2i]) % 31, looked up in `23456789ABCDEFGHJKMNPQRSTUVWXYZ`. The code people see is `NAME#XXXXXX`; only the part after the # counts.

The secret appears in `hello` and nowhere else, and it is only sent to the player's own hub or the configured server. To somebody else's game a client sends `hash` (h as 64 hex digits) instead of `secret`. Only the C# hub accepts that. So whoever hosts at home can recognise a visitor but can't pretend to be them on the server.

The hub stores nothing. Friends, blocked people and unanswered requests live with the player and come along with every `hello`.

## Values

Everything that arrives is checked field by field, on both ends. A missing or wrong field gets its normal value.

- name: 2 to 12 visible characters, else `NEW KID`. Only signs the game's fonts have: letters, digits, space and `!"$%&'()*+,-./:;=?@[]_`. Accents are folded. No `<`, `>`, `\`, `#`, because names end up in rich text.
- look: at most 200, pack (loadout): at most 80 characters of `A-Za-z0-9_|,.:-`.
- rules: `{mode 0..15, map -1..63 (-1 = surprise), level 0..9, clock 0..9, style 0..2, seats 2..8, fill, open, vote}`. `open: false` is a private lobby. `vote: true`: after every match everybody chooses the next one.
- lobby code: five letters of `23456789BCDFGHJKMNPQRSTVWXZ`.
- chat: at most 60 characters, no links.
- doing: 0 away, 1 in the menus, 2 in a lobby, 3 in a match.

## Game to hub

| t | fields | what happens |
| --- | --- | --- |
| hello | v, secret or hash, run, name, look, pack, level, show, busy, friends [ids], asked [letters or ids], blocked [ids], was? | see below |
| ping | c, ms | answered with `pong {c, h}`, h = the hub's clock. c below 0: only a sign of life. ms (optional): how long an answer takes, as the game measured it; the others see it as this player's ping |
| bye | | leaves everything at once, no seat is kept |
| dress | name?, look?, pack?, level?, show?, busy? | `show: false`: friends see "away". `busy: true`: in the story, so ask before moving me anywhere |
| host | rules | opens a lobby |
| quick | mode (-1 any), rules | the best open lobby or running match with room for me and my party, else a new one that starts by itself |
| join | code, or friend (id), or code `*` | `*`: whatever is going on at this address. The code of my own lobby: back into its running match |
| leave | | answered with `left`; whatever came before that is old news |
| rules | rules, echo | host only, not in a match |
| ready | on, echo | |
| team | team 0/1, echo | not in a match |
| vote | pick (0..2, -1 = none), echo | my vote for the next match, while a vote runs. Can be changed until it is decided |
| ballot | on | host only, not in a match. Calls a vote in the lobby, or calls it off |
| go / stopgo | again (go only) | host only. Three seconds, then the match starts. While a vote runs, go takes the game that is in front; with `again: true`, or when nobody has voted, the rules stay as they are. stopgo also ends a vote and stops a lobby from starting by itself |
| kick | id | host only. That person can't come back unless the host invites them |
| crown | id | host only |
| say | text | to the lobby, else to the party |
| rooms | | answered with the list of open lobbies |
| befriend | tail (six letters), or id (same lobby or party only) | answered with `asked`. Waits until both are here |
| unasked | tail or id | takes a request back |
| answer | kind 0/1/2, id, code, yes | yes or no to an `ask` |
| unfriend, block, unblock | id | |
| invite | id | to my lobby, else to my party. Friends, party and lobby people only |
| leaveparty | | |
| end | map, won | referee or host: the match is over. map: where it was, so the vote offers other places. won: one bit per slot that has won |

## The vote

After `end` (with `rules.vote`), or when the host sends `ballot`, the hub offers three games: the same mode first, then two other modes, each in another place. The first one keeps its place when the host has picked it by hand. The vote is decided 0.8 seconds after everybody who is here has voted, or after 22 seconds (`VOTE`). Most votes win, dice settle a draw. The winner's mode and map go into the rules, and three seconds later the match starts. When nobody has voted, the vote just ends; only a lobby that starts by itself picks one of the three at random. The host changing the rules ends a vote, too.

## Hub to game

| t | fields |
| --- | --- |
| welcome | v, id, code, name, hub (random per run of the hub), now (its clock), hold (seconds a seat waits) |
| bye | why: version, secret, twice (same person from another copy), back (same copy, new line), full, quiet (no hello), silent (nothing heard for too long), bad, restart, closed |
| lobby | the whole lobby, after every change: you, echo, code, key, host, rules, playing, match, referee, go (hub time, 0 = no countdown), auto, shift, ballot, seats [{slot, id, name, look, pack, level, team, ready, vote, wins, gone, out, ping}]. ballot is missing or null when there is no vote, else `{end (hub time), won (-1 while it runs), opts [3 x {mode, map}]}` |
| left | after `leave` |
| out | why: kick, gone |
| start | match, seed, referee, you, running, took, sent, rules, seats. The same for everybody; `running: true` for somebody who comes late |
| resume | match, took |
| pings | pings [one number per slot, ms], every 3 seconds |
| no | re (which message), why: slow, full, party (+ free, need), nolobby, shut, nobody, away, code, late |
| rooms | rooms [{code, host, mode, map, style, people, seats, playing}] |
| chat | id, name, look, text |
| friend | made?, id, name, code, look, level, doing, lobby, join. Only between people who have each other |
| unfriend | id |
| ask | kind (0 be friends, 1 join my party, 2 join my lobby), from {id, name, code, look, level}, code, mode |
| asked, unasked | tail or id |
| declined | name |
| party | people [friend fields + leader]; empty: no party |
| pong | c, h |

`echo`: the number of the last change of mine the hub has seen. Until it catches up, the game keeps showing what the player just picked.

## Match traffic

`[to or from] [flags] [anything]`

- First byte, game to hub: the seat it is for, 255 = everybody else. The hub replaces it with the sender's seat.
- flags bit 0: may be dropped when the line is slow (positions). Bits 4 to 7: the match number modulo 16; frames of another match are ignored.
- Messages arrive in the order they were sent.

## When a line breaks

1. The seat waits `hold` seconds (30). After 3 seconds a missing referee is replaced, after 5 the seat is marked `out`, the crown moves on, and the others play on without them.
2. The game calls again by itself and sends the same `run` and `was`. If the hub still knows it, it answers `resume {took}`: how many messages without the drop flag have arrived from this seat in this match. The game sends the rest again. The hub sends everything the game missed (`was.got` says how much it had). Nothing is lost. If that is too long ago, `start {running: true}` comes instead.
3. If the hub itself was restarted, `was` rebuilds the lobby: `{code, key, you, host, referee, playing, match, seed, auto, clock, got, rules, seats}`. `key` proves that somebody has been in there; it changes with every kick. The first one back rebuilds, the others find their places. `resume {took: -1}` means: ask the referee how things stand. `shift` keeps the match clock where it was: match clock = hub clock + shift.

The same trick moves a lobby from a game's own hub to the server when that wakes up.

## The clock

The game sends `ping {c}` a few times, takes the answer that travelled fastest and sets the hub's clock to h at the middle of the way. `Online.Clock` drifts gently to that value and never goes back during a match.

## Limits

Per line: 20 control messages a second (60 at once), 500 packets a second (1000 at once), 192 KB a second (768 KB at once). Per person: host/join/quick once a second (10 at once), friend and invite messages 0.4 a second (12 at once), chat 0.8 a second (5 at once). Whoever keeps overdoing it hears `bye bad`.
Waiting to go out: from 16 KB on, droppable packets are skipped; at 768 KB the line is cut and comes back by itself.
Kept for a broken line: 600 messages or 128 KB per seat.
