import { describe, expect, it } from 'vitest';
import { parseAccountValue, parseClearinghouse, parseFill, parseL2Book, parseLeaderboard, parseMetaAndCtxs, parsePortfolio } from '../src/hyperliquid/parse';

describe('parse', () => {
  it('parse clearinghouseState', () => {
    const raw = {
      marginSummary: { accountValue: '72080.79' },
      assetPositions: [{
        type: 'oneWay',
        position: {
          coin: 'BTC', szi: '-15.29912', leverage: { type: 'cross', value: 40 }, entryPx: '45112.8',
          positionValue: '734071.66', unrealizedPnl: '-43885.26', liquidationPx: '134235.86',
        },
      }],
      time: 1797156659536,
    };
    expect(parseClearinghouse(raw)).toEqual([{
      coin: 'BTC', szi: -15.29912, leverage: 40, entryPx: 45112.8,
      positionValue: 734071.66, unrealizedPnl: -43885.26, liquidationPx: 134235.86,
    }]);
  });

  it('lit la valeur du compte perps du clearinghouseState', () => {
    expect(parseAccountValue({ marginSummary: { accountValue: '72080.79' }, assetPositions: [] })).toBe(72080.79);
    expect(parseAccountValue({ assetPositions: [] })).toBeNull();
    expect(parseAccountValue({ marginSummary: { accountValue: 'abc' }, assetPositions: [] })).toBeNull();
  });

  it('parse un fill, avec ou sans liquidation', () => {
    const base = {
      coin: 'ETH', px: '3000.5', sz: '2', side: 'A' as const, time: 10, startPosition: '2', dir: 'Close Long',
      closedPnl: '15.5', fee: '1.2', feeToken: 'USDC',
    };
    expect(parseFill(base)).toEqual({
      coin: 'ETH', px: 3000.5, sz: 2, side: 'A', time: 10, startPosition: 2, dir: 'Close Long',
      closedPnl: 15.5, fee: 1.2, feeToken: 'USDC', liquidatedUser: null,
    });
    expect(parseFill({ ...base, liquidation: { liquidatedUser: '0xABC', markPx: '1', method: 'market' } }).liquidatedUser)
      .toBe('0xabc');
  });

  it('parse le classement', () => {
    const raw = {
      leaderboardRows: [{
        ethAddress: '0x85ECf584',
        accountValue: '57021628.3',
        windowPerformances: [
          ['day', { pnl: '1', roi: '0.0001', vlm: '2' }],
          ['week', { pnl: '1', roi: '0.01', vlm: '2' }],
          ['month', { pnl: '3029471.8', roi: '0.0433', vlm: '54340550000.9' }],
          ['allTime', { pnl: '5488310.6', roi: '0.0412', vlm: '3' }],
        ] as [string, { pnl: string; roi: string; vlm: string }][],
      }],
    };
    expect(parseLeaderboard(raw)).toEqual([{
      address: '0x85ecf584', accountValue: 57021628.3, pnl30d: 3029471.8, roi30d: 0.0433,
      vlm30d: 54340550000.9, roiAllTime: 0.0412,
    }]);
  });

  it('parse le portfolio (fenêtre perpAllTime)', () => {
    const raw = [
      ['allTime', { accountValueHistory: [[1, '9']], pnlHistory: [[1, '9']], vlm: '0' }],
      ['perpAllTime', { accountValueHistory: [[1, '100.5'], [2, '110']], pnlHistory: [[1, '0'], [2, '9.5']], vlm: '0' }],
    ] as const;
    expect(parsePortfolio(raw as never)).toEqual({
      accountValue: [{ time: 1, value: 100.5 }, { time: 2, value: 110 }],
      pnl: [{ time: 1, value: 0 }, { time: 2, value: 9.5 }],
    });
  });

  it('parse un carnet l2Book en ignorant les niveaux invalides', () => {
    const raw = {
      coin: 'BTC', time: 1,
      levels: [
        [{ px: '46736.0', sz: '17.25', n: 45 }, { px: '46735.0', sz: '0', n: 1 }],
        [{ px: '46737.0', sz: '0.01', n: 1 }, { px: 'abc', sz: '1', n: 1 }],
      ] as [{ px: string; sz: string; n: number }[], { px: string; sz: string; n: number }[]],
    };
    expect(parseL2Book(raw)).toEqual({ bids: [{ px: 46736, sz: 17.25 }], asks: [{ px: 46737, sz: 0.01 }] });
  });

  it('parse metaAndAssetCtxs : marchés et contextes, sans les marchés retirés', () => {
    const raw: Parameters<typeof parseMetaAndCtxs>[0] = [
      { universe: [
        { name: 'BTC', szDecimals: 5, maxLeverage: 40 },
        { name: 'OLD', szDecimals: 0, maxLeverage: 3, isDelisted: true },
        { name: 'HYPE', szDecimals: 2, maxLeverage: 10 },
      ] },
      [
        { funding: '0.0000125', oraclePx: '46755.6', markPx: '46737.0' },
        { funding: '0.0001', oraclePx: '1', markPx: '1' },
        { funding: 'x', oraclePx: '61.5', markPx: '61.4' },
      ],
    ];
    expect(parseMetaAndCtxs(raw)).toEqual({
      // asset : index dans l'univers, marchés délistés compris (HYPE reste à 2 derrière OLD)
      markets: { BTC: { szDecimals: 5, maxLeverage: 40, asset: 0 }, HYPE: { szDecimals: 2, maxLeverage: 10, asset: 2 } },
      ctxs: { BTC: { funding: 0.0000125, oraclePx: 46755.6, markPx: 46737 } },
    });
  });
});
