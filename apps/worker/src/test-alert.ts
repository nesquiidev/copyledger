// Envoie une alerte de test sur chaque canal configuré dans .env (Telegram, ntfy).
import { loadRootEnv } from './paths';
import { sendersFromEnv } from './alerts';

loadRootEnv();

const senders = sendersFromEnv(process.env, (m) => console.log(m));
if (senders.length === 0) {
  console.error('aucun canal configuré : remplir .env à partir de .env.example');
  process.exit(1);
}

let failed = 0;
for (const s of senders) {
  try {
    await s.send({
      title: '🧪 CopyLedger — alerte de test',
      body: `Canal ${s.name} opérationnel (${new Date().toLocaleString('fr-FR')}).`,
      priority: 'default',
    });
    console.log(`${s.name} : OK`);
  } catch (err) {
    failed++;
    console.error(`${s.name} : échec — ${(err as Error).message}`);
  }
}
process.exit(failed ? 1 : 0);
