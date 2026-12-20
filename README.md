# tapetum

```
    ▄▄▄▀▀▀▀▀▀▀▄   ▀▀█▀▀ ▄▀▀▀▄ █▀▀▀▄ █▀▀▀▀ ▀▀█▀▀ █   █ █▄ ▄█
▄▄▀▀     █  ▄▀      █   █▀▀▀█ █▀▀▀  █▀▀▀    █   █   █ █ ▀ █
  ▀▀▀▄▄▄▄█ ▀        ▀   ▀   ▀ ▀     ▀▀▀▀▀   ▀    ▀▀▀  ▀   ▀
```

Local AI, without the hardware. Keep using `docent` on your own machine; its
agent runs in a cloud sandbox next to a GPU box, run and billed by your
smartloop account. Nothing to set up and no other accounts.

**Website:** [tapetum.dev](https://tapetum.dev)

```
your machine            agent sandbox                GPU box
docent  ──https──▶    slp agent           ──ssh──▶   slp model host
(the UI)              (2 vCPU, always on)            (L4 / A100 / …)
         ╰──────── created, run and billed by api.smartloop.ai ────────╯
```

The name: the tapetum is the mirror behind a cat's eye that lets it see in
the dark. tapetum is the GPU behind your `docent`: you don't see it, but it
does the heavy lifting.

## Install

```sh
brew install smartloop-labs/tap/tapetum
```

or from source:

```sh
git clone https://github.com/smartloop-labs/tapetum && cd tapetum
npm install && ./bin/tapetum help
```

You also need [Docent](https://smartloop.ai) on this machine:
`curl -fsSL https://smartloop.ai/install | sh`. Docent still works on its own,
without tapetum.

## Quick start

```sh
tapetum login        # sign in to smartloop (opens your browser, confirm the code)
tapetum up           # an on-demand A100 by default; or pick a plan: tapetum up l4-ondemand
docent               # runs on the cloud agent
tapetum down         # delete the sandbox and the GPU box
```

## Commands

| Command | Does |
|---|---|
| `tapetum login` | Sign in with your smartloop account (device code, like Docent's `/login`). `tapetum up` asks for it if needed. |
| `tapetum up [plan]` | Create (or resume) your agent sandbox and GPU box, wait until they're ready, then point `docent` at them. Prints each step. |
| `tapetum status` | The sandbox, the GPU box, and whether this machine is connected. Also what `tapetum` with no command shows. |
| `tapetum stop` | Pause: the sandbox pauses and the GPU box stops, disk kept. `tapetum up` resumes. |
| `tapetum down` | Delete the sandbox, the GPU box and its disk, and point `docent` back at the local agent. Asks first; `-y` skips the prompt. |
| `tapetum open [off]` | Let the sandbox's own URL (the dashboard's Remote row) answer without the agent token, e.g. in a browser; anyone who learns the address can use your agent. `off` needs the token again. Also `:open` / `:close` in the dashboard. |
| `tapetum token` | The agent token, for calling the sandbox's own URL (the dashboard's Remote row): `curl -H "Authorization: Bearer $(tapetum token)" <url>/health`. |
| `tapetum share [off]` | The link to share: your address, as `tapetum url` prints it; `off` replaces it with a new one, so the old one stops answering. |
| `tapetum url [new]` | Your sandbox's own address, `https://<hash>.smartloop.ai` (see [Your address](#your-address)); `new` makes a new one. |
| `tapetum logout` | Forget the sign-in on this machine. |

## The dashboard

![t5m: the agent's models, its API and the GPU box, k9s-style](site/dashboard.svg)

`tapetum` with no command (or `t5m`: t, five letters, m, as kubernetes is k8s) opens a k9s-style
dashboard: your agent's models in a table, logs, and the agent's API URL,
`http://localhost:38540` on this machine (the proxy adds the agent token, so
any HTTP client can call it).

### Your address

Your sandbox has its own address, `https://<hash>.smartloop.ai`, shown in the
dashboard's URL row (or `tapetum url`). It needs no token: start the sandbox
on one machine and point Docent, or any HTTP client, at the address from
another. The hash is made from your account, so the address stays the same
from one sandbox to the next. Anyone who has it can use your agent while the
sandbox runs (billed to you): `:newurl` (or `tapetum url new`) makes a new
one, and the old one stops answering. A paused sandbox doesn't answer.

### Sharing

Your address is the link to share. `:share` in the dashboard (or
`tapetum share`) shows it, e.g. `curl https://<hash>.smartloop.ai/v1/models`.
Unlike a random link, it survives `down` and `up`. To cut off whoever has
it, `:unshare` (or `:newurl`, `tapetum share off`) makes a new one.

| Key | Does |
|---|---|
| `↑`/`↓` `j`/`k` | select a model |
| `a` | use it: docent's project switches to it and it's loaded onto the GPU (downloaded first if it isn't yet) |
| `D` / `x` | download it onto the GPU box / cancel the download |
| `d` / `Enter` | describe it: parameters, context, access, capabilities, state |
| `l` | its logs (`0` there shows all logs) |
| `/` | filter the table or the logs (`!x`: lines without x) |
| `:` | a command: `models`, `logs`, `plans`, `use [model]`, `download [model]`, `share`, `unshare`, `newurl`, `skin [name]`, `up [plan]`, `stop`, `down`, `connect`, `login`, `help`, `q` |
| `u` `s` `ctrl-d` | up, stop, down (asks first) |
| `p` | pick the GPU plan for the next up |
| `t` | next theme: GitHub Dark, Catppuccin, Jade, then the rest (remembered) |
| `Esc` | back · `?` every key · `q` quit |

### Skins

Like k9s, the dashboard's colors come from a skin. `t` cycles them:
`default` (GitHub Dark), `catppuccin` (Mocha), `jade` (Osaka Jade), then the
rest, and remembers the one you stop on. `:skin` lists them and `:skin <name>`
switches; `TAPETUM_SKIN=<name> t5m` picks one for a run. Also shipped: `pastel`
(NVIDIA's green, smartloop's lavender and pink), `k9s` (k9s's own colors),
`mono` and `light` (for a light terminal). Your own go in
`~/.config/tapetum/skins/<name>.yaml` (or `.json`): copy
[`skins/default.yaml`](skins/default.yaml), which lists every key, and change
what you like. Colors are W3C names (`dodgerblue`), `#rrggbb`, or `default`
for the terminal's own; keys you leave out keep the default's. Edits to the
skin in use show at once.

## How it works

`tapetum up` asks api.smartloop.ai for an agent sandbox. The API creates it,
and the sandbox sets itself up:

1. installs slp, the agent runtime;
2. asks the API for a GPU box (L4, A100, …) and installs slp's model host on it;
3. opens an SSH tunnel to the box and starts the agent, behind a token gate.

On your machine, tapetum runs a small proxy on `localhost:38540` that adds
your sandbox's agent token to each request, and writes `~/.config/docent/agent`
so plain `docent` connects to it. If the proxy isn't running (after a reboot),
Docent starts it again. Older Docent versions get a `docent` shim in
`~/.local/bin` that does the same.

The sandbox runs until you stop it or delete it. If it gets paused some other
way (your credit ran out and you added more, or the cloud paused it), the proxy
wakes it the next time Docent asks for something; until it is back, your local
engine answers. One you paused with `tapetum stop` stays paused until
`tapetum up`.

- `DOCENT_LOCAL=1 docent` (`TAPETUM_LOCAL=1` for the shim): run local Docent once.
- `TAPETUM_API`: another smartloop API (default `https://api.smartloop.ai`).
- Sign-in and connection state live in `~/.config/tapetum/` (mode 600).

## Billing

The sandbox and the GPU box are billed to your smartloop account: plan
credits first, then your wallet. Paused and stopped time costs only for the
kept disk. `tapetum down` when you're done.

## Notes

- **GPU:** an on-demand A100 by default. Pick another with `tapetum up <plan>`.
- **On demand only:** the GPU box is never Spot, so Google can't reclaim it
  mid-run. A Spot plan's name (`a100`, `l4`) gets the same GPU on demand;
  GPUs sold only as Spot (H100, TPUs) aren't offered.
- **Docent sign-in:** local models need none. For smartloop's cloud features,
  `/login` in `docent` once.
