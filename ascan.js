
const BINANCE_APIS = [
  "https://data-api.binance.vision",
  "https://api.binance.com"
];

const START_AMOUNT = 100;
const FEE_RATE = 0.001;
const MAX_ROUTES = 200;

async function fetchJSON(path) {
  const errors = [];

  for (const base of BINANCE_APIS) {
    try {
      const response = await fetch(base + path, {
        headers: { Accept: "application/json" }
      });

      if (!response.ok) {
        errors.push(`${base}: HTTP ${response.status}`);
        continue;
      }

      return await response.json();
    } catch (error) {
      errors.push(`${base}: ${error.message}`);
    }
  }

  throw new Error(
    "All official Binance API endpoints failed: " +
    errors.join(" | ")
  );
}

function floorStep(value, step) {
  if (!step || step <= 0) return value;

  const precision = Math.max(
    0,
    (String(step).split(".")[1] || "").length
  );

  return Number(
    (Math.floor((value + step * 1e-10) / step) * step)
      .toFixed(precision)
  );
}

function makeMarkets(exchangeInfo, bookTickers) {
  const books = new Map(
    bookTickers.map(book => [book.symbol, book])
  );

  const markets = [];

  for (const info of exchangeInfo.symbols) {
    if (
      info.status !== "TRADING" ||
      info.isSpotTradingAllowed === false
    ) continue;

    const book = books.get(info.symbol);
    if (!book) continue;

    const bid = Number(book.bidPrice);
    const ask = Number(book.askPrice);
    const bidQty = Number(book.bidQty);
    const askQty = Number(book.askQty);

    if (
      !Number.isFinite(bid) ||
      !Number.isFinite(ask) ||
      bid <= 0 || ask <= 0 ||
      bidQty <= 0 || askQty <= 0
    ) continue;

    const lot = info.filters.find(
      f => f.filterType === "LOT_SIZE"
    );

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

  function add(asset, edge) {
    if (!graph.has(asset)) graph.set(asset, []);
    graph.get(asset).push(edge);
  }

  for (const market of markets) {
    add(market.quote, {
      from: market.quote,
      to: market.base,
      market,
      side: "BUY"
    });

    add(market.base, {
      from: market.base,
      to: market.quote,
      market,
      side: "SELL"
    });
  }

  return graph;
}

function executeTrade(amount, edge) {
  const market = edge.market;

  let quantity;
  let output;
  let price;
  let available;

  if (edge.side === "BUY") {
    price = market.ask;
    available = market.askQty;

    quantity = floorStep(amount / price, market.step);

    if (
      quantity < market.minQty ||
      quantity > available ||
      quantity * price < market.minNotional
    ) return null;

    output = quantity;
  } else {
    price = market.bid;
    available = market.bidQty;

    quantity = floorStep(amount, market.step);

    if (
      quantity < market.minQty ||
      quantity > available ||
      quantity * price < market.minNotional
    ) return null;

    output = quantity * price;
  }

  output *= (1 - FEE_RATE);

  return {
    output,
    quantity,
    price,
    symbol: market.symbol,
    side: edge.side
  };
}

function scanRoutes(markets) {
  const graph = buildGraph(markets);
  const routes = [];
  const startAsset = "USDT";

  const firstEdges = graph.get(startAsset) || [];

  for (const first of firstEdges) {
    if (first.to === startAsset) continue;

    const secondEdges = graph.get(first.to) || [];

    for (const second of secondEdges) {
      if (
        second.to === startAsset ||
        second.to === first.from ||
        second.market.symbol === first.market.symbol
      ) continue;

      const thirdEdges = graph.get(second.to) || [];

      for (const third of thirdEdges) {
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

          profitPercent: Number(
            ((profit / START_AMOUNT) * 100).toFixed(5)
          ),

          profitable: profit > 0
        });
      }
    }
  }

  routes.sort((a, b) => b.profit - a.profit);

  return routes;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  try {
    const [exchangeInfo, bookTickers] = await Promise.all([
      fetchJSON("/api/v3/exchangeInfo"),
      fetchJSON("/api/v3/ticker/bookTicker")
    ]);

    const markets = makeMarkets(exchangeInfo, bookTickers);
    const routes = scanRoutes(markets);

    const profitable = routes.filter(
      route => route.profitable
    );

    return res.status(200).json({
      success: true,
      exchange: "Binance Spot",
      startingCapital: START_AMOUNT,
      tradingFeePerTrade: FEE_RATE,
      marketsScanned: markets.length,
      routesFound: routes.length,
      profitableRoutes: profitable.length,
      opportunities: routes.slice(0, MAX_ROUTES),
      updatedAt: new Date().toISOString(),
      warning:
        "Estimates use top-of-book prices and quantities, not full order-book depth."
    });

  } catch (error) {
    return res.status(502).json({
      success: false,
      error: error.message
    });
  }
}
