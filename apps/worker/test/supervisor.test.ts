import { describe, expect, it, vi } from 'vitest';
import { copySchema, type SupervisorConfig } from '@copyledger/core/config';
import { insertAdvice, listAdvice, openDb } from '@copyledger/core/db';
import type { ClaudeRequest, ClaudeResult } from '../src/claude-runner';
import { Supervisor, type GateRequest } from '../src/supervisor';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 14, 10, 0, 0);
const answer = (decision: string, facteur = 1, raison = 'rien à signaler'): ClaudeResult =>
  ({ ok: true, output: { decision, facteur, raison }, durationMs: 5 });

function setup(over: Partial<SupervisorConfig> = {}) {
  const db = openDb(':memory:');
  let now = T0;
  let reply: () => ClaudeResult = () => answer('copier');
  const calls: ClaudeRequest[] = [];
  const run = vi.fn(async (r: ClaudeRequest) => { calls.push(r); return reply(); });
  const journal = vi.fn();
  const onVerdict = vi.fn();
  const cfg = copySchema.parse({ supervisor: { mode: 'observation', ...over } }).supervisor;
  const sup = new Supervisor({ db, cfg, run, journal, onVerdict, now: () => now, log: () => {} });
  return {
    db, sup, run, calls, journal, onVerdict,
    setNow: (t: number) => { now = t; }, setReply: (f: () => ClaudeResult) => { reply = f; },
  };
}
const req = (o: Partial<GateRequest> = {}): GateRequest =>
  ({ coin: 'BTC', baseAbs: 0, open: 0.02, refPx: 50_000, prompt: () => 'Ordre : achat sur BTC', ...o });

