// apps/worker/test/watch.test.ts
import { describe, expect, it, vi } from 'vitest';
import { copySchema, type WatchConfig } from '@copyledger/core/config';
import { WATCH_SETTINGS_SYSTEM, type WatchTraderView } from '@copyledger/core/copy';
import { getWatchProposal, insertAdvice, insertWatchProposal, listWatchOverrides, listWatchProposals, openDb, upsertWatchOverride } from '@copyledger/core/db';
import type { ClaudeRequest, ClaudeResult } from '../src/claude-runner';
import { WatchAgent, type WatchHost } from '../src/watch';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 16, 9, 0, 0); // 10 h à Paris
const A = '0x' + 'a'.repeat(40);
const B = '0x' + 'b'.repeat(40);
const trader = (address: string, rank: number): WatchTraderView => ({
  address, rank, share: 0.5, accountValue: 1_000_000, dayStartValue: 1_000_000, exposure: 500_000, leverage: 0.5,
  roi30d: 0.1, positions: [{ coin: 'BTC', szi: 10 }], lastFillAt: null,
});
const ok = (output: unknown): ClaudeResult => ({ ok: true, output, durationMs: 4 });
const ras = ok({ traders: [] });
const flag = (address: string, raison = 'levier à 18×') => ok({ traders: [{ adresse: address, action: 'mettre_de_côté', raison }] });
const none = ok({ aucun: true, raison: 'rien à signaler' });
const change = (reglage: string, valeur: number) => ok({ aucun: false, reglage, valeur, raison: 'trop de concentration' });
const valider = ok({ verdict: 'valider', raison: 'chiffres solides' });
const refuser = ok({ verdict: 'refuser', raison: 'trop tôt' });
const fail: ClaudeResult = { ok: false, error: 'délai de 60 s dépassé', durationMs: 60_000 };

function setup(over: Partial<WatchConfig> = {}, hostOver: Partial<WatchHost> = {}) {
  const db = openDb(':memory:');
  let now = T0;
  const cfg = copySchema.parse({ watch: { mode: 'actif', settingsHour: 23, ...over } }).watch;
  const traders = [trader(A, 1), trader(B, 2)];
  const sidelined = new Set<string>();
  const host: WatchHost = {
    traders: () => traders.filter((t) => !sidelined.has(t.address)),
    sidelinedCount: () => sidelined.size,
    wouldSideline: () => 0,
    sideline: vi.fn((a: string) => { if (sidelined.has(a)) return false; sidelined.add(a); return true; }),
    unsideline: vi.fn((a: string) => sidelined.delete(a)),
    positionsOf: () => [{ coin: 'BTC', sz: 0.1, refPx: 50_000 }],
    baseSettings: () => ({ coinShare: 0.3, liquidityShare: 0.1, traderMaxDayDrop: 0.25, traderMaxLeverage: 15 }),
    settingsContext: () => ({ balance: 'Bilan : rien', journal: ['10:00 ligne'] }),
    ...hostOver,
  };
  let walletReply: ClaudeResult | ((r: ClaudeRequest) => ClaudeResult) = ras;
  let settingsReply: ClaudeResult | ((r: ClaudeRequest) => ClaudeResult) = none;
  let validateReply: ClaudeResult | ((r: ClaudeRequest) => ClaudeResult) = valider;
  const pick = (v: ClaudeResult | ((r: ClaudeRequest) => ClaudeResult), r: ClaudeRequest) => (typeof v === 'function' ? v(r) : v);
  const watchCalls: ClaudeRequest[] = [];
  const validateCalls: ClaudeRequest[] = [];
  const runWatch = vi.fn(async (r: ClaudeRequest) => {
    watchCalls.push(r);
    return pick(r.system === WATCH_SETTINGS_SYSTEM ? settingsReply : walletReply, r);
  });
  const runValidate = vi.fn(async (r: ClaudeRequest) => { validateCalls.push(r); return pick(validateReply, r); });
  const journal = vi.fn();
  const notify = vi.fn();
  const agent = new WatchAgent({
    db, cfg, host, runWatch, runValidate, journal, notify, link: 'http://x/copie', label: 'test', now: () => now, log: () => {},
  });
  return {
    db, agent, host, sidelined, journal, notify, runWatch, runValidate, watchCalls, validateCalls,
    setNow: (t: number) => { now = t; },
    setWallet: (v: typeof walletReply) => { walletReply = v; },
    setSettings: (v: typeof settingsReply) => { settingsReply = v; },
    setValidate: (v: typeof validateReply) => { validateReply = v; },
    /** Un cycle complet à l'heure donnée. */
    cycle: async (t?: number) => { if (t !== undefined) now = t; agent.tick(); await agent.idle(); },
  };
}

