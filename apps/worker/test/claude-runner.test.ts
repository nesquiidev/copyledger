import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createClaudeRunner, expandHome } from '../src/claude-runner';

function fakeClaude(body: string): { bin: string; cwd: string } {
  const dir = mkdtempSync(join(tmpdir(), 'fake-claude-'));
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  return { bin, cwd: join(dir, 'agent') };
}
const req = { system: 'sys', prompt: 'Ordre : BTC', schema: { type: 'object' }, timeoutMs: 5_000 };
const OK = `'{"is_error":false,"structured_output":{"decision":"copier","facteur":1,"raison":"ok"}}'`;

describe('lanceur de Claude Code', () => {
  it('lance claude sans outils ni réglages, envoie le résumé sur l’entrée standard et lit structured_output', async () => {
    const { bin, cwd } = fakeClaude(`printf '%s\\n' "$@" > args.txt; cat > stdin.txt; echo "$USER" > user.txt; echo ${OK}`);
    const res = await createClaudeRunner({ claudePath: bin, model: 'haiku', cwd })(req);
    expect(res).toMatchObject({ ok: true, output: { decision: 'copier', facteur: 1, raison: 'ok' } });
    expect(existsSync(cwd)).toBe(true);
    const args = readFileSync(join(cwd, 'args.txt'), 'utf8').split('\n');
    expect(args.slice(0, 5)).toEqual(['-p', '--model', 'haiku', '--output-format', 'json']);
    expect(args[args.indexOf('--json-schema') + 1]).toBe('{"type":"object"}');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    expect(args[args.indexOf('--system-prompt') + 1]).toBe('sys');
    expect(args).toContain('--no-session-persistence');
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--disable-slash-commands');
    expect(args.indexOf('--strict-mcp-config')).toBe(args.indexOf('--setting-sources') + 2);
    expect(args.indexOf('--disable-slash-commands')).toBe(args.indexOf('--setting-sources') + 3);
    expect(readFileSync(join(cwd, 'stdin.txt'), 'utf8')).toBe('Ordre : BTC');
    expect(readFileSync(join(cwd, 'user.txt'), 'utf8').trim()).toBe(userInfo().username);
  });

  it('avec des outils, enferme l’agent dans son dossier ; sans outils, ne change rien', async () => {
    const a = fakeClaude(`printf '%s\\n' "$@" > args.txt; cat > /dev/null; echo ${OK}`);
    await createClaudeRunner({ claudePath: a.bin, model: 'sonnet', cwd: a.cwd, tools: ['Read', 'Edit'] })(req);
    const args = readFileSync(join(a.cwd, 'args.txt'), 'utf8').split('\n');
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Edit');
    expect(args).toContain('--restricted');
    const b = fakeClaude(`printf '%s\\n' "$@" > args.txt; cat > /dev/null; echo ${OK}`);
    await createClaudeRunner({ claudePath: b.bin, model: 'haiku', cwd: b.cwd })(req);
    expect(readFileSync(join(b.cwd, 'args.txt'), 'utf8')).not.toContain('--restricted');
  });

  it('passe le niveau d’effort quand il est demandé, et seulement alors', async () => {
    const a = fakeClaude(`printf '%s\\n' "$@" > args.txt; cat > /dev/null; echo ${OK}`);
    await createClaudeRunner({ claudePath: a.bin, model: 'opus', effort: 'medium', cwd: a.cwd })(req);
    const withEffort = readFileSync(join(a.cwd, 'args.txt'), 'utf8').split('\n');
    expect(withEffort[withEffort.indexOf('--effort') + 1]).toBe('medium');
    expect(withEffort[withEffort.indexOf('--model') + 1]).toBe('opus');
    const b = fakeClaude(`printf '%s\\n' "$@" > args.txt; cat > /dev/null; echo ${OK}`);
    await createClaudeRunner({ claudePath: b.bin, model: 'haiku', cwd: b.cwd })(req);
    expect(readFileSync(join(b.cwd, 'args.txt'), 'utf8').split('\n')).not.toContain('--effort');
  });

  it('remonte l’erreur de Claude Code (connexion absente, quota)', async () => {
    const { bin, cwd } = fakeClaude(`cat > /dev/null; echo '{"is_error":true,"result":"Not logged in"}'; exit 1`);
    const res = await createClaudeRunner({ claudePath: bin, model: 'haiku', cwd })(req);
    expect(res).toMatchObject({ ok: false, error: 'erreur : Not logged in' });
  });

  it('signale une réponse sans structured_output ou illisible', async () => {
    const a = fakeClaude(`cat > /dev/null; echo '{"is_error":false,"result":"texte"}'`);
    expect(await createClaudeRunner({ claudePath: a.bin, model: 'haiku', cwd: a.cwd })(req))
      .toMatchObject({ ok: false, error: 'réponse sans structured_output' });
    const b = fakeClaude(`cat > /dev/null; echo 'pas du json'`);
    expect(await createClaudeRunner({ claudePath: b.bin, model: 'haiku', cwd: b.cwd })(req))
      .toMatchObject({ ok: false, error: 'sortie illisible' });
  });

  it('donne le code de sortie et le début de stderr', async () => {
    const { bin, cwd } = fakeClaude(`cat > /dev/null; echo 'boum' >&2; exit 2`);
    expect(await createClaudeRunner({ claudePath: bin, model: 'haiku', cwd })(req))
      .toMatchObject({ ok: false, error: 'code de sortie 2 : boum' });
  });

  it('tue le processus au-delà du délai', async () => {
    const { bin, cwd } = fakeClaude(`sleep 5`);
    const res = await createClaudeRunner({ claudePath: bin, model: 'haiku', cwd })({ ...req, timeoutMs: 200 });
    expect(res).toMatchObject({ ok: false, error: 'délai de 0,2 s dépassé' });
    expect(res.durationMs).toBeLessThan(2_000);
  });

  it('tue aussi les processus enfants au délai et à l’arrêt (aucun orphelin)', async () => {
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const childPid = async (cwd: string) => {
      // Le shell crée le fichier avant d'y écrire : lu vide, il donnerait le pid 0, toujours « vivant ».
      const read = () => (existsSync(join(cwd, 'sleep.pid')) ? readFileSync(join(cwd, 'sleep.pid'), 'utf8') : '');
      await vi.waitFor(() => expect(read()).toMatch(/^\d+\n$/), { timeout: 5_000 });
      return Number(read());
    };
    const body = `sleep 30 & echo $! > sleep.pid; wait`;
    const a = fakeClaude(body);
    const running = createClaudeRunner({ claudePath: a.bin, model: 'haiku', cwd: a.cwd })({ ...req, timeoutMs: 1_500 });
    const pidA = await childPid(a.cwd); // l'enfant est lancé avant le délai
    expect(await running).toMatchObject({ ok: false, error: 'délai de 1,5 s dépassé' });
    await vi.waitFor(() => expect(alive(pidA)).toBe(false), { timeout: 3_000 });
    const b = fakeClaude(body);
    const ctrl = new AbortController();
    const pending = createClaudeRunner({ claudePath: b.bin, model: 'haiku', cwd: b.cwd })({ ...req, signal: ctrl.signal });
    const pidB = await childPid(b.cwd);
    ctrl.abort();
    expect(await pending).toMatchObject({ ok: false, error: 'arrêt du service' });
    await vi.waitFor(() => expect(alive(pidB)).toBe(false), { timeout: 3_000 });
  }, 15_000);

  it('s’arrête quand le service s’arrête', async () => {
    const { bin, cwd } = fakeClaude(`sleep 5`);
    const ctrl = new AbortController();
    const pending = createClaudeRunner({ claudePath: bin, model: 'haiku', cwd })({ ...req, signal: ctrl.signal });
    ctrl.abort();
    expect(await pending).toMatchObject({ ok: false, error: 'arrêt du service' });
  });

  it('signale un binaire introuvable', async () => {
    const res = await createClaudeRunner({ claudePath: '/nulle/part/claude', model: 'haiku', cwd: mkdtempSync(join(tmpdir(), 'x-')) })(req);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error.startsWith('lancement impossible')).toBe(true);
  });

  it('ne lance rien quand le signal est déjà annulé', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const res = await createClaudeRunner({ claudePath: '/nulle/part/claude', model: 'haiku', cwd: mkdtempSync(join(tmpdir(), 'x-')) })({ ...req, signal: ctrl.signal });
    expect(res).toMatchObject({ ok: false, error: 'arrêt du service' });
    await new Promise((r) => setTimeout(r, 100));
  });

  it('signale une sortie JSON qui n’est pas un objet', async () => {
    const { bin, cwd } = fakeClaude(`cat > /dev/null; echo 'null'`);
    expect(await createClaudeRunner({ claudePath: bin, model: 'haiku', cwd })(req))
      .toMatchObject({ ok: false, error: 'sortie illisible' });
  });

  it('indique le signal quand le processus est tué de l’extérieur', async () => {
    const { bin, cwd } = fakeClaude(`kill -KILL $$`);
    expect(await createClaudeRunner({ claudePath: bin, model: 'haiku', cwd })(req))
      .toMatchObject({ ok: false, error: 'arrêté par le signal SIGKILL' });
  });

  it('développe ~ en dossier personnel', () => {
    expect(expandHome('~/.local/bin/claude')).toBe(join(homedir(), '.local/bin/claude'));
    expect(expandHome('/usr/bin/claude')).toBe('/usr/bin/claude');
  });
});
