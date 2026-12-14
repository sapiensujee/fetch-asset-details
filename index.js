const axios = require('axios');
const readline = require('readline');

const config = {
  binanceBaseUrl: process.env.BINANCE_FAPI_BASE || 'https://fapi.binance.com',
  orderMargin: Number(process.env.ORDER_MARGIN || 1000),
  leverage: Number(process.env.LEVERAGE || 20),
  depthPct: Number(process.env.DEPTH_PCT || 2.0),
  maxSpreadPct: Number(process.env.MAX_SPREAD_PCT || 0.5),
  maxSlippagePct: Number(process.env.MAX_SLIPPAGE_PCT || 0.1),
};

const client = axios.create({
  baseURL: config.binanceBaseUrl,
  timeout: 15000,
});

async function getKlines(symbol, interval, options = {}) {
  const { limit = 200, startTime, endTime } = typeof options === 'number' ? { limit: options } : options;
  const { data } = await client.get('/fapi/v1/klines', {
    params: { symbol, interval, limit, startTime, endTime },
  });
  return data.map((k) => ({
    openTime: k[0],
    open: Number(k[1]),
    high: Number(k[2]),
    low: Number(k[3]),
    close: Number(k[4]),
    volume: Number(k[5]),
    closeTime: k[6],
  }));
}

async function getOrderBook(symbol, limit = 500) {
  const { data } = await client.get('/fapi/v1/depth', {
    params: { symbol, limit },
  });
  return data;
}

function analyzeOrderBook(symbol, orderBook, last30mCandle, flippedDir) {
  let spreadWarning = '';
  let spreadPctText = '';
  const depthLevels = [1, config.depthPct, 5, 10, 20];
  const depthResults = {};
  let depthWarning = '';
  let orderSizeText = '';
  let positionSizeCoinsText = '';
  let slippageText = '';
  let slippageWarning = '';
  let volumeRatioText = '';
  let volumeWarning = '';

  const bids = orderBook.bids || [];
  const asks = orderBook.asks || [];

  if (bids.length > 0 && asks.length > 0) {
    const bestBid = parseFloat(bids[0][0]);
    const bestAsk = parseFloat(asks[0][0]);

    const spread = bestAsk - bestBid;
    const spreadPct = (spread / bestBid) * 100;
    spreadPctText = `${spreadPct.toFixed(4)}%`;
    if (spreadPct > config.maxSpreadPct) {
      spreadWarning = ' ⚠️ WIDE SPREAD';
    }

    // Build target prices for each depth level
    const maxDepth = Math.max(...depthLevels);
    const refPrice = flippedDir === 1 ? bestAsk : bestBid;
    const targets = {};
    for (const pct of depthLevels) {
      targets[pct] = flippedDir === 1
        ? refPrice * (1 + pct / 100)
        : refPrice * (1 - pct / 100);
      depthResults[pct] = 0;
    }
    const maxTargetPrice = flippedDir === 1
      ? refPrice * (1 + maxDepth / 100)
      : refPrice * (1 - maxDepth / 100);

    const bookSide = flippedDir === 1 ? asks : bids;
    for (const [priceStr, qtyStr] of bookSide) {
      const price = parseFloat(priceStr);
      const qty = parseFloat(qtyStr);
      const inRange = flippedDir === 1 ? price <= maxTargetPrice : price >= maxTargetPrice;
      if (!inRange) break;
      const notional = price * qty;
      for (const pct of depthLevels) {
        const within = flippedDir === 1 ? price <= targets[pct] : price >= targets[pct];
        if (within) depthResults[pct] += notional;
      }
    }

    const cumDepthText = `$${depthResults[config.depthPct].toFixed(2)}`;

    const notionalSize = config.orderMargin * config.leverage;
    const executionPrice = flippedDir === 1 ? bestAsk : bestBid;
    const positionSizeCoins = notionalSize / executionPrice;

    orderSizeText = `$${notionalSize.toFixed(2)}`;
    positionSizeCoinsText = `${positionSizeCoins.toFixed(4)}`;

    if (notionalSize > depthResults[config.depthPct]) {
      depthWarning = ' ⚠️ INSUFFICIENT DEPTH';
    }

    let remainingNotional = notionalSize;
    let weightedPriceSum = 0;
    const bookLevels = flippedDir === 1 ? asks : bids;

    for (const [priceStr, qtyStr] of bookLevels) {
      if (remainingNotional <= 0) break;

      const price = parseFloat(priceStr);
      const qty = parseFloat(qtyStr);
      const levelNotional = price * qty;

      const fillNotional = Math.min(remainingNotional, levelNotional);
      weightedPriceSum += fillNotional * price;
      remainingNotional -= fillNotional;
    }

    let expectedSlippagePct = 0;
    if (remainingNotional > 0) {
      expectedSlippagePct = 100;
      slippageWarning = ' ⚠️ EXCEEDS BOOK CAPACITY';
    } else {
      const avgFillPrice = weightedPriceSum / notionalSize;
      expectedSlippagePct = Math.abs(avgFillPrice - executionPrice) / executionPrice * 100;
      if (expectedSlippagePct > config.maxSlippagePct) {
        slippageWarning = ' ⚠️ HIGH SLIPPAGE';
      }
    }
    slippageText = `${expectedSlippagePct.toFixed(4)}%`;

    let volumeRatioPct = 0;
    if (last30mCandle && last30mCandle.volume > 0) {
      volumeRatioPct = (positionSizeCoins / last30mCandle.volume) * 100;
      if (volumeRatioPct > 5.0) {
        volumeWarning = ' ⚠️ LOW MARKET VOLUME';
      }
    }
    volumeRatioText = `${volumeRatioPct.toFixed(2)}%`;

    const directionText = flippedDir === 1 ? 'Long/Bullish' : 'Short/Bearish';
    console.log(`\nDirection: ${directionText}`);
    console.log(`-- Order Book Analysis --`);
    console.log(`Spread: ${spreadPctText}${spreadWarning}`);
    for (const pct of depthLevels) {
      const warning = pct === config.depthPct ? depthWarning : '';
      console.log(`${pct}% Depth: $${depthResults[pct].toFixed(2)}${warning}`);
    }
    console.log(`Target Order Size: ${orderSizeText} (Margin: $${config.orderMargin}, Lev: ${config.leverage}x)`);
    console.log(`Calculated Position: ${positionSizeCoinsText} coins`);
    console.log(`Exp. Fill Slippage: ${slippageText}${slippageWarning}`);
    console.log(`Order vs 30m Vol: ${volumeRatioText}${volumeWarning}`);
  } else {
    console.log(`Order book empty for ${symbol}`);
  }
}

