// Affiche les chat id des conversations récentes du bot (TELEGRAM_BOT_TOKEN dans .env).
// Envoyer d'abord un message quelconque au bot depuis Telegram, puis lancer ce script.
import { loadRootEnv } from './paths';

loadRootEnv();

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  console.error('TELEGRAM_BOT_TOKEN manquant dans .env');
  process.exit(1);
}

interface Chat { id: number; type: string; title?: string; username?: string; first_name?: string }
interface Update { message?: { chat: Chat }; channel_post?: { chat: Chat }; my_chat_member?: { chat: Chat } }

const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, { signal: AbortSignal.timeout(10_000) });
if (!res.ok) {
  console.error(`Telegram : HTTP ${res.status}${res.status === 401 ? ' (token invalide)' : ''}`);
  process.exit(1);
}
const body = (await res.json()) as { result: Update[] };
const chats = new Map<number, Chat>();
for (const u of body.result) {
  const chat = u.message?.chat ?? u.channel_post?.chat ?? u.my_chat_member?.chat;
  if (chat) chats.set(chat.id, chat);
}
if (chats.size === 0) {
  console.log('aucun message reçu : écrire au bot depuis Telegram (par exemple /start), puis relancer');
  process.exit(1);
}
for (const c of chats.values()) {
  const name = c.title ?? c.username ?? c.first_name ?? '';
  console.log(`TELEGRAM_CHAT_ID=${c.id}   (${c.type}${name ? ` · ${name}` : ''})`);
}