describe('WatchAgent — veille des wallets', () => {
  it('observation : le cycle tourne, la proposition validée est enregistrée « observée », rien n’est appliqué', async () => {
    const s = setup({ mode: 'observation' });
    s.setWallet(flag(A));
    await s.cycle();
    expect(s.host.sideline).not.toHaveBeenCalled();
    expect(s.notify).not.toHaveBeenCalled();
    expect(listWatchProposals(s.db, 10)[0]).toMatchObject({
      kind: 'wallet', target: A, status: 'observée', verdict: 'valider', mode: 'observation', appliedAt: null,
    });
    expect(s.watchCalls[0]!.timeoutMs).toBe(60_000);
    expect(s.watchCalls[0]!.prompt).toContain(A);
    expect(s.validateCalls[0]!.prompt).toContain('levier à 18×');
    expect(s.validateCalls[0]!.prompt).toContain(A); // les preuves de Haiku
    expect(s.agent.overrides(T0)).toEqual({});
  });

  it('actif : une mise de côté validée par Opus est appliquée, annoncée et journalisée', async () => {
    const s = setup();
    s.setWallet(flag(A));
    await s.cycle();
    expect(s.host.sideline).toHaveBeenCalledWith(A, 'levier à 18×');
    expect(listWatchProposals(s.db, 10)[0]).toMatchObject({ status: 'appliquée', verdict: 'valider', mode: 'actif', appliedAt: T0 });
    expect(s.notify).toHaveBeenCalledTimes(1);
    expect(s.notify.mock.calls[0]![0]).toMatchObject({ title: '🛰️ Veille · test' });
    expect(s.notify.mock.calls[0]![0].body).toContain('chiffres solides');
    expect(s.journal).toHaveBeenCalledWith('agent', expect.stringContaining('mis de côté jusqu\'à demain'));
  });

  it('Opus refuse : la proposition est enregistrée « refusée », rien n’est appliqué', async () => {
    const s = setup();
    s.setWallet(flag(A));
    s.setValidate(refuser);
    await s.cycle();
    expect(s.host.sideline).not.toHaveBeenCalled();
    expect(listWatchProposals(s.db, 10)[0]).toMatchObject({ status: 'refusée', verdict: 'refuser', verdictReason: 'trop tôt' });
  });

  it('Opus en échec, en délai ou hors schéma : refus', async () => {
    for (const reply of [fail, ok({ verdict: 'peut-être', raison: 'x' }), ok('texte')]) {
      const s = setup();
      s.setWallet(flag(A));
      s.setValidate(reply);
      await s.cycle();
      expect(s.host.sideline).not.toHaveBeenCalled();
      expect(listWatchProposals(s.db, 10)[0]).toMatchObject({ status: 'refusée', verdict: null });
      expect(listWatchProposals(s.db, 10)[0]!.failure).toBeTruthy();
    }
  });

  it('ignore un trader inconnu et une réponse hors schéma', async () => {
    const s = setup();
    s.setWallet(flag('0x' + 'c'.repeat(40)));
    await s.cycle();
    expect(listWatchProposals(s.db, 10)).toEqual([]);
    expect(s.runValidate).not.toHaveBeenCalled();
    s.setWallet(ok({ traders: 'x' }));
    await s.cycle(T0 + 15 * 60_000);
    expect(listWatchProposals(s.db, 10)).toEqual([]);
  });

  it('plafond de 3 traders écartés : « hors bornes » sans appeler Opus', async () => {
    const s = setup({}, { sidelinedCount: () => 3 });
    s.setWallet(flag(A));
    await s.cycle();
    expect(s.runValidate).not.toHaveBeenCalled();
    expect(s.host.sideline).not.toHaveBeenCalled();
    expect(listWatchProposals(s.db, 10)[0]).toMatchObject({ status: 'hors bornes', verdict: null, opusMs: null });
  });

  it('revérifie après Opus : un plafond atteint pendant l’appel annule l’application', async () => {
    let count = 0;
    const s = setup({}, { sidelinedCount: () => count });
    s.setWallet(flag(A));
    s.setValidate(() => { count = 3; return valider; });
    await s.cycle();
    expect(s.host.sideline).not.toHaveBeenCalled();
    expect(listWatchProposals(s.db, 10)[0]).toMatchObject({ status: 'hors bornes', verdict: 'valider' });
  });

  it('quota d’Opus : au-delà de opusPerDay, la proposition est refusée sans appel', async () => {
    const s = setup({ opusPerDay: 1 });
    s.setWallet(ok({ traders: [
      { adresse: A, action: 'mettre_de_côté', raison: 'levier à 18×' },
      { adresse: B, action: 'mettre_de_côté', raison: 'perte de 30 %' },
    ] }));
    await s.cycle();
    expect(s.runValidate).toHaveBeenCalledTimes(1);
    const rows = listWatchProposals(s.db, 10);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.target === B)).toMatchObject({ status: 'refusée', verdict: null, opusMs: null });
    expect(rows.find((r) => r.target === B)!.failure).toContain('quota');
  });

  it('ne repropose pas la même cible dans les 6 h', async () => {
    const s = setup({ mode: 'observation' });
    s.setWallet(flag(A));
    await s.cycle();
    await s.cycle(T0 + 15 * 60_000);
    expect(listWatchProposals(s.db, 10)).toHaveLength(1);
    await s.cycle(T0 + 7 * HOUR);
    expect(listWatchProposals(s.db, 10)).toHaveLength(2);
  });

  it('annulation : lève la mise de côté, journalise, et interdit la même proposition pendant 24 h', async () => {
    const s = setup();
    s.setWallet(flag(A));
    await s.cycle();
    const id = listWatchProposals(s.db, 10)[0]!.id;
    s.setNow(T0 + 60_000);
    expect(s.agent.cancel(id)).toEqual({ ok: true });
    expect(s.host.unsideline).toHaveBeenCalledWith(A);
    expect(getWatchProposal(s.db, id)).toMatchObject({ status: 'annulée', cancelledAt: T0 + 60_000 });
    expect(s.journal).toHaveBeenCalledWith('agent', expect.stringContaining('Annulation'));
    await s.cycle(T0 + 8 * HOUR); // A est de nouveau signalé, mais bloqué 24 h
    expect(listWatchProposals(s.db, 10)).toHaveLength(1);
    expect(s.agent.cancel(id)).toEqual({ ok: false, error: 'rien à annuler' });
    expect(s.agent.cancel(999)).toEqual({ ok: false, error: 'proposition inconnue' });
    await s.cycle(T0 + 25 * HOUR);
    expect(listWatchProposals(s.db, 10)).toHaveLength(2);
  });

  it('annulation : une mise de côté d\'un jour passé n\'est plus annulable (elle ne lève pas celle d\'un autre jour)', async () => {
    const s = setup();
    s.setWallet(flag(A));
    await s.cycle();
    const id = listWatchProposals(s.db, 10)[0]!.id;
    s.setNow(Date.UTC(2026, 11, 16, 23, 30)); // 0 h 30 à Paris, le 17 : un autre jour
    expect(s.agent.cancel(id)).toEqual({ ok: false, error: 'mise de côté d\'un jour passé' });
    expect(s.host.unsideline).not.toHaveBeenCalled();
    expect(getWatchProposal(s.db, id)).toMatchObject({ status: 'appliquée', cancelledAt: null });
    s.setNow(Date.UTC(2026, 11, 16, 22, 30)); // 23 h 30 à Paris, le 16 : le même jour que l'application
    expect(s.agent.cancel(id)).toEqual({ ok: true });
  });

  it('pause de 15 min après 3 échecs de suite, puis reprise', async () => {
    const s = setup();
    s.setWallet(fail);
    await s.cycle(T0);
    await s.cycle(T0 + 15 * 60_000);
    await s.cycle(T0 + 30 * 60_000);
    expect(s.runWatch).toHaveBeenCalledTimes(3);
    expect(s.journal).toHaveBeenCalledWith('agent', expect.stringContaining('indisponible 3 fois de suite'));
    await s.cycle(T0 + 40 * 60_000); // en pause jusqu'à T0 + 45 min
    expect(s.runWatch).toHaveBeenCalledTimes(3);
    await s.cycle(T0 + 46 * 60_000);
    expect(s.runWatch).toHaveBeenCalledTimes(4);
  });

  it('son budget est indépendant de celui du superviseur d’ordres', async () => {
    const s = setup();
    for (let i = 0; i < 400; i += 1) {
      insertAdvice(s.db, {
        time: T0 - 60_000, coin: 'BTC', sz: 0.02, valueUsd: 1000, refPx: 50_000, decision: 'copier', factor: 1, reason: 'ok',
        failure: null, durationMs: 5, mode: 'observation', px1h: null, px24h: null,
      });
    }
    s.setWallet(flag(A));
    await s.cycle();
    expect(listWatchProposals(s.db, 10)[0]).toMatchObject({ status: 'appliquée' });
  });
});

