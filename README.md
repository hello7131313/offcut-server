# The OFFCUT server

This small program lets people find each other over the internet: friends, parties, lobbies, and the messages of a running match.
The game works without it. Then people only find each other on the same Wi-Fi.

It is one file (`server.js`). It needs no packages, no database and no account system, and it writes nothing to disk. If it restarts in the middle of a match, the games bring their lobby back by themselves.

## Put it on the internet for free (Render)

You need a free account at render.com and one at a place for code, like github.com.

1. Make a new, empty repository on GitHub. Put these files in it: `server.js`, `package.json`, `render.yaml`. (Do this on the GitHub page with "Add file", "Upload files".)
2. On Render press **New**, then **Blueprint**, and pick that repository. Render reads `render.yaml` and fills in everything. Press **Apply**.
   If you would rather do it by hand: **New**, **Web Service**, pick the repository, Start Command `node server.js`, plan **Free**, and add the environment variable `HOST` with the value `0.0.0.0`.
3. After a minute Render shows an address, for example `https://YOUR-NAME.onrender.com`. Open it. The page says that the server is up.
4. Tell the game: the same address with `wss://` in front instead of `https://`, so `wss://YOUR-NAME.onrender.com`. There are three places, use one of them:
   - for everybody: the constant `DefaultServer` in `Online/OnlineLine.cs`, before the game is built,
   - next to the game: a text file `server.txt` with only that line in it,
   - in the game: OPTIONS, ONLINE, SERVER ADDRESS.

Good to know: a free Render server goes to sleep after 15 minutes without visitors. Render says that waking up takes about a minute; this small one needed 13 seconds when it was measured. The game doesn't wait for it. You play on your own PC meanwhile, and as soon as the server is awake your lobby moves over, with the same code, even in the middle of a match against rivals.

What the free plan includes (December 2026): 750 hours and 5 GB of traffic a month. A match with three people uses 10 to 15 kB a second in total, so that is many evenings. As long as there is no payment method on your Render account nothing can be charged: when something is used up, the server simply pauses until the next month, and the game goes on finding friends on the same network.

## Change it, pause it, delete it

- **Change it:** put a new file into the GitHub repository. If Render is connected with your GitHub account, it restarts the server with it by itself. If Render only knows the address of the public repository, open the server in the Render dashboard and press **Manual Deploy**, then **Deploy latest commit**. That took 20 seconds when it was measured. Whoever is playing at that moment is connected again by itself, in the same match.
- **Pause or delete it:** in the Render dashboard open the server, then **Settings**. At the very bottom are **Suspend Web Service** and **Delete Web Service**. Without the server the game still finds friends on the same network.

## Try it on your own PC

Install Node.js 18 or newer (nodejs.org), open a terminal in this folder and type

    node server.js

It says where it listens. Only this PC can reach it. Then type in a second terminal

    node test.mjs ws://127.0.0.1:8080

and it checks itself: 34 tests, about two minutes. (`HOLD=4` makes the server let go of lost people sooner, then it takes one minute.) With `node test.mjs wss://your-address` it tests a server on the internet, from the outside, like a player. It sends in about a hundred pretend players for that, so it only starts when nobody is on that server.

## Settings (environment variables)

| Name | Normal | What it does |
| --- | --- | --- |
| `PORT` | 8080 | Where it listens. Render sets this by itself. |
| `HOST` | 127.0.0.1 | `0.0.0.0` lets other computers in. On Render that is the normal value. |
| `HOLD` | 30 | How many seconds somebody whose line broke keeps their seat. |
| `VOTE` | 22 | How many seconds there are to choose the next match. |
| `MAX_PEOPLE` | 1000 | More than that hear "the server is full". |
| `MAX_PER_ADDRESS` | 100 | Connections from one address. |

`/health` answers with a few numbers: how many people, how many lobbies, how long it has been up. No names.

## What it knows about people

Only what is needed while somebody is connected, and only in memory: name, look, level, equipment, who their friends are, whom they have asked or blocked, and the network address (only to count connections). A player is recognised by a secret their own game made up; the server never shows it to anybody. It writes none of this to disk or into its log. When it stops, everything is gone. What the web host itself writes down is up to the web host.

How the messages work is written in `PROTOCOL.md`.
