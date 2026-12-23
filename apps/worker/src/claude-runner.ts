import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';

export type ClaudeResult =
  | { ok: true; output: unknown; durationMs: number }
  | { ok: false; error: string; durationMs: number };

export interface ClaudeRequest {
  system: string;
  prompt: string;
  schema: object;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type RunClaude = (r: ClaudeRequest) => Promise<ClaudeResult>;

const MAX_OUTPUT = 1_000_000;

export function expandHome(p: string): string {
  return p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
}

/** Lit la sortie JSON de `claude -p --output-format json`. */
export function parseOutput(out: string, durationMs: number): ClaudeResult {
  let data: { is_error?: boolean; result?: unknown; structured_output?: unknown };
  try {
    data = JSON.parse(out) as typeof data;
  } catch {
    return { ok: false, error: 'sortie illisible', durationMs };
  }
  if (data === null || typeof data !== 'object') return { ok: false, error: 'sortie illisible', durationMs };
  if (data.is_error) return { ok: false, error: `erreur : ${String(data.result ?? '').slice(0, 200)}`, durationMs };
  if (data.structured_output === undefined || data.structured_output === null) {
    return { ok: false, error: 'réponse sans structured_output', durationMs };
  }
  return { ok: true, output: data.structured_output, durationMs };
}

/**
 * Lance Claude Code en mode non interactif avec l'abonnement de l'utilisateur : sans outils, sans réglages
 * ni hooks, sans session enregistrée, depuis un dossier neutre. L'environnement est fixé : sans USER,
 * Claude Code ne trouve pas la connexion de l'abonnement.
 */
export function createClaudeRunner(o: {
  claudePath: string; model: string; cwd: string; effort?: string;
  /** Outils de fichiers, enfermés dans `cwd` (`--restricted`). Absent : aucun outil. */
  tools?: ('Read' | 'Glob' | 'Grep' | 'Edit' | 'Write')[];
}): RunClaude {
  const bin = expandHome(o.claudePath);
  return (r) => new Promise<ClaudeResult>((resolve) => {
    const started = Date.now();
    const elapsed = () => Date.now() - started;
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (res: ClaudeResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      r.signal?.removeEventListener('abort', onAbort);
      resolve(res);
    };
    const killAll = () => {
      if (!child) return;
      try {
        if (child.pid === undefined) throw new Error('pas de pid');
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const onAbort = () => {
      killAll();
      finish({ ok: false, error: 'arrêt du service', durationMs: elapsed() });
    };
    let child: ReturnType<typeof spawn> | undefined;
    if (r.signal?.aborted) {
      finish({ ok: false, error: 'arrêt du service', durationMs: elapsed() });
      return;
    }
    try {
      mkdirSync(o.cwd, { recursive: true });
      child = spawn(bin, [
        '-p', '--model', o.model, '--output-format', 'json', '--json-schema', JSON.stringify(r.schema),
        '--tools', (o.tools ?? []).join(','), '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands',
        '--system-prompt', r.system,
        ...(o.effort ? ['--effort', o.effort] : []),
        ...(o.tools?.length ? [
          '--restricted', '--permission-mode', 'acceptEdits', '--disallowedTools', 'Edit(node_modules/**)', 'Edit(**/node_modules/**)', 'Edit(.git/**)',
        ] : []),
      ], {
        cwd: o.cwd,
        detached: true, // groupe de processus propre : on le tue en entier (délai, arrêt)
        env: { HOME: homedir(), USER: userInfo().username, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ ok: false, error: `lancement impossible : ${(err as Error).message}`, durationMs: elapsed() });
      return;
    }
    r.signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      killAll();
      finish({ ok: false, error: `délai de ${String(r.timeoutMs / 1000).replace('.', ',')} s dépassé`, durationMs: elapsed() });
    }, r.timeoutMs);
    let out = '';
    let errOut = '';
    child.stdout!.setEncoding('utf8'); // décode les caractères coupés entre deux morceaux
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => { if (out.length < MAX_OUTPUT) out += d; });
    child.stderr!.on('data', (d: string) => { if (errOut.length < 10_000) errOut += d; });
    child.on('error', (err) => finish({ ok: false, error: `lancement impossible : ${err.message}`, durationMs: elapsed() }));
    child.on('close', (code, signal) => {
      const parsed = parseOutput(out, elapsed());
      if (code === 0 || (!parsed.ok && parsed.error.startsWith('erreur'))) {
        finish(parsed);
        return;
      }
      if (code === null) {
        finish({ ok: false, error: `arrêté par le signal ${signal}`, durationMs: elapsed() });
        return;
      }
      const detail = errOut.trim().slice(0, 200);
      finish({ ok: false, error: `code de sortie ${code}${detail ? ` : ${detail}` : ''}`, durationMs: elapsed() });
    });
    child.stdin!.on('error', () => {}); // EPIPE si le processus meurt avant d'avoir tout lu
    child.stdin!.end(r.prompt);
  });
}