async function run() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  const question = (query) => new Promise((resolve) => rl.question(query, resolve));

  try {
    let rawSymbol = await question('Enter Asset Symbol (e.g. BTCUSDT): ');
    rawSymbol = rawSymbol.trim().toUpperCase();

    if (!rawSymbol) {
      console.log('No symbol provided.');
      rl.close();
      return;
    }

    // Convert e.g. BTCUSDT.P to BTCUSDT if user enters that, as Binance FAPI uses BTCUSDT
    const symbol = rawSymbol.replace('.P', '');

    console.log(`\nFetching details for ${symbol}...`);

    const orderBook = await getOrderBook(symbol, 500);
    const klines30m = await getKlines(symbol, '30m', 2); // Get current and previous 30m candle

    let last30mCandle = null;
    if (klines30m && klines30m.length > 0) {
      last30mCandle = klines30m[klines30m.length - 1];
    }

    // --- Price Change % (24h, 48h & 72h) ---
    const now = Date.now();
    const [klines24h, klines48h, klines72h, klines96h] = await Promise.all([
      getKlines(symbol, '1h', { startTime: now - 24 * 60 * 60 * 1000, limit: 1 }),
      getKlines(symbol, '1h', { startTime: now - 48 * 60 * 60 * 1000, limit: 1 }),
      getKlines(symbol, '1h', { startTime: now - 72 * 60 * 60 * 1000, limit: 1 }),
      getKlines(symbol, '1h', { startTime: now - 96 * 60 * 60 * 1000, limit: 1 }),
    ]);

    const bids = orderBook.bids || [];
    const asks = orderBook.asks || [];
    if (bids.length > 0 && asks.length > 0) {
      const currentPrice = (parseFloat(bids[0][0]) + parseFloat(asks[0][0])) / 2;

      const format = (klines, label) => {
        if (klines && klines.length > 0) {
          const oldPrice = klines[0].close;
          const changePct = ((currentPrice - oldPrice) / oldPrice) * 100;
          const sign = changePct >= 0 ? '+' : '';
          console.log(`${label} Price Change: ${sign}${changePct.toFixed(2)}%  (${oldPrice.toFixed(2)} → ${currentPrice.toFixed(2)})`);
        } else {
          console.log(`${label} Price Change: N/A (no data)`);
        }
      };

      console.log(`\n-- Price Change --`);
      format(klines24h, '24h');
      // format(klines48h, '48h');
      // format(klines72h, '72h');

      // Price change between 48h-ago and 24h-ago
      if (klines48h && klines48h.length > 0 && klines24h && klines24h.length > 0) {
        const price48h = klines48h[0].close;
        const price24h = klines24h[0].close;
        const midPct = ((price24h - price48h) / price48h) * 100;
        const midSign = midPct >= 0 ? '+' : '';
        console.log(`48h→24h Change: ${midSign}${midPct.toFixed(2)}%  (${price48h.toFixed(2)} → ${price24h.toFixed(2)})`);
      }

      // Price change between 72h-ago and 48h-ago
      if (klines72h && klines72h.length > 0 && klines48h && klines48h.length > 0) {
        const price72h = klines72h[0].close;
        const price48h = klines48h[0].close;
        const pct = ((price48h - price72h) / price72h) * 100;
        const sign = pct >= 0 ? '+' : '';
        console.log(`72h→48h Change: ${sign}${pct.toFixed(2)}%  (${price72h.toFixed(2)} → ${price48h.toFixed(2)})`);
      }
      // Price change between 96h-ago and 72h-ago
      if (klines96h && klines96h.length > 0 && klines72h && klines72h.length > 0) {
        const price96h = klines96h[0].close;
        const price72h = klines72h[0].close;
        const pct = ((price72h - price96h) / price96h) * 100;
        const sign = pct >= 0 ? '+' : '';
        console.log(`96h→72h Change: ${sign}${pct.toFixed(2)}%  (${price96h.toFixed(2)} → ${price72h.toFixed(2)})`);
      }
    }

    // Evaluate for both Long and Short directions
    analyzeOrderBook(symbol, orderBook, last30mCandle, 1);
    analyzeOrderBook(symbol, orderBook, last30mCandle, -1);

    console.log('');
  } catch (err) {
    console.error('Error fetching details:', err.message);
    if (err.response) {
      console.error('API Response Error:', err.response.data);
    }
  } finally {
    rl.close();
  }
}

run();
