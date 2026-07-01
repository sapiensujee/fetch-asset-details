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
  let cumDepthText = '';
  let cumDepth1PctText = '';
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
    
    let cumulativeDepthNotional = 0;
    let cumulativeDepth1PctNotional = 0;
    
    if (flippedDir === 1) { // Buy, look at asks
      const targetPrice = bestAsk * (1 + config.depthPct / 100);
      const targetPrice1Pct = bestAsk * (1 + 1.0 / 100);
      for (const [priceStr, qtyStr] of asks) {
        const price = parseFloat(priceStr);
        const qty = parseFloat(qtyStr);
        if (price <= targetPrice) {
          cumulativeDepthNotional += price * qty;
          if (price <= targetPrice1Pct) {
            cumulativeDepth1PctNotional += price * qty;
          }
        } else {
          break;
        }
      }
    } else { // Sell, look at bids
      const targetPrice = bestBid * (1 - config.depthPct / 100);
      const targetPrice1Pct = bestBid * (1 - 1.0 / 100);
      for (const [priceStr, qtyStr] of bids) {
        const price = parseFloat(priceStr);
        const qty = parseFloat(qtyStr);
        if (price >= targetPrice) {
          cumulativeDepthNotional += price * qty;
          if (price >= targetPrice1Pct) {
            cumulativeDepth1PctNotional += price * qty;
          }
        } else {
          break;
        }
      }
    }
    
    cumDepthText = `$${cumulativeDepthNotional.toFixed(2)}`;
    cumDepth1PctText = `$${cumulativeDepth1PctNotional.toFixed(2)}`;
    
    const notionalSize = config.orderMargin * config.leverage;
    const executionPrice = flippedDir === 1 ? bestAsk : bestBid;
    const positionSizeCoins = notionalSize / executionPrice;
    
    orderSizeText = `$${notionalSize.toFixed(2)}`;
    positionSizeCoinsText = `${positionSizeCoins.toFixed(4)}`;
    
    if (notionalSize > cumulativeDepthNotional) {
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
    console.log(`1% Depth: ${cumDepth1PctText}`);
    console.log(`${config.depthPct}% Depth: ${cumDepthText}${depthWarning}`);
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
      // The most recently closed candle is usually the previous one (index length - 2)
      // Or just the most recent one. Let's use the current one to emulate the bot closely.
      last30mCandle = klines30m[klines30m.length - 1]; 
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
