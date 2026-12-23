import { describe, expect, it, vi } from 'vitest';
import { formatPrice, formatSize } from '@nktkas/hyperliquid/utils';
import { LiveBroker, type ExchangeLike, type LiveBrokerDeps } from '../src/live-broker';

const BTC = { szDecimals: 5, maxLeverage: 40, asset: 0 };
const filled = (totalSz: string, avgPx: string) => ({
  status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz, avgPx, oid: 1 } }] } },
});

function fakeExchange(order: ExchangeLike['order'] = async () => filled('0.001', '50010')) {
  const exchange = {
    order: vi.fn(order),
    updateLeverage: vi.fn(async (_p: { asset: number; isCross: boolean; leverage: number }) => ({ status: 'ok' })),
  };
  return exchange;
}

type FetchState = LiveBrokerDeps['fetchState'];
function makeBroker(exchange: ExchangeLike, fetchState = vi.fn<FetchState>(async () => ({
  positions: [{ coin: 'BTC', szi: 0.002, entryPx: 49_000 }], accountValue: 100,
}))) {
  return { broker: new LiveBroker({ address: '0xabc', exchange, fetchState }), fetchState };
}

describe('LiveBroker', () => {
  it('sync : positions réelles et valeur du compte lues à l’adresse du compte principal', async () => {
    const { broker, fetchState } = makeBroker(fakeExchange());
    expect(await broker.sync()).toEqual({ positions: [{ coin: 'BTC', szi: 0.002, entryPx: 49_000 }], accountValue: 100 });
    expect(fetchState).toHaveBeenCalledWith('0xabc');
  });

  it('sync : valeur du compte absente → erreur', async () => {
    const { broker } = makeBroker(fakeExchange(), vi.fn<FetchState>(async () => ({ positions: [], accountValue: null })));
    await expect(broker.sync()).rejects.toThrow();
  });

  it('send : achat IOC limite à mid × 1,01, taille formatée, reduceOnly transmis', async () => {
    const ex = fakeExchange();
    const { broker } = makeBroker(ex);
    const r = await broker.send({ coin: 'BTC', sz: 0.0012345, mid: 50_000, reduceOnly: false }, BTC, 0.01);
    expect(ex.order).toHaveBeenCalledWith({
      orders: [{
        a: 0, b: true, p: formatPrice(50_000 * 1.01, 5, 'perp'), s: formatSize(0.0012345, 5), r: false,
        t: { limit: { tif: 'Ioc' } },
      }],
      grouping: 'na',
    });
    expect(r).toEqual({ ok: true, sz: 0.001, avgPx: 50_010 });
  });

  it('send : vente à mid × 0,99, reduceOnly', async () => {
    const ex = fakeExchange();
    const { broker } = makeBroker(ex);
    await broker.send({ coin: 'BTC', sz: -0.002, mid: 50_000, reduceOnly: true }, BTC, 0.01);
    expect(ex.order.mock.calls[0]![0].orders[0]).toMatchObject({
      b: false, p: formatPrice(50_000 * 0.99, 5, 'perp'), s: '0.002', r: true,
    });
  });

  it('send : statut error → refus avec le message', async () => {
    const ex = fakeExchange(async () => ({
      status: 'ok', response: { type: 'order', data: { statuses: [{ error: 'Insufficient margin to place order.' }] } },
    }));
    const { broker } = makeBroker(ex);
    expect(await broker.send({ coin: 'BTC', sz: 0.001, mid: 50_000, reduceOnly: false }, BTC, 0.01))
      .toEqual({ ok: false, error: 'Insufficient margin to place order.' });
  });

  it('send : réponse non ok → refus', async () => {
    const ex = fakeExchange(async () => ({ status: 'err', response: 'User or API Wallet does not exist.' }));
    const { broker } = makeBroker(ex);
    expect(await broker.send({ coin: 'BTC', sz: 0.001, mid: 50_000, reduceOnly: false }, BTC, 0.01))
      .toEqual({ ok: false, error: 'User or API Wallet does not exist.' });
  });

  it('send : exception réseau → issue inconnue, message tronqué à 200 caractères', async () => {
    const ex = fakeExchange(async () => { throw new Error('x'.repeat(500)); });
    const { broker } = makeBroker(ex);
    const r = await broker.send({ coin: 'BTC', sz: 0.001, mid: 50_000, reduceOnly: false }, BTC, 0.01);
    expect(r).toEqual({ ok: false, error: 'x'.repeat(200), ambiguous: true });
  });

  it('send : rien de rempli → refus', async () => {
    const ex = fakeExchange(async () => ({
      status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 3 } }] } },
    }));
    const { broker } = makeBroker(ex);
    const r = await broker.send({ coin: 'BTC', sz: 0.001, mid: 50_000, reduceOnly: false }, BTC, 0.01);
    expect(r.ok).toBe(false);
  });

  it('send : sans index d’actif → refus, rien n’est envoyé', async () => {
    const ex = fakeExchange();
    const { broker } = makeBroker(ex);
    expect(await broker.send({ coin: 'BTC', sz: 0.001, mid: 50_000, reduceOnly: false }, { szDecimals: 5, maxLeverage: 40 }, 0.01))
      .toEqual({ ok: false, error: 'index d’actif inconnu' });
    expect(ex.order).not.toHaveBeenCalled();
  });

  it('send : taille tronquée à zéro → refus, rien n’est envoyé', async () => {
    const ex = fakeExchange();
    const { broker } = makeBroker(ex);
    const r = await broker.send({ coin: 'BTC', sz: 0.000001, mid: 50_000, reduceOnly: false }, BTC, 0.01);
    expect(r.ok).toBe(false);
    expect(ex.order).not.toHaveBeenCalled();
  });

  it('sync : positions de taille nulle écartées, valeur du compte nulle ou négative refusée', async () => {
    const zero = makeBroker(fakeExchange(), vi.fn<FetchState>(async () => ({
      positions: [{ coin: 'BTC', szi: 0, entryPx: 0 }, { coin: 'ETH', szi: -0.5, entryPx: 2_000 }], accountValue: 100,
    })));
    expect((await zero.broker.sync()).positions).toEqual([{ coin: 'ETH', szi: -0.5, entryPx: 2_000 }]);
    for (const accountValue of [0, -5]) {
      const { broker } = makeBroker(fakeExchange(), vi.fn<FetchState>(async () => ({ positions: [], accountValue })));
      await expect(broker.sync()).rejects.toThrow();
    }
  });

  it('send : une erreur de virgule flottante dans la taille ne la tronque pas d’un cran', async () => {
    const ex = fakeExchange();
    const { broker } = makeBroker(ex);
    await broker.send({ coin: 'X', sz: 0.3 - 0.1, mid: 10, reduceOnly: false }, { szDecimals: 1, maxLeverage: 3, asset: 5 }, 0.01);
    expect(ex.order.mock.calls[0]![0].orders[0]!.s).toBe('0.2');
  });

  it('send : prix hors bornes après arrondi (achat ramené au prix médian) → refus, rien n’est envoyé', async () => {
    const ex = fakeExchange();
    const { broker } = makeBroker(ex);
    // perp à 5 décimales de taille : une seule décimale de prix, 1 × 1,01 s'arrondit à 1, pas au-dessus du médian
    const r = await broker.send({ coin: 'X', sz: 10, mid: 1, reduceOnly: false }, { szDecimals: 5, maxLeverage: 3, asset: 5 }, 0.01);
    expect(r).toEqual({ ok: false, error: 'prix hors bornes après arrondi' });
    expect(ex.order).not.toHaveBeenCalled();
  });

  it('ensureLeverage : marge cross au levier max, une seule fois par crypto', async () => {
    const ex = fakeExchange();
    const { broker } = makeBroker(ex);
    expect(await broker.ensureLeverage('BTC', BTC)).toEqual({ ok: true });
    expect(await broker.ensureLeverage('BTC', BTC)).toEqual({ ok: true });
    await broker.ensureLeverage('ETH', { szDecimals: 4, maxLeverage: 25, asset: 1 });
    expect(ex.updateLeverage.mock.calls.map((c) => c[0])).toEqual([
      { asset: 0, isCross: true, leverage: 40 },
      { asset: 1, isCross: true, leverage: 25 },
    ]);
  });

  it('ensureLeverage : un échec est renvoyé et la crypto sera retentée', async () => {
    const ex = fakeExchange();
    ex.updateLeverage.mockRejectedValueOnce(new Error('réseau'));
    const { broker } = makeBroker(ex);
    expect(await broker.ensureLeverage('BTC', BTC)).toEqual({ ok: false, error: 'réseau', ambiguous: true });
    expect(await broker.ensureLeverage('BTC', BTC)).toEqual({ ok: true });
    expect(ex.updateLeverage).toHaveBeenCalledTimes(2);
  });
});

