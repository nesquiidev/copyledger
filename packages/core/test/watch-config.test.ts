import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { accountCopyConfig, configSchema, copySchema, mergeConfig } from '../src/config';

const repoConfig = fileURLToPath(new URL('../../../config/scoring.yaml', import.meta.url));
const repoRaw = parse(readFileSync(repoConfig, 'utf8')) as unknown;
/** La config du dépôt, avec `copy.watch` et `copy.guards` modifiés. */
const withCopy = (copy: Record<string, unknown>) => configSchema.safeParse(mergeConfig(repoRaw, { copy }));
const bounds = (b: Record<string, unknown>) => withCopy({ watch: { bounds: b } });

describe('copy.watch', () => {
  it('démarre en observation, avec les valeurs et les bornes du design', () => {
    const w = copySchema.parse({}).watch;
    expect(w.mode).toBe('observation');
    expect(w).toMatchObject({
      claudePath: '~/.local/bin/claude', modelWatch: 'haiku', modelValidator: 'opus', walletIntervalMs: 900_000,
      settingsHour: 1, maxSidelined: 3, overrideTtlDays: 7, opusPerDay: 10, timeoutMs: 60_000,
      failuresBeforePause: 3, pauseMs: 900_000,
    });
    expect(w.bounds).toEqual({
      coinShare: { min: 0.2, max: 0.4 }, liquidityShare: { min: 0.05, max: 0.15 },
      traderMaxDayDrop: { min: 0.15, max: 0.35 }, traderMaxLeverage: { min: 8, max: 20 },
    });
  });

  it('refuse des bornes inversées', () => {
    expect(() => copySchema.parse({ watch: { bounds: { coinShare: { min: 0.5, max: 0.2 } } } })).toThrow();
  });

  it('un compte supplémentaire a la veille coupée par défaut et hérite du reste', () => {
    const copy = copySchema.parse({
      extraAccounts: [
        { id: '100', label: '100 $', startingCapital: 100 },
        { id: 'b', label: 'b', startingCapital: 100, watch: { mode: 'observation' } },
      ],
    });
    expect(copy.extraAccounts[0]!.watch.mode).toBe('off');
    expect(accountCopyConfig(copy, copy.extraAccounts[0]!).watch.mode).toBe('off');
    expect(accountCopyConfig(copy, copy.extraAccounts[1]!).watch).toMatchObject({ mode: 'observation', opusPerDay: 10 });
  });
});

describe('copy.watch — plafond dur des bornes', () => {
  it('les valeurs du dépôt restent valides', () => {
    expect(withCopy({}).success).toBe(true);
    expect(copySchema.safeParse({}).success).toBe(true);
  });

  it('refuse, réglage par réglage, des bornes hors de leur plafond (faute de frappe : 4 au lieu de 0.4)', () => {
    for (const [setting, bad, good] of [
      ['coinShare', { min: 0.2, max: 4 }, { min: 0, max: 1 }],
      ['liquidityShare', { min: 0.05, max: 1.5 }, { min: 0, max: 1 }],
      ['traderMaxDayDrop', { min: -0.1, max: 0.35 }, { min: 0, max: 1 }],
      ['traderMaxLeverage', { min: 8, max: 200 }, { min: 1, max: 50 }],
    ] as const) {
      const refused = copySchema.safeParse({ watch: { bounds: { [setting]: bad } } });
      expect(refused.success, setting).toBe(false);
      expect(refused.error!.issues.map((i) => i.message).join(' '), setting).toContain(setting);
      expect(copySchema.safeParse({ watch: { bounds: { [setting]: good } } }).success, setting).toBe(true);
    }
  });

  it('le levier : ]0, 50], un minimum nul est refusé', () => {
    expect(copySchema.safeParse({ watch: { bounds: { traderMaxLeverage: { min: 0, max: 20 } } } }).success).toBe(false);
    expect(copySchema.safeParse({ watch: { bounds: { traderMaxLeverage: { min: 8, max: 50 } } } }).success).toBe(true);
  });

  it('la valeur du dépôt de chaque réglage doit rester dans ses bornes quand la veille est allumée', () => {
    for (const [setting, bad] of [
      ['coinShare', 0.5], ['liquidityShare', 0.5], ['traderMaxDayDrop', 0.5], ['traderMaxLeverage', 30],
    ] as const) {
      const r = withCopy({ guards: { [setting]: bad }, watch: { mode: 'observation' } });
      expect(r.success, setting).toBe(false);
      expect(r.error!.issues.map((i) => i.message).join(' '), setting).toContain(setting);
    }
    // veille coupée partout (le compte de démo du dépôt l'allume : liste vidée) : les garde-fous ne regardent pas ses bornes
    expect(withCopy({ guards: { coinShare: 0.5 }, watch: { mode: 'off' }, extraAccounts: [] }).success).toBe(true);
    // des bornes élargies qui contiennent la valeur la rendent valide
    expect(withCopy({ guards: { coinShare: 0.5 }, watch: { bounds: { coinShare: { min: 0.2, max: 0.6 } } } }).success).toBe(true);
  });
});
