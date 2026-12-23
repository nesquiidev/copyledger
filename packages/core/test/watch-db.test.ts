import { describe, expect, it } from 'vitest';
import type { WatchRecord } from '../src/copy';
import {
  countOpusSince, countWatchAppliedSince, deleteWatchOverride, getWatchProposal, insertWatchProposal, latestAppliedBefore,
  listWatchBetween, listWatchDue, listWatchOverrides, listWatchProposals, openDb, recentWatchTarget, setWatchOutcome,
  setWatchStatus, upsertWatchOverride,
} from '../src/db';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const rec = (time: number, o: Partial<WatchRecord> = {}): WatchRecord => ({
  time, kind: 'wallet', target: '0xa', valueBefore: null, valueProposed: null, reason: 'levier 18×', verdict: 'valider',
  verdictReason: 'ok', failure: null, haikuMs: 5, opusMs: 7, mode: 'observation', status: 'observée', appliedAt: null,
  cancelledAt: null, positionsJson: null, result24h: null, measure: null, ...o,
});

describe('table watch_proposals', () => {
  it('enregistre, relit et liste', () => {
    const db = openDb(':memory:');
    const a = insertWatchProposal(db, rec(1000));
    const b = insertWatchProposal(db, rec(2000, { kind: 'reglage', target: 'coinShare', valueBefore: 0.3, valueProposed: 0.25 }));
    expect(b).toBeGreaterThan(a);
    expect(getWatchProposal(db, b)).toMatchObject({ id: b, kind: 'reglage', target: 'coinShare', valueProposed: 0.25, status: 'observée' });
    expect(getWatchProposal(db, 999)).toBeNull();
    expect(listWatchProposals(db, 10).map((r) => r.id)).toEqual([b, a]);
    expect(listWatchBetween(db, 0, 1500).map((r) => r.id)).toEqual([a]);
  });

  it('compte les appels d’Opus et les changements appliqués', () => {
    const db = openDb(':memory:');
    insertWatchProposal(db, rec(1000, { opusMs: 7 }));
    insertWatchProposal(db, rec(2000, { opusMs: null, verdict: null, failure: 'quota' }));
    insertWatchProposal(db, rec(3000, { kind: 'reglage', target: 'coinShare', status: 'appliquée', appliedAt: 3000 }));
    insertWatchProposal(db, rec(4000, { kind: 'reglage', target: 'coinShare', status: 'annulée', appliedAt: 4000, cancelledAt: 5000 }));
    expect(countOpusSince(db, 0)).toBe(3);
    expect(countOpusSince(db, 2500)).toBe(2);
    expect(countWatchAppliedSince(db, 'reglage', 0)).toBe(2); // l'annulée compte : elle a été appliquée
    expect(countWatchAppliedSince(db, 'reglage', 3500)).toBe(1);
    expect(countWatchAppliedSince(db, 'wallet', 0)).toBe(0);
  });

  it('retrouve les propositions récentes sur une cible, annulations récentes comprises', () => {
    const db = openDb(':memory:');
    const old = insertWatchProposal(db, rec(1000, { status: 'annulée', appliedAt: 1000, cancelledAt: 2 * DAY }));
    insertWatchProposal(db, rec(1000, { target: '0xb' }));
    expect(recentWatchTarget(db, 'wallet', '0xa', 2 * DAY - 1).map((r) => r.id)).toEqual([old]); // annulée récemment
    expect(recentWatchTarget(db, 'wallet', '0xa', 2 * DAY + 1)).toEqual([]);
    expect(recentWatchTarget(db, 'reglage', '0xa', 0)).toEqual([]);
  });

  it('change le statut sans toucher au reste', () => {
    const db = openDb(':memory:');
    const id = insertWatchProposal(db, rec(1000, { status: 'appliquée', appliedAt: 1000 }));
    setWatchStatus(db, id, { status: 'annulée', cancelledAt: 5000 });
    expect(getWatchProposal(db, id)).toMatchObject({ status: 'annulée', appliedAt: 1000, cancelledAt: 5000 });
  });

  it('liste les mesures à 24 h échues, seulement avec des positions et sans mesure', () => {
    const db = openDb(':memory:');
    const now = 100 * HOUR;
    const pos = JSON.stringify([{ coin: 'BTC', sz: 0.1, refPx: 50_000 }]);
    const due = insertWatchProposal(db, rec(now - 25 * HOUR, { positionsJson: pos }));
    insertWatchProposal(db, rec(now - 2 * HOUR, { positionsJson: pos })); // pas échue
    insertWatchProposal(db, rec(now - 26 * HOUR)); // sans positions
    insertWatchProposal(db, rec(now - 27 * HOUR, { positionsJson: pos, measure: 'ok', result24h: 5 })); // déjà mesurée
    expect(listWatchDue(db, now).map((r) => r.id)).toEqual([due]);
    setWatchOutcome(db, due, -100, 'ok');
    expect(getWatchProposal(db, due)).toMatchObject({ result24h: -100, measure: 'ok' });
    expect(listWatchDue(db, now)).toEqual([]);
  });

  it('retrouve le dernier changement de réglage appliqué avant un autre', () => {
    const db = openDb(':memory:');
    const a = insertWatchProposal(db, rec(1000, { kind: 'reglage', target: 'coinShare', status: 'appliquée', appliedAt: 1000, valueProposed: 0.25 }));
    insertWatchProposal(db, rec(1500, { kind: 'reglage', target: 'coinShare', status: 'refusée' }));
    const c = insertWatchProposal(db, rec(2000, { kind: 'reglage', target: 'coinShare', status: 'appliquée', appliedAt: 2000, valueProposed: 0.35 }));
    expect(latestAppliedBefore(db, 'coinShare', c)?.id).toBe(a);
    expect(latestAppliedBefore(db, 'coinShare', a)).toBeNull();
    expect(latestAppliedBefore(db, 'liquidityShare', c)).toBeNull();
  });
});

describe('table watch_overrides', () => {
  it('une surcharge par réglage : insère, remplace, supprime', () => {
    const db = openDb(':memory:');
    upsertWatchOverride(db, { setting: 'coinShare', value: 0.25, proposalId: 1, effectiveAt: 10, expiresAt: 100 });
    upsertWatchOverride(db, { setting: 'coinShare', value: 0.35, proposalId: 2, effectiveAt: 20, expiresAt: 200 });
    upsertWatchOverride(db, { setting: 'traderMaxLeverage', value: 12, proposalId: 3, effectiveAt: 20, expiresAt: 200 });
    expect(listWatchOverrides(db).sort((a, b) => a.setting.localeCompare(b.setting))).toEqual([
      { setting: 'coinShare', value: 0.35, proposalId: 2, effectiveAt: 20, expiresAt: 200 },
      { setting: 'traderMaxLeverage', value: 12, proposalId: 3, effectiveAt: 20, expiresAt: 200 },
    ]);
    deleteWatchOverride(db, 'coinShare');
    expect(listWatchOverrides(db).map((o) => o.setting)).toEqual(['traderMaxLeverage']);
  });
});
