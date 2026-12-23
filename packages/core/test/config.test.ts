import { describe, expect, it } from 'vitest';
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountCopyConfig, copySchema, describeLocalOverrides, loadConfig, localOverrides, mergeConfig } from '../src/config';

const repoConfig = fileURLToPath(new URL('../../../config/scoring.yaml', import.meta.url));

describe('loadConfig', () => {
  it('charge le fichier du dépôt', () => {
    const cfg = loadConfig(repoConfig, { local: false });
    expect(cfg.websocketCount).toBe(10);
    expect(cfg.weights.profitFactor).toBe(2);
    expect(cfg.alerts.minNotionalUsd).toBe(50000);
  });

  it('lit le nombre de variantes du score essayées (validation.trials)', () => {
    const cfg = loadConfig(repoConfig, { local: false });
    expect(Number.isInteger(cfg.validation.trials)).toBe(true);
    expect(cfg.validation.trials).toBeGreaterThanOrEqual(1);
  });

  it('suppose un seul essai quand la section validation est absente', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    const file = join(dir, 'sans-validation.yaml');
    const sans = readFileSync(repoConfig, 'utf8').replace(/^validation:\n(  .*\n)+/m, '');
    expect(sans).not.toContain('validation:');
    writeFileSync(file, sans);
    expect(loadConfig(file, { local: false }).validation.trials).toBe(1);
  });

  it('refuse un nombre d’essais nul', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    const file = join(dir, 'bad.yaml');
    writeFileSync(file, readFileSync(repoConfig, 'utf8').replace(/^(  trials:) \d+/m, '$1 0'));
    expect(() => loadConfig(file, { local: false })).toThrow();
  });

  it('refuse plus de 10 wallets en WebSocket', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    const file = join(dir, 'bad.yaml');
    writeFileSync(file, readFileSync(repoConfig, 'utf8').replace('websocketCount: 10', 'websocketCount: 11'));
    expect(() => loadConfig(file)).toThrow();
  });

  it('donne les valeurs par défaut quand les sous-sections manquent', () => {
    const copy = copySchema.parse({});
    expect(copy.guards.coinShare).toBe(0.3);
    expect(copy.supervisor.mode).toBe('observation');
    expect(() => copySchema.parse({ supervisor: { mode: 'auto' } })).toThrow();
  });

  it('extraAccounts : live absent donne undefined, présent prend les valeurs par défaut, glissement > 5 % refusé', () => {
    const base = { id: 'reel', label: 'réel', startingCapital: 100 };
    expect(copySchema.parse({ extraAccounts: [base] }).extraAccounts[0]!.live).toBeUndefined();
    expect(copySchema.parse({ extraAccounts: [{ ...base, live: {} }] }).extraAccounts[0]!.live)
      .toEqual({ mode: 'off', network: 'mainnet', maxOrderUsd: 25, maxSlippage: 0.01 });
    expect(copySchema.parse({ extraAccounts: [{ ...base, live: { mode: 'blanc' } }] }).extraAccounts[0]!.live!.mode).toBe('blanc');
    expect(() => copySchema.parse({ extraAccounts: [{ ...base, live: { maxSlippage: 0.06 } }] })).toThrow();
    expect(() => copySchema.parse({ extraAccounts: [{ ...base, live: { mode: 'vrai' } }] })).toThrow();
    expect(() => copySchema.parse({ extraAccounts: [{ ...base, live: { maxOrderUsd: 0 } }] })).toThrow();
  });

  it('accountCopyConfig : capital et agent du compte, le reste hérité du compte principal', () => {
    const copy = copySchema.parse({ supervisor: { mode: 'actif', minOrderUsd: 1000 } });
    const base = { id: '100', label: '100 $', startingCapital: 100 };
    const off = accountCopyConfig(copy, copySchema.parse({ extraAccounts: [base] }).extraAccounts[0]!);
    expect(off.startingCapital).toBe(100);
    expect(off.supervisor).toMatchObject({ mode: 'off', minOrderUsd: 1000, model: copy.supervisor.model });
    expect(off.maxLeverage).toBe(copy.maxLeverage);
    const obs = accountCopyConfig(copy, copySchema.parse({
      extraAccounts: [{ ...base, supervisor: { mode: 'observation', minOrderUsd: 20 } }],
    }).extraAccounts[0]!);
    expect(obs.supervisor).toMatchObject({ mode: 'observation', minOrderUsd: 20 });
    expect(copy.supervisor.mode).toBe('actif');
  });

  it('accountCopyConfig : plafond d\'exposition nette propre au compte, absent par défaut', () => {
    const copy = copySchema.parse({});
    const base = { id: '100', label: '100 $', startingCapital: 100 };
    expect(copy.guards.maxNetLeverage).toBeUndefined();
    expect(accountCopyConfig(copy, copySchema.parse({ extraAccounts: [base] }).extraAccounts[0]!).guards.maxNetLeverage).toBeUndefined();
    const capped = accountCopyConfig(copy, copySchema.parse({ extraAccounts: [{ ...base, guards: { maxNetLeverage: 2 } }] }).extraAccounts[0]!);
    expect(capped.guards.maxNetLeverage).toBe(2);
    expect(capped.guards.coinShare).toBe(copy.guards.coinShare);
    expect(copy.guards.maxNetLeverage).toBeUndefined();
  });

  it('accountCopyConfig : bloc risk propre au compte (levier, stop, garde-fous), absent par défaut', () => {
    const copy = copySchema.parse({});
    const base = { id: '100-risque', label: '100 $ risqué', startingCapital: 100 };
    const plain = accountCopyConfig(copy, copySchema.parse({ extraAccounts: [base] }).extraAccounts[0]!);
    expect(plain).toMatchObject({ leverageMultiplier: 1, maxLeverage: 5, dailyStopPct: 0.05 });
    const risky = accountCopyConfig(copy, copySchema.parse({ extraAccounts: [{
      ...base, risk: { leverageMultiplier: 2, maxLeverage: 10, dailyStopPct: 0.15, coinShare: 0.5, traderMaxLeverage: 25, traderMaxDayDrop: 0.4 },
    }] }).extraAccounts[0]!);
    expect(risky).toMatchObject({ leverageMultiplier: 2, maxLeverage: 10, dailyStopPct: 0.15 });
    expect(risky.guards).toMatchObject({ coinShare: 0.5, traderMaxLeverage: 25, traderMaxDayDrop: 0.4, liquidityShare: copy.guards.liquidityShare });
    const partial = accountCopyConfig(copy, copySchema.parse({ extraAccounts: [{ ...base, risk: { maxLeverage: 8 } }] }).extraAccounts[0]!);
    expect(partial).toMatchObject({ leverageMultiplier: 1, maxLeverage: 8, dailyStopPct: 0.05 });
    expect(partial.guards).toEqual(copy.guards);
    expect(copy).toMatchObject({ leverageMultiplier: 1, maxLeverage: 5 });
    expect(() => copySchema.parse({ extraAccounts: [{ ...base, risk: { leverageMultiplier: 0 } }] })).toThrow();
    expect(() => copySchema.parse({ extraAccounts: [{ ...base, risk: { dailyStopPct: 1.5 } }] })).toThrow();
  });

  it('extraAccounts : identifiant en double, avec majuscule ou « / » refusés', () => {
    const acc = (id: string) => ({ id, label: 'x', startingCapital: 100 });
    expect(() => copySchema.parse({ extraAccounts: [acc('a'), acc('a')] })).toThrow(/identifiant de compte en double/);
    expect(() => copySchema.parse({ extraAccounts: [acc('A')] })).toThrow();
    expect(() => copySchema.parse({ extraAccounts: [acc('a/b')] })).toThrow();
  });
});

