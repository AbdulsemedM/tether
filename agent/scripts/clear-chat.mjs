// Deletes messages 1..N in your chat with the bot (Telegram allows this for the last 48 hours).
// Usage: node scripts/clear-chat.mjs [N=300]
import "dotenv/config";

const token = process.env.TELEGRAM_BOT_TOKEN;
const chat = Number(process.env.TELEGRAM_USER_ID);
const max = Number(process.argv[2] || 300);
let deletedBatches = 0;
for (let start = 1; start <= max; start += 100) {
  const ids = Array.from({ length: Math.min(100, max - start + 1) }, (_, k) => start + k);
  const r = await fetch(`https://api.telegram.org/bot${token}/deleteMessages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chat, message_ids: ids }),
  }).then((x) => x.json());
  console.log(`ids ${start}-${ids.at(-1)}: ${r.ok ? "ok" : r.description}`);
  if (r.ok) deletedBatches++;
}
process.exit(deletedBatches ? 0 : 1);
