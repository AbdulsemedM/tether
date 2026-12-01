# Tether agent (Claude ↔ Telegram bridge)

> This is the PC side of [Tether](../README.md). It is the original claude-telegram-bridge, plus a link to the Tether mobile app ([`src/remote.ts`](src/remote.ts)). For the app: set `RELAY_URL` in `.env`, restart the agent, and run `npm run pair`. Everything below about Telegram still applies. Run `npm install` from the repo root (npm workspaces).

Leave the PC and keep driving Claude Code from Telegram:
- Finished chats ping you and **wait for your reply** while you're away.
- Permission prompts and Claude's questions show up as **buttons**.
- `/new <project> <prompt>` starts a chat from your phone, with a live progress card.

Everything runs on your PC. Telegram is reached by long polling, so no port is opened.

## Setup (once)
1. In Telegram, open **@BotFather**, send `/newbot`, and copy the token.
2. `copy .env.example .env` and set `TELEGRAM_BOT_TOKEN=`.
3. `npm start`, send `/start` to your bot, put the user id it replies with into `TELEGRAM_USER_ID=`, then stop it with Ctrl+C.
4. `copy projects.example.json projects.json` and edit it: the short names you can use with `/new`.
5. In PowerShell: `.\install.ps1`. This generates the secret, adds the hooks to `~/.claude/settings.json` (with a backup), and starts the bridge now and at every logon. If the bridge ever crashes, it restarts itself.
6. Restart the Claude app so it loads the hooks.

Run `.\install.ps1` again after updating the code; it restarts the bridge. Remove everything with `.\install.ps1 -Uninstall`.

## One thread per chat (recommended)
In @BotFather, open your bot's settings and turn on **threaded mode** (topics). The bridge then gives every Claude chat its own topic in the bot, named after the chat. Inside a topic you just type to reply, with no need to use Telegram's reply. Commands like /status and /new work anywhere.

The bridge notices the setting within 5 minutes, or straight away when you send /status. If you delete a topic, the next message makes a new one. Without threaded mode, everything works in one feed as described below.

## What the messages look like
```
🟦 Fix login bug · 🟢 Finished
📁 webapp · 14:05

…Claude's answer (long ones fold into a tap-to-expand quote)…

[Continue] [Run tests] [Summarize]
[✓ Let it stop] [🔕 Mute chat]
```
- **Line 1** is what your phone's notification shows: the chat (its colour square + title) and the status.
- Each chat keeps its own colour, so 🟦 and 🟪 are always different chats.
- Once you answer, the buttons are replaced by what happened, e.g. `↩️ You replied: "add tests"`, `⌛ No reply in time`, `🖥️ Released, you're back`.
- Your replies get a 👍 reaction instead of an extra "sent" message.

## Using it
| You do | What happens |
|---|---|
| **Reply** to a bot message | Goes to that chat |
| Send a **plain message** | Goes to the chat waiting on you, or the chat you 📌 pinned in /status |
| Tap a **quick reply** | Sends that text (set them with `QUICK_REPLIES` in `.env`) |
| Tap **✓ Let it stop** | The chat stops waiting and ends its turn |
| Tap **🔕 Mute chat** | That chat stops pinging you (unmute in /status) |
| Tap **♾ Allow all in this chat** | That tool is allowed for the rest of the chat; risky commands like `rm`, `git push` still ask |
| `/status` | Dashboard: every chat, what's waiting, pin/mute buttons, away toggle |
| `/away`, `/back` | Turn away mode on/off by hand |
| `/last` | Re-show the current chat's last answer |
| `/new sirna add a health check` | New chat in that project, with a live progress card and a ⏹ Stop button |
| `/stop` | Stop a chat the bridge is running |
| `/clear` | Delete every message in this Telegram chat (last 48 h) |

**Auto away:** when a chat finishes or needs you, the bridge checks how long the PC has had no keyboard or mouse input. If it's been `AUTO_AWAY_MINUTES` (default 10) or more, it pings you; otherwise it stays silent. It never sends "away on/off" messages. If you come back to the PC while a chat is waiting for you, the wait is released quietly and the ping says so. `/away` forces pings on. `/back` turns them off until you next use the PC.

Finished messages also list the files Claude changed in that turn, folded so you can tap to expand them.

**Quiet by design:**
- A turn that something in the background started (e.g. a task finishing) doesn't ping you. Only turns you started do.
- If a chat finishes but still has background work running, you get a ping that doesn't wait, so that work can still report back.

**App restarts:** if the Claude app restarts a chat under a new id, the bridge treats it as the same chat: same colour, and replies to old messages still work.

If you reply after a chat stopped waiting, the bridge asks before running your message in the background, because the chat may still be open in the app.

## Privacy
Messages go through Telegram's servers. Chats in folders listed in `EXCLUDE_DIRS` are never sent.

## Files
- `src/bridge.ts`: hook HTTP server (127.0.0.1) and startup
- `src/bot.ts`: Telegram commands, buttons, routing, dashboard
- `src/format.ts`: message design (headers, Markdown to Telegram HTML)
- `src/runner.ts`: Agent SDK chats for `/new` and late replies
- `src/idle.ts`: auto away from Windows idle time
- `src/state.ts`: chats and message routing (`data/state.json`, with `.bak`)
- `hook.mjs`: what Claude's hooks call. If the bridge is down it does nothing.
- `start-bridge.cmd` / `run-hidden.vbs`: hidden start with auto-restart. Logs go to `data/bridge.log`, rotated at 5 MB.

Test without Telegram: `node scripts/e2e-test.mjs` (add `--runner` for one real Claude call).
