
const BINANCE_API = "https://api.binance.com";
const START_AMOUNT = 100;
const FEE_RATE = 0.001; // 0.1% per trade

const fetchJSON = async (url) => {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`Binance API error: HTTP ${response.status}`);
  }

  return response.json();
};

const floorStep = (value, step) => {
  if (!step || step <= 0) return value;
  const precision = Math.max(0, (String(step).split(".")[1] || "").length);
  return Number((Math.floor((value + step * 1e-10) / step) * step).toFixed(precision));
};

function makeMarkets(exchangeInfo, bookTickers) {
  const books = new Map(
    bookTickers.map(book => [book.symbol, book])
  );

  const markets = [];

  for (const info of exchangeInfo.symbols) {
    if (
      info.status !== "TRADING" ||
      !info.isSpotTradingAllowed ||
      !["USDT"].includes(info.quoteAsset) &&
      !info.baseAsset
    ) continue;

    const book = books.get(info.symbol);
    if (!book) continue;

    const bid = Number(book.bidPrice);
    const ask = Number(book.askPrice);
    const bidQty = Number(book.bidQty);
    const askQty = Number(book.askQty);

    if (!bid || !ask || !bidQty || !askQty) continue;

    const lot = info.filters.find(f => f.filterType === "LOT_SIZE");
    const notional = info.filters.find(
      f => ["NOTIONAL", "MIN_NOTIONAL"].includes(f.filterType)
    );

    markets.push({
      symbol: info.symbol,
      base: info.baseAsset,
      quote: info.quoteAsset,
      bid,
      ask,
      bidQty,
      askQty,
      step: lot ? Number(lot.stepSize) : 0,
      minQty: lot ? Number(lot.minQty) : 0,
      minNotional: notional
        ? Number(notional.minNotional)
        : 0
    });
  }

  return markets;
}

function buildGraph(markets) {
  const graph = new Map();

  function add(from, edge) {
    if (!graph.has(from)) graph.set(from, []);
    graph.get(from).push(edge);
  }

  for (const market of markets) {
    add(market.quote, {
      from: market.quote,
      to: market.base,
      market,
      type: "BUY"
    });

    add(market.base, {
      from: market.base,
      to: market.quote,
      market,
      type: "SELL"
    });
  }

  return graph;
}

function executeTrade(amount, edge) {
  const m = edge.market;
  let quantity;
  let output;
  let price;
  let available;

  if (edge.type === "BUY") {
    price = m.ask;
    available = m.askQty;

    quantity = floorStep(amount / price, m.step);

    if (
      quantity < m.minQty ||
      quantity > available ||
      quantity * price < m.minNotional
    ) return null;

    output = quantity;
  } else {
    price = m.bid;
    available = m.bidQty;

    quantity = floorStep(amount, m.step);

    if (
      quantity < m.minQty ||
      quantity > available ||
      quantity * price < m.minNotional
    ) return null;

    output = quantity * price;
  }

  // Trading fee is deducted from received asset.
  output *= (1 - FEE_RATE);

  return {
    output,
    quantity,
    price,
    symbol: m.symbol,
    side: edge.type
  };
}

function scanRoutes(markets) {
  const graph = buildGraph(markets);
  const routes = [];
  const startAsset = "USDT";

  for (const first of graph.get(startAsset) || []) {
    if (first.to === startAsset) continue;

    for (const second of graph.get(first.to) || []) {
      if (
        second.to === startAsset ||
        second.market.symbol === first.market.symbol
      ) continue;

      for (const third of graph.get(second.to) || []) {
        if (
          third.to !== startAsset ||
          third.market.symbol === first.market.symbol ||
          third.market.symbol === second.market.symbol
        ) continue;

        const trade1 = executeTrade(START_AMOUNT, first);
        if (!trade1) continue;

        const trade2 = executeTrade(trade1.output, second);
        if (!trade2) continue;

        const trade3 = executeTrade(trade2.output, third);
        if (!trade3) continue;

        const finalAmount = trade3.output;
        const profit = finalAmount - START_AMOUNT;
        const profitPercent = (profit / START_AMOUNT) * 100;

        routes.push({
          route: [
            `${first.from} → ${first.to}`,
            `${second.from} → ${second.to}`,
            `${third.from} → ${third.to}`
          ],
          trades: [trade1, trade2, trade3],
          startAmount: START_AMOUNT,
          finalAmount: Number(finalAmount.toFixed(8)),
          profit: Number(profit.toFixed(8)),
          profitPercent: Number(profitPercent.toFixed(5)),
          profitable: profit > 0,
          estimatedFees: "0.1% per trade",
          executionCheck: "Top-of-book quantity checked"
        });
      }
    }
  }

  routes.sort((a, b) => b.profitPercent - a.profitPercent);

  return routes;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  try {
    const [exchangeInfo, bookTickers] = await Promise.all([
      fetchJSON(`${BINANCE_API}/api/v3/exchangeInfo`),
      fetchJSON(`${BINANCE_API}/api/v3/ticker/bookTicker`)
    ]);

    const markets = makeMarkets(exchangeInfo, bookTickers);
    const routes = scanRoutes(markets);

    return res.status(200).json({
      success: true,
      exchange: "Binance Spot",
      startAmount: START_AMOUNT,
      feeRate: FEE_RATE,
      marketsScanned: markets.length,
      routesFound: routes.length,
      profitableRoutes: routes.filter(r => r.profitable).length,
      opportunities: routes.slice(0, 200),
      updatedAt: new Date().toISOString()
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
}
