<p align="center"><img src="app/assets/tether-icon.svg" width="112" alt="Tether icon"></p>

# Tether

Drive Claude Code on your PC from your phone. Approve permissions, answer Claude's questions, continue finished chats, start new ones in any project, and get a push notification when something needs you.

Tether grew out of [claude-telegram-bridge](https://github.com/MuhidinM/claude-telegram-bridge) by MuhidinM. The Telegram bot is now optional: set a bot token to use it alongside the app (whichever answers first wins), or leave it empty and Telegram isn't loaded at all.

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

## Setup: PC + Android phone over Tailscale (no server needed)

The relay runs inside the agent on your PC. Your phone reaches it through [Tailscale](https://tailscale.com), a free private network, from any Wi-Fi or mobile data. Nothing is exposed to the internet: the relay only accepts loopback and Tailscale addresses.

**1. Tailscale.** Install it on the PC (tailscale.com/download) and on the phone (Play Store), and sign in to the **same account** on both.

**2. The agent on the PC** (once; see [agent/README.md](agent/README.md) for the Telegram part):
```powershell
npm install
copy agent\.env.example agent\.env          # keep RELAY_EMBEDDED=1; Telegram is optional
copy agent\projects.example.json agent\projects.json   # {"*": "D:/Portfolio"} = every folder in it
cd agent; .\install.ps1                     # builds, installs hooks, starts at every logon
```
If Windows Firewall asks about Node.js, allow it on **Private networks**.

**3. The Android app** (built in Expo's cloud; no Android Studio needed):
```powershell
cd app
npx eas-cli@latest login
npx eas-cli@latest init --id <your-expo-project-id>
npx eas-cli@latest build --profile development --platform android
```
Open the link EAS prints on your phone and install the APK. Then start the JS server on the PC with `npx expo start --dev-client` and open it from the app. With Tailscale on, the phone can reach your PC from anywhere.

For a standalone app that doesn't need the dev server, build `--profile preview` instead.

**4. Pair.** On the PC run `npm run pair`, then scan the QR code in the app and check the fingerprints match.

### Other ways to run the relay
- **On a server:** `npm run relay` on a small VPS behind TLS (Caddy: `relay.example.com { reverse_proxy localhost:8080 }`), and in `agent/.env` set `RELAY_EMBEDDED=0` and `RELAY_URL=wss://relay.example.com`.
- **Your own network address:** set `RELAY_PUBLIC_URL` in `agent/.env` to override the address put in the QR code.

## Light on your PC

The agent runs all the time, so it has a budget: **one `node` process, about 50 MB of RAM, 0% CPU while idle** (measured on Windows 11, app-only with the embedded relay; ~54 MB with Telegram on). It never polls; it only works when Claude Code fires a hook or a message arrives.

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

## License

[MIT](LICENSE)