describe('LiveBroker sur le réseau de test', () => {
  const venueMarkets = { BTC: { szDecimals: 5, maxLeverage: 20, asset: 3 } };
  function testnetBroker(mids: Record<string, number> = { BTC: 60_000 }) {
    const ex = fakeExchange(async () => filled('0.001', '60100'));
    const venue = { markets: vi.fn(async () => venueMarkets), mids: vi.fn(async () => mids) };
    const broker = new LiveBroker({ address: '0xabc', exchange: ex, fetchState: async () => ({ positions: [], accountValue: 100 }), venue });
    return { broker, ex, venue };
  }

  it('ordre : index d’actif et prix du réseau de test, pas ceux du vrai marché', async () => {
    const { broker, ex } = testnetBroker();
    const r = await broker.send({ coin: 'BTC', sz: 0.001, mid: 50_000, reduceOnly: false }, BTC, 0.01);
    expect(r).toEqual({ ok: true, sz: 0.001, avgPx: 60_100 });
    const sent = ex.order.mock.calls[0]![0].orders[0]!;
    expect(sent.a).toBe(3);
    expect(sent.p).toBe(formatPrice(60_000 * 1.01, 5, 'perp'));
  });

  it('levier : réglé avec l’index et le levier maximal du réseau de test', async () => {
    const { broker, ex } = testnetBroker();
    expect(await broker.ensureLeverage('BTC', BTC)).toEqual({ ok: true });
    expect(ex.updateLeverage).toHaveBeenCalledWith({ asset: 3, isCross: true, leverage: 20 });
  });

  it('crypto absente du réseau de test ou sans prix : refus sans envoi', async () => {
    const { broker, ex } = testnetBroker({});
    expect(await broker.send({ coin: 'ETH', sz: 0.01, mid: 3000, reduceOnly: false }, BTC, 0.01))
      .toEqual({ ok: false, error: 'ETH absent du réseau de test', unavailable: true });
    expect(await broker.send({ coin: 'BTC', sz: 0.001, mid: 50_000, reduceOnly: false }, BTC, 0.01))
      .toEqual({ ok: false, error: 'prix de BTC absent du réseau de test', unavailable: true });
    expect(ex.order).not.toHaveBeenCalled();
  });

  it('liste des marchés du réseau de test lue une fois par heure', async () => {
    let now = 0;
    const venue = { markets: vi.fn(async () => venueMarkets), mids: vi.fn(async () => ({ BTC: 60_000 })) };
    const broker = new LiveBroker({ address: '0xabc', exchange: fakeExchange(), fetchState: async () => ({ positions: [], accountValue: 100 }), venue }, () => now);
    await broker.send({ coin: 'BTC', sz: 0.001, mid: 50_000, reduceOnly: false }, BTC, 0.01);
    now = 1_000;
    await broker.send({ coin: 'BTC', sz: 0.001, mid: 50_000, reduceOnly: false }, BTC, 0.01);
    expect(venue.markets).toHaveBeenCalledTimes(1);
    now = 3_600_001;
    await broker.send({ coin: 'BTC', sz: 0.001, mid: 50_000, reduceOnly: false }, BTC, 0.01);
    expect(venue.markets).toHaveBeenCalledTimes(2);
  });
});