describe('réglages locaux (scoring.local.yaml)', () => {
  it('mergeConfig fusionne les objets clé à clé et remplace les listes', () => {
    expect(mergeConfig({ a: { x: 1, y: 2 }, l: [1, 2] }, { a: { y: 3 }, l: [9], n: 1 }))
      .toEqual({ a: { x: 1, y: 3 }, l: [9], n: 1 });
  });

  it('un fichier .local.yaml voisin surcharge le fichier du dépôt, sans le modifier', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stalk-cfg-'));
    const file = join(dir, 'scoring.yaml');
    writeFileSync(file, readFileSync(repoConfig, 'utf8'));
    writeFileSync(join(dir, 'scoring.local.yaml'), 'alerts:\n  minNotionalUsd: 150000\n  cooldownMinutes: 180\n');
    const cfg = loadConfig(file);
    expect(cfg.alerts.minNotionalUsd).toBe(150000);
    expect(cfg.alerts.cooldownMinutes).toBe(180);
    expect(cfg.alerts.sizeChangeThreshold).toBe(0.10);
    expect(loadConfig(file, { local: false }).alerts.minNotionalUsd).toBe(50000);
  });

  it('un fichier local vide ou invalide : vide sans effet, invalide refusé', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stalk-cfg-'));
    const file = join(dir, 'scoring.yaml');
    writeFileSync(file, readFileSync(repoConfig, 'utf8'));
    writeFileSync(join(dir, 'scoring.local.yaml'), '');
    expect(loadConfig(file).alerts.minNotionalUsd).toBe(50000);
    writeFileSync(join(dir, 'scoring.local.yaml'), 'alerts:\n  minNotionalUsd: -5\n');
    expect(() => loadConfig(file)).toThrow();
  });

  it('localOverrides : liste les clés changées et les comptes que la liste locale fait disparaître', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stalk-cfg-'));
    const file = join(dir, 'scoring.yaml');
    writeFileSync(file, readFileSync(repoConfig, 'utf8'));
    expect(localOverrides(file)).toEqual({ file: '', keys: [], droppedAccounts: [], changedAccounts: [] });
    expect(describeLocalOverrides(localOverrides(file))).toBeNull();
    writeFileSync(join(dir, 'scoring.local.yaml'), 'alerts:\n  minNotionalUsd: 150000\n  cooldownMinutes: 180\n');
    expect(localOverrides(file)).toEqual({ file: 'scoring.local.yaml', keys: ['alerts.minNotionalUsd', 'alerts.cooldownMinutes'], droppedAccounts: [], changedAccounts: [] });
    writeFileSync(join(dir, 'scoring.local.yaml'), 'copy:\n  extraAccounts:\n    - id: "100"\n      label: "100 $"\n      startingCapital: 100\n');
    const o = localOverrides(file);
    expect(o.keys).toEqual(['copy.extraAccounts']);
    expect(o.droppedAccounts).toEqual(['100-risque', 'reel', 'testnet']);
    expect(describeLocalOverrides(o)).toContain('ATTENTION');
    expect(describeLocalOverrides(o)).toContain('« reel »');
    expect(o.changedAccounts).toEqual(['100']); // le compte 100 $ perd ses garde-fous et son agent
  });

});
