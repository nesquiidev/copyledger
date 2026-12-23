import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
export const fromRoot = (p: string) => resolve(repoRoot, p);

export function loadRootEnv(): void {
  try {
    process.loadEnvFile(fromRoot('.env'));
  } catch {
    // pas de .env : les alertes seront désactivées
  }
}

/** Journal du service, là où l'installe chaque système (deploy/macos, deploy/linux) ; `COPYLEDGER_LOG` l'emporte. */
export function serviceLogFile(platform: string, home: string, env: Record<string, string | undefined>): string {
  if (env.COPYLEDGER_LOG) return env.COPYLEDGER_LOG;
  return join(home, platform === 'darwin' ? 'Library/Logs/CopyLedger/copyledger.log' : '.local/state/copyledger/copyledger.log');
}