describe('WatchAgent — revue des réglages', () => {
  const settingsSetup = (over: Partial<WatchConfig> = {}) => setup({ settingsHour: 1, ...over }, { traders: () => [] });

  it('actif : un changement validé devient une surcharge, lue à chaud', async () => {
    const s = settingsSetup();
    s.setSettings(change('coinShare', 0.25));
    await s.cycle();
    expect(listWatchProposals(s.db, 10)[0]).toMatchObject({
      kind: 'reglage', target: 'coinShare', valueBefore: 0.3, valueProposed: 0.25, status: 'appliquée', measure: 'non mesurable',
    });
    expect(s.agent.overrides(T0)).toEqual({ coinShare: 0.25 });
    expect(listWatchOverrides(s.db)).toMatchObject([{ setting: 'coinShare', value: 0.25, expiresAt: T0 + 7 * DAY }]);
    expect(s.notify).toHaveBeenCalledTimes(1);
    expect(s.watchCalls[0]!.system).toBe(WATCH_SETTINGS_SYSTEM);
    expect(s.watchCalls[0]!.prompt).toContain('coinShare : 0,3 (bornes 0,2 à 0,4)');
  });

  it('l\'alerte, le journal et la consigne d\'Opus écrivent le réglage en français, avec la durée de la config', async () => {
    const s = settingsSetup({ overrideTtlDays: 3 });
    s.setSettings(change('coinShare', 0.275));
    await s.cycle();
    const body: string = s.notify.mock.calls[0]![0].body;
    expect(body).toContain('part max par crypto : 30 % → 27,5 % (jusqu\'au 19/12/2026)');
    expect(s.journal).toHaveBeenCalledWith('agent', expect.stringContaining('Veille : part max par crypto : 30 % → 27,5 %'));
    expect(s.validateCalls[0]!.prompt).toContain('Passer coinShare de 0,3 à 0,275 pour 3 jours');
    expect(s.validateCalls[0]!.prompt).toContain('coinShare vaut 0,3, bornes 0,2 à 0,4');
  });

  it('l\'annulation et l\'expiration journalisent la valeur qui revient en français', async () => {
    const s = settingsSetup();
    s.setSettings(change('traderMaxLeverage', 12));
    await s.cycle();
    const id = listWatchProposals(s.db, 10)[0]!.id;
    expect(s.agent.cancel(id)).toEqual({ ok: true });
    expect(s.journal).toHaveBeenCalledWith('agent', 'Annulation : levier max d\'un trader revient à 15×');
    s.setSettings(change('coinShare', 0.25));
    await s.cycle(T0 + 25 * HOUR);
    s.setSettings(none);
    await s.cycle(T0 + 25 * HOUR + 7 * DAY + 1000);
    expect(s.journal).toHaveBeenCalledWith('agent', 'Veille : part max par crypto revient à 30 % (changement expiré après 7 jours)');
  });

  it('une valeur égale à celle en vigueur est « hors bornes : valeur inchangée » et ne consomme pas le changement du jour', async () => {
    const s = settingsSetup();
    s.setSettings(change('coinShare', 0.3)); // la config vaut déjà 0,3
    await s.cycle();
    expect(s.runValidate).not.toHaveBeenCalled();
    expect(listWatchProposals(s.db, 10)[0]).toMatchObject({ status: 'hors bornes', failure: 'valeur inchangée', valueProposed: 0.3 });
    s.setSettings(change('coinShare', 0.25));
    await s.cycle(T0 + DAY); // le jour suivant : un vrai changement passe
    expect(listWatchProposals(s.db, 10)[0]).toMatchObject({ status: 'appliquée', valueProposed: 0.25 });
    s.setSettings(change('coinShare', 0.25)); // déjà en vigueur
    await s.cycle(T0 + 2 * DAY);
    expect(listWatchProposals(s.db, 10)[0]).toMatchObject({ status: 'hors bornes', failure: 'valeur inchangée' });
  });

  it('une surcharge déjà échue au redémarrage expire dès le premier tick : « expirée », valeur de la config retrouvée', async () => {
    const s = settingsSetup();
    const id = insertWatchProposal(s.db, {
      time: T0 - 8 * DAY, kind: 'reglage', target: 'coinShare', valueBefore: 0.3, valueProposed: 0.25, reason: 'concentration', verdict: 'valider',
      verdictReason: 'ok', failure: null, haikuMs: 1, opusMs: 1, mode: 'actif', status: 'appliquée', appliedAt: T0 - 8 * DAY, cancelledAt: null,
      positionsJson: null, result24h: null, measure: 'non mesurable',
    });
    upsertWatchOverride(s.db, { setting: 'coinShare', value: 0.25, proposalId: id, effectiveAt: T0 - 8 * DAY, expiresAt: T0 - DAY });
    const again = new WatchAgent({
      db: s.db, cfg: copySchema.parse({ watch: { mode: 'actif', settingsHour: 23 } }).watch, host: s.host, runWatch: s.runWatch,
      runValidate: s.runValidate, journal: s.journal, notify: s.notify, link: 'x', label: 'test', now: () => T0, log: () => {},
    });
    expect(getWatchProposal(s.db, id)!.status).toBe('appliquée'); // pas encore de tick
    again.tick();
    await again.idle();
    expect(getWatchProposal(s.db, id)).toMatchObject({ status: 'expirée' });
    expect(listWatchOverrides(s.db)).toEqual([]);
    expect(again.overrides(T0)).toEqual({});
    expect(s.journal).toHaveBeenCalledWith('agent', 'Veille : part max par crypto revient à 30 % (changement expiré après 7 jours)');
  });

  it('une seule revue par jour de Paris', async () => {
    const s = settingsSetup();
    s.setSettings(none);
    await s.cycle();
    await s.cycle(T0 + 60_000);
    expect(s.watchCalls.filter((c) => c.system === WATCH_SETTINGS_SYSTEM)).toHaveLength(1);
    await s.cycle(T0 + DAY);
    expect(s.watchCalls.filter((c) => c.system === WATCH_SETTINGS_SYSTEM)).toHaveLength(2);
  });

  it('pas de revue avant settingsHour (heure de Paris)', async () => {
    const s = setup({ settingsHour: 5 }, { traders: () => [] });
    await s.cycle(Date.UTC(2026, 11, 16, 0, 30)); // 1 h 30 à Paris : trop tôt
    expect(s.watchCalls.filter((c) => c.system === WATCH_SETTINGS_SYSTEM)).toHaveLength(0);
    await s.cycle(Date.UTC(2026, 11, 16, 4, 30)); // 5 h 30 à Paris
    expect(s.watchCalls.filter((c) => c.system === WATCH_SETTINGS_SYSTEM)).toHaveLength(1);
  });

  it('hors bornes : refusé avant Opus, jamais écrêté', async () => {
    const s = settingsSetup();
    s.setSettings(change('coinShare', 0.5));
    await s.cycle();
    expect(s.runValidate).not.toHaveBeenCalled();
    expect(listWatchProposals(s.db, 10)[0]).toMatchObject({ status: 'hors bornes', valueProposed: 0.5 });
    expect(s.agent.overrides(T0)).toEqual({});
  });

  it('un seul changement par 24 h : le second est « hors bornes »', async () => {
    const s = settingsSetup();
    s.setSettings(change('coinShare', 0.25));
    await s.cycle();
    s.setSettings(change('traderMaxLeverage', 12));
    await s.cycle(T0 + 23 * HOUR); // nouveau jour de Paris, mais moins de 24 h
    const rows = listWatchProposals(s.db, 10);
    expect(rows[0]).toMatchObject({ target: 'traderMaxLeverage', status: 'hors bornes' });
    expect(s.agent.overrides(T0 + 23 * HOUR)).toEqual({ coinShare: 0.25 });
  });

  it('observation : « observée », surcharge absente', async () => {
    const s = settingsSetup({ mode: 'observation' });
    s.setSettings(change('coinShare', 0.25));
    await s.cycle();
    expect(listWatchProposals(s.db, 10)[0]).toMatchObject({ status: 'observée', verdict: 'valider' });
    expect(listWatchOverrides(s.db)).toEqual([]);
    expect(s.agent.overrides(T0)).toEqual({});
  });

  it('expire au bout de 7 jours : la valeur de la config revient, statut « expirée »', async () => {
    const s = settingsSetup();
    s.setSettings(change('coinShare', 0.25));
    await s.cycle();
    const id = listWatchProposals(s.db, 10)[0]!.id;
    s.setSettings(none);
    await s.cycle(T0 + 7 * DAY + 1000);
    expect(s.agent.overrides(T0 + 7 * DAY + 1000)).toEqual({});
    expect(listWatchOverrides(s.db)).toEqual([]);
    expect(getWatchProposal(s.db, id)).toMatchObject({ status: 'expirée' });
    // changement voulu : le journal nomme le réglage en français et donne la valeur qui revient
    expect(s.journal).toHaveBeenCalledWith('agent', 'Veille : part max par crypto revient à 30 % (changement expiré après 7 jours)');
  });

  it('annuler le dernier changement rétablit le précédent encore en vigueur, puis la config', async () => {
    const s = settingsSetup();
    s.setSettings(change('coinShare', 0.25));
    await s.cycle();
    const first = listWatchProposals(s.db, 10)[0]!.id;
    s.setSettings(change('coinShare', 0.35));
    await s.cycle(T0 + 25 * HOUR);
    const second = listWatchProposals(s.db, 10)[0]!.id;
    expect(s.agent.overrides(T0 + 25 * HOUR)).toEqual({ coinShare: 0.35 });
    expect(s.agent.cancel(first)).toEqual({ ok: false, error: 'ce changement n\'est plus en vigueur' });
    expect(s.agent.cancel(second)).toEqual({ ok: true });
    expect(s.agent.overrides(T0 + 25 * HOUR)).toEqual({ coinShare: 0.25 });
    expect(s.agent.cancel(first)).toEqual({ ok: true });
    expect(s.agent.overrides(T0 + 25 * HOUR)).toEqual({});
    expect(listWatchOverrides(s.db)).toEqual([]);
  });

  it('limite de traders écartés : un réglage qui en écarterait trop est refusé avant Opus, et le compte est donné à Opus sinon', async () => {
    // 1 déjà écarté + 2 que le levier 8 écarterait = 3 : accepté, Opus voit le nombre
    const ok3 = settingsSetup();
    const ok3Host = { sidelinedCount: () => 1, wouldSideline: vi.fn(() => 2) };
    Object.assign(ok3.host, ok3Host);
    ok3.setSettings(change('traderMaxLeverage', 8));
    await ok3.cycle();
    expect(ok3Host.wouldSideline).toHaveBeenCalledWith('traderMaxLeverage', 8);
    expect(ok3.validateCalls[0]!.prompt).toContain('écarterait 2 trader(s) de plus');
    expect(listWatchProposals(ok3.db, 10)[0]).toMatchObject({ status: 'appliquée', target: 'traderMaxLeverage' });
    expect(ok3.agent.overrides(T0)).toEqual({ traderMaxLeverage: 8 });

    // 1 + 3 = 4 > 3 : « hors bornes » sans appeler Opus, la cause donne le nombre
    const early = settingsSetup();
    Object.assign(early.host, { sidelinedCount: () => 1, wouldSideline: () => 3 });
    early.setSettings(change('traderMaxLeverage', 8));
    await early.cycle();
    expect(early.runValidate).not.toHaveBeenCalled();
    const row = listWatchProposals(early.db, 10)[0]!;
    expect(row).toMatchObject({ status: 'hors bornes', verdict: null });
    expect(row.failure).toContain('3 trader(s)');
    expect(row.failure).toContain('limite de 3 traders écartés');
    expect(early.agent.overrides(T0)).toEqual({});
  });

  it('une surcharge ignorée au rechargement est retirée : plus « appliquée », plus affichée, journalisée une seule fois', () => {
    const s = settingsSetup();
    const id = insertWatchProposal(s.db, {
      time: T0 - DAY, kind: 'reglage', target: 'coinShare', valueBefore: 0.3, valueProposed: 0.9, reason: 'concentration', verdict: 'valider',
      verdictReason: 'ok', failure: null, haikuMs: 1, opusMs: 1, mode: 'actif', status: 'appliquée', appliedAt: T0 - DAY, cancelledAt: null,
      positionsJson: null, result24h: null, measure: 'non mesurable',
    });
    upsertWatchOverride(s.db, { setting: 'coinShare', value: 0.9, proposalId: id, effectiveAt: T0 - DAY, expiresAt: T0 + 6 * DAY }); // bornes : 0,2 à 0,4
    const make = () => new WatchAgent({
      db: s.db, cfg: copySchema.parse({ watch: { mode: 'actif' } }).watch, host: s.host, runWatch: s.runWatch, runValidate: s.runValidate,
      journal: s.journal, notify: s.notify, link: 'x', label: 'test', now: () => T0, log: () => {},
    });
    make();
    expect(listWatchOverrides(s.db)).toEqual([]);
    expect(getWatchProposal(s.db, id)).toMatchObject({ status: 'expirée' });
    make(); // un second redémarrage ne rejournalise pas
    expect(s.journal.mock.calls.filter(([, m]) => String(m).includes('surcharge ignorée'))).toHaveLength(1);
  });

  it('limite de traders écartés : état des traders inconnu (wouldSideline null) → refusé avant Opus pour un réglage qui écarte, sans effet pour les autres', async () => {
    const unknown = settingsSetup();
    Object.assign(unknown.host, { wouldSideline: (setting: string) => (setting === 'traderMaxLeverage' || setting === 'traderMaxDayDrop' ? null : 0) });
    unknown.setSettings(change('traderMaxLeverage', 8));
    await unknown.cycle();
    expect(unknown.runValidate).not.toHaveBeenCalled();
    const row = listWatchProposals(unknown.db, 10)[0]!;
    expect(row).toMatchObject({ status: 'hors bornes', verdict: null });
    expect(row.failure).toContain('inconnu');
    expect(unknown.agent.overrides(T0)).toEqual({});

    const other = settingsSetup();
    Object.assign(other.host, { wouldSideline: (setting: string) => (setting === 'traderMaxLeverage' ? null : 0) });
    other.setSettings(change('coinShare', 0.25));
    await other.cycle();
    expect(listWatchProposals(other.db, 10)[0]).toMatchObject({ status: 'appliquée', target: 'coinShare' });
  });

  it('limite de traders écartés : revérifiée après la validation d\'Opus', async () => {
    let would = 0;
    const s = settingsSetup();
    Object.assign(s.host, { sidelinedCount: () => 2, wouldSideline: () => would });
    s.setSettings(change('traderMaxDayDrop', 0.15));
    s.setValidate(() => { would = 2; return valider; }); // pendant l'appel, 2 traders de plus passent sous le seuil
    await s.cycle();
    expect(listWatchProposals(s.db, 10)[0]).toMatchObject({ status: 'hors bornes', verdict: 'valider' });
    expect(s.agent.overrides(T0)).toEqual({});
    expect(listWatchOverrides(s.db)).toEqual([]);
  });

  it('une surcharge rechargée hors des bornes actuelles ou d\'un réglage inconnu est ignorée, journalisée une fois', () => {
    const s = settingsSetup();
    const o = (setting: string, value: number, proposalId: number) => ({
      setting: setting as 'coinShare', value, proposalId, effectiveAt: T0, expiresAt: T0 + 7 * DAY,
    });
    upsertWatchOverride(s.db, o('coinShare', 0.9, 1)); // bornes actuelles : 0,2 à 0,4
    upsertWatchOverride(s.db, o('traderMaxLeverage', 12, 2)); // dans les bornes
    upsertWatchOverride(s.db, o('maxLeverage', 3, 3)); // réglage hors de la liste fermée
    const again = new WatchAgent({
      db: s.db, cfg: copySchema.parse({ watch: { mode: 'actif' } }).watch, host: s.host, runWatch: s.runWatch, runValidate: s.runValidate,
      journal: s.journal, notify: s.notify, link: 'x', label: 'test', now: () => T0, log: () => {},
    });
    expect(again.overrides(T0)).toEqual({ traderMaxLeverage: 12 });
    expect(again.overrides(T0 + 1000)).toEqual({ traderMaxLeverage: 12 }); // relu sans rejournaliser
    const ignored = s.journal.mock.calls.filter(([, m]) => String(m).includes('surcharge ignorée'));
    expect(ignored).toHaveLength(2);
    expect(ignored.every(([kind]) => kind === 'agent')).toBe(true);
    expect(ignored.map(([, m]) => m).join('\n')).toMatch(/part max par crypto.*90 %.*hors des bornes actuelles/);
    expect(ignored.map(([, m]) => m).join('\n')).toContain('maxLeverage');
  });

  it('recharge les surcharges au redémarrage', async () => {
    const s = settingsSetup();
    s.setSettings(change('coinShare', 0.25));
    await s.cycle();
    const again = new WatchAgent({
      db: s.db, cfg: copySchema.parse({ watch: { mode: 'actif' } }).watch, host: s.host, runWatch: s.runWatch, runValidate: s.runValidate,
      journal: s.journal, notify: s.notify, link: 'x', label: 'test', now: () => T0, log: () => {},
    });
    expect(again.overrides(T0)).toEqual({ coinShare: 0.25 });
  });
});

describe('WatchAgent — mesure à 24 h', () => {
  it('relève ce que la mise de côté a évité, ou « non mesurable » si le relevé est trop tardif', async () => {
    const s = setup({ mode: 'observation' });
    s.setWallet(flag(A));
    await s.cycle();
    const id = listWatchProposals(s.db, 10)[0]!.id;
    s.setNow(T0 + DAY + 60_000);
    s.agent.fillOutcomes({ ETH: 1 }); // BTC absent : on attend
    expect(getWatchProposal(s.db, id)!.measure).toBeNull();
    s.agent.fillOutcomes({ BTC: 49_000 });
    expect(getWatchProposal(s.db, id)).toMatchObject({ measure: 'ok' });
    expect(getWatchProposal(s.db, id)!.result24h).toBeCloseTo(-100); // 0,1 BTC × -1 000 $

    const late = setup({ mode: 'observation' });
    late.setWallet(flag(A));
    await late.cycle();
    const lateId = listWatchProposals(late.db, 10)[0]!.id;
    late.setNow(T0 + DAY + 2 * HOUR);
    late.agent.fillOutcomes({ BTC: 49_000 });
    expect(getWatchProposal(late.db, lateId)).toMatchObject({ measure: 'non mesurable', result24h: null });
  });
});
