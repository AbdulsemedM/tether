# Tether

Drive Claude Code on your PC from your phone. Approve permissions, answer Claude's questions, continue finished chats, start new ones in any project, and get a push notification when something needs you.

Tether grew out of [claude-telegram-bridge](https://github.com/MuhidinM/claude-telegram-bridge) by @MuhidinM. The Telegram bot still works; the mobile app is a second way in. Whichever answers first wins.

```
┌──────────── your PC ─────────────┐                    ┌──── your phone ────┐
│ Claude Code ──hooks──▶ agent/    │   outbound wss     │ app/ (Expo)        │
│ Agent SDK  ◀──runner── │         │──────────▶ relay/ ◀────────── wss       │
│                        └─Telegram│  (pairs devices,   │ push via Expo/APNs │
└──────────────────────────────────┘   forwards sealed  └────────────────────┘
                                        boxes, sends push)
```

| Package | What it is |
|---|---|
| [`protocol/`](protocol/) | Wire types shared by everything, and the end-to-end encryption (NaCl box). One TypeScript file, imported as source by Node and Metro. |
| [`agent/`](agent/) | Runs on the PC. Claude Code hooks + Agent SDK runner (the original bridge), plus [`src/remote.ts`](agent/src/remote.ts): the link to the relay. |
| [`relay/`](relay/) | Small WebSocket server you host. Registers devices, pairs them, forwards encrypted messages, sends push notifications. Never sees chat content. |
| [`app/`](app/) | React Native app (Expo SDK 58, Expo Router). |

## Quick start (everything on one machine first)

```powershell
npm install

# 1. Relay
npm run relay                       # ws://0.0.0.0:8080, data in relay/data

# 2. Agent (see agent/README.md for the Telegram part and install.ps1)
copy agent\.env.example agent\.env  # set TELEGRAM_*, and RELAY_URL=ws://<your-LAN-IP>:8080
copy agent\projects.example.json agent\projects.json
npm run agent

# 3. App
npm run app                         # then press a / i, or scan with a development build
npm run pair                        # shows the QR code to scan in the app
```

Push notifications and the camera need a **development build**, not Expo Go: `npx expo run:android` / `npx expo run:ios` in `app/`, or `npx eas-cli@latest build --profile development`. Push also needs an EAS project id (`npx eas-cli@latest init` in `app/`).

For use away from home, run the relay on a small VPS behind TLS (Caddy: `relay.example.com { reverse_proxy localhost:8080 }`) and set `RELAY_URL=wss://relay.example.com`.

## Light on your PC

The agent runs all the time, so it has a budget: **one `node` process, about 55 MB of RAM, 0% CPU while idle** (measured on Windows 11). It never polls; it only works when Claude Code fires a hook or a message arrives.

- `install.ps1` builds `agent/dist/bridge.js`, and the service runs it with plain `node`. There is no TypeScript compiler or `tsx` launcher at runtime; through `tsx` the same agent used 4 processes and ~208 MB.
- Idle time ("are you at the PC?") is read in-process with one Windows call via `koffi`, not from a PowerShell child (that alone was ~83 MB). PowerShell remains only as a fallback.
- The Claude Agent SDK (~20 MB) loads only the first time you start or continue a chat remotely.

Keep it that way: new features should load lazily and avoid timers.

## Security model

Your phone can make your PC run commands, so:

- **No open ports on the PC.** The agent only connects out to the relay.
- **End-to-end encryption.** Agent and app seal every message with X25519 + XSalsa20-Poly1305 (`tweetnacl`). The relay routes ciphertext and stores only device ids, public keys, hashed tokens and push tokens.
- **Pairing a relay can't fake.** The QR code holds the agent's public key and a one-time secret. The app checks that the relay paired it with that key, and proves it scanned the code by sending the secret sealed to the agent. The relay never sees the secret, so it can't pair a phone of its own. Both sides show a fingerprint to compare.
- **Pushes are generic** ("A chat needs your permission") unless you set `PUSH_SHOW_TITLES=1`. They pass through the relay and Expo unencrypted.
- The original bridge's safety rules still apply: `EXCLUDE_DIRS`, risky commands can never be "always allowed", and chats only wait for you in away mode.

## Tests

```powershell
npm test             # protocol, relay, the original Telegram e2e tests, and the app path end to end
npm run typecheck
```

## Roadmap

- **Diff viewer** per turn (agent sends `git diff`, app renders it) with revert per file
- **Git actions**: commit with a generated message, push, open a PR, show CI status
- **Live stream** of tool calls while Claude works (Agent SDK messages → app), and a terminal tail
- **Several PCs** in one app (the protocol already supports it; the app stores one)
- **Rules engine** for approvals ("always allow tests in project X", "always ask for push")
- **Task queue** and scheduled runs, daily digest, cost and token budgets
- Lock-screen **Live Activities** / Android ongoing notification, widgets, voice prompts, share-sheet → new chat
- Biometric confirmation for risky approvals, device list and audit log
- Telegram optional (today the agent still needs a bot token)