describe('Supervisor', () => {
  it('mode off : aucun appel', async () => {
    const { sup, run } = setup({ mode: 'off' });
    expect(sup.gate(req())).toEqual({ action: 'pass' });
    await sup.idle();
    expect(run).not.toHaveBeenCalled();
  });

  it('observation : laisse passer, demande l’avis une fois par crypto et par sens pendant 30 min', async () => {
    const { db, sup, run, calls, onVerdict, setNow } = setup();
    expect(sup.gate(req())).toEqual({ action: 'pass' });
    await sup.idle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(calls[0]).toMatchObject({ prompt: 'Ordre : achat sur BTC', timeoutMs: 30_000 });
    expect(calls[0]!.system).toContain('Par défaut, réponds « copier »');
    expect(onVerdict).toHaveBeenCalledTimes(1);
    expect(listAdvice(db, 10)[0]).toMatchObject({
      time: T0, coin: 'BTC', sz: 0.02, valueUsd: 1000, refPx: 50_000, decision: 'copier', factor: 1, mode: 'observation',
    });
    expect(sup.gate(req({ baseAbs: 0.02 }))).toEqual({ action: 'pass' });
    expect(sup.gate(req({ open: -0.02 }))).toEqual({ action: 'pass' }); // autre sens : nouvel appel
    await sup.idle();
    expect(run).toHaveBeenCalledTimes(2);
    setNow(T0 + 31 * 60_000);
    sup.gate(req());
    await sup.idle();
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('ne consulte pas sur une petite augmentation', async () => {
    const { sup, run } = setup();
    expect(sup.gate(req({ baseAbs: 0.1, open: 0.019 }))).toEqual({ action: 'pass' }); // 950 $
    await sup.idle();
    expect(run).not.toHaveBeenCalled();
  });

  it('actif : retient l’ordre, puis applique « ignorer » pendant 30 min, petites augmentations comprises', async () => {
    const { sup, setReply, journal, calls } = setup({ mode: 'actif' });
    setReply(() => answer('ignorer', 0, 'carnet trop mince'));
    expect(sup.gate(req())).toEqual({ action: 'hold' });
    await sup.idle();
    expect(calls[0]!.timeoutMs).toBe(20_000);
    expect(sup.gate(req())).toEqual({ action: 'limit', maxOpen: 0 });
    expect(sup.gate(req({ baseAbs: 0.1, open: 0.001 }))).toEqual({ action: 'limit', maxOpen: 0 });
    expect(journal).toHaveBeenCalledWith('agent', 'Agent : ignorer BTC long — carnet trop mince');
  });

  it('actif : « réduire » plafonne la position obtenue', async () => {
    const { sup, setReply } = setup({ mode: 'actif' });
    setReply(() => answer('réduire', 0.5, 'position trop concentrée'));
    sup.gate(req({ open: 0.02 }));
    await sup.idle();
    expect(sup.gate(req({ baseAbs: 0, open: 0.02 }))).toEqual({ action: 'limit', maxOpen: 0.01 });
    expect(sup.gate(req({ baseAbs: 0.01, open: 0.01 }))).toEqual({ action: 'limit', maxOpen: 0 });
  });

  it('actif : sans avis au bout de 20 s, les règles fixes décident seules', async () => {
    const { sup, setNow, setReply } = setup({ mode: 'actif' });
    let release!: (r: ClaudeResult) => void;
    setReply(() => answer('copier'));
    const slow = new Promise<ClaudeResult>((r) => { release = r; });
    (sup as unknown as { d: { run: unknown } }).d.run = vi.fn(() => slow);
    expect(sup.gate(req())).toEqual({ action: 'hold' });
    setNow(T0 + 19_000);
    expect(sup.gate(req())).toEqual({ action: 'hold' });
    setNow(T0 + 21_000);
    expect(sup.gate(req())).toEqual({ action: 'pass' });
    release(answer('copier'));
    await sup.idle();
  });

  it('actif : en rafale, la crypto dont la fenêtre d’attente est passée n’appelle pas Claude et n’écrit rien', async () => {
    const { db, sup, setNow } = setup({ mode: 'actif' });
    const releases: Array<(r: ClaudeResult) => void> = [];
    const calls: ClaudeRequest[] = [];
    (sup as unknown as { d: { run: unknown } }).d.run = vi.fn((r: ClaudeRequest) => {
      calls.push(r);
      return new Promise<ClaudeResult>((resolve) => { releases.push(resolve); });
    });
    expect(sup.gate(req({ coin: 'A' }))).toEqual({ action: 'hold' });
    expect(sup.gate(req({ coin: 'B' }))).toEqual({ action: 'hold' });
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    setNow(T0 + 21_000);
    releases[0]!(answer('ignorer', 0, 'carnet trop mince'));
    await sup.idle();
    expect(calls).toHaveLength(1); // B : l'ordre est déjà passé, pas d'appel
    expect(listAdvice(db, 10).map((r) => r.coin)).toEqual(['A']);
    expect(sup.gate(req({ coin: 'B' }))).toEqual({ action: 'hold' }); // la prochaine augmentation reconsulte
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toHaveLength(2);
    releases[1]!(answer('copier'));
    await sup.idle();
  });

  it('actif : en rafale, le délai du lanceur est borné par le reste de la fenêtre d’attente', async () => {
    const { sup, setNow } = setup({ mode: 'actif' });
    const releases: Array<(r: ClaudeResult) => void> = [];
    const calls: ClaudeRequest[] = [];
    (sup as unknown as { d: { run: unknown } }).d.run = vi.fn((r: ClaudeRequest) => {
      calls.push(r);
      return new Promise<ClaudeResult>((resolve) => { releases.push(resolve); });
    });
    sup.gate(req({ coin: 'A' }));
    sup.gate(req({ coin: 'B' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(calls[0]!.timeoutMs).toBe(20_000);
    setNow(T0 + 5_000);
    releases[0]!(answer('copier'));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls[1]!.timeoutMs).toBe(15_000);
    releases[1]!(answer('copier'));
    await sup.idle();
  });

  it('un résumé qui ne se construit pas ne bloque pas la crypto', async () => {
    const { sup, run } = setup({ mode: 'actif' });
    expect(sup.gate(req({ prompt: () => { throw new Error('boum'); } }))).toEqual({ action: 'pass' });
    await sup.idle();
    expect(run).not.toHaveBeenCalled();
    expect(sup.gate(req())).toEqual({ action: 'hold' });
    await sup.idle();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('respecte les quotas et le note au journal une fois par heure', async () => {
    const { db, sup, run, journal } = setup({ maxPerHour: 2 });
    insertAdvice(db, { time: T0 - 1000, coin: 'ETH', sz: 1, valueUsd: 2000, refPx: 2000, decision: 'copier', factor: 1,
      reason: 'ok', failure: null, durationMs: 5, mode: 'observation', px1h: null, px24h: null });
    sup.gate(req({ coin: 'SOL' }));
    sup.gate(req({ coin: 'DOGE' }));
    sup.gate(req({ coin: 'XRP' }));
    await sup.idle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(journal).toHaveBeenCalledTimes(1);
    expect(journal.mock.calls[0]![1]).toContain('Quota de l\'agent atteint');
  });

  it('trois échecs de suite : ligne au journal et pause de 15 min ; un échec laisse passer', async () => {
    const { db, sup, run, journal, setNow, setReply } = setup({ mode: 'actif' });
    setReply(() => ({ ok: false, error: 'erreur : Not logged in', durationMs: 50 }));
    for (const coin of ['A', 'B', 'C']) sup.gate(req({ coin }));
    await sup.idle();
    expect(listAdvice(db, 10).map((r) => r.failure)).toEqual(Array(3).fill('erreur : Not logged in'));
    expect(sup.gate(req({ coin: 'A' }))).toEqual({ action: 'pass' });
    expect(journal).toHaveBeenCalledWith('agent', expect.stringContaining('Agent indisponible 3 fois de suite'));
    expect(sup.gate(req({ coin: 'D' }))).toEqual({ action: 'pass' }); // pause : pas d'appel
    await sup.idle();
    expect(run).toHaveBeenCalledTimes(3);
    setNow(T0 + 16 * 60_000);
    sup.gate(req({ coin: 'D' }));
    await sup.idle();
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('une réponse hors schéma compte comme un échec', async () => {
    const { db, sup, setReply } = setup();
    setReply(() => ({ ok: true, output: { decision: 'vendre' }, durationMs: 5 }));
    sup.gate(req());
    await sup.idle();
    expect(listAdvice(db, 1)[0]).toMatchObject({ decision: null, failure: 'réponse hors schéma' });
  });

  it('relève le prix à 1 h et à 24 h, et écarte un relevé trop tardif', async () => {
    const { db, sup, setNow } = setup();
    sup.gate(req());
    sup.gate(req({ coin: 'ETH' }));
    await sup.idle();
    setNow(T0 + HOUR + 10_000);
    sup.fillOutcomes({ BTC: 49_000 });
    const btc = () => listAdvice(db, 10).find((r) => r.coin === 'BTC')!;
    expect(btc()).toMatchObject({ px1h: 49_000, px24h: null });
    setNow(T0 + 24 * HOUR + 2 * HOUR + 1);
    sup.fillOutcomes({ BTC: 48_000, ETH: 2_000 });
    expect(btc()).toMatchObject({ px1h: 49_000, px24h: 0 });
    expect(listAdvice(db, 10).find((r) => r.coin === 'ETH')).toMatchObject({ px1h: 0, px24h: 0 });
  });

  it('stop : interrompt l’appel en cours sans rien enregistrer', async () => {
    const { db, sup } = setup();
    (sup as unknown as { d: { run: unknown } }).d.run = vi.fn((r: ClaudeRequest) => new Promise<ClaudeResult>((resolve) => {
      r.signal?.addEventListener('abort', () => resolve({ ok: false, error: 'arrêt du service', durationMs: 1 }));
    }));
    sup.gate(req());
    sup.stop();
    await sup.idle();
    expect(listAdvice(db, 10)).toEqual([]);
  });

  it('actif : « réduire » ne dépasse jamais la taille demandée', async () => {
    const { sup, setReply } = setup({ mode: 'actif' });
    setReply(() => answer('réduire', 0.5, 'position trop concentrée'));
    sup.gate(req({ baseAbs: 0.1, open: 0.1 }));
    await sup.idle();
    const first = sup.gate(req({ baseAbs: 0.1, open: 0.1 })); // plafond fixé : 0,15
    expect((first as { maxOpen: number }).maxOpen).toBeCloseTo(0.05, 10);
    const g = sup.gate(req({ baseAbs: 0.1, open: 0.02 }));
    expect(g).toMatchObject({ action: 'limit' });
    expect((g as { maxOpen: number }).maxOpen).toBeLessThanOrEqual(0.02);
  });

  it('un onVerdict qui échoue ne bloque pas les appels suivants', async () => {
    const { sup, run, onVerdict } = setup();
    onVerdict.mockImplementationOnce(() => { throw new Error('boum'); });
    sup.gate(req({ coin: 'A' }));
    await sup.idle();
    sup.gate(req({ coin: 'B' }));
    await sup.idle();
    expect(run).toHaveBeenCalledTimes(2);
  });
});
