/* ============================================================
   main.js — Trading Dashboard frontend logic

   Sections:
   1.  Constants & config
   2.  Debug console
   3.  LocalStorage helpers
   4.  Socket.IO connection & event routing
   5.  Indicator math (EMA, SMA, BB, VWAP, RSI, MACD)
   6.  Chart Pane class (per-pane state + Lightweight Charts setup)
   7.  Dashboard controller (grid layout, pane management)
   8.  Alert system
   9.  Fullscreen logic
   10. Boot
   ============================================================ */

// ============================================================
// 1. Constants & config
// ============================================================

const API_BASE = window.location.origin;

const CRYPTO_SYMBOLS  = ["BTC","ETH","SOL","BNB","AVAX","DOGE","LINK","ARB"];
const INDIAN_SYMBOLS  = ["RELIANCE.NS","^NSEI","INFY.NS","TCS.NS","HDFCBANK.NS","ICICIBANK.NS","WIPRO.NS","SBIN.NS"];
const TIMEFRAMES      = ["1m","5m","15m","30m","1h","4h","1D","1W"];

const DEFAULT_PANE_CONFIGS = [
  { source:"hyperliquid", symbol:"BTC",          tf:"1h"  },
  { source:"hyperliquid", symbol:"ETH",          tf:"1h"  },
  { source:"hyperliquid", symbol:"SOL",          tf:"1h"  },
  { source:"yfinance",    symbol:"RELIANCE.NS",  tf:"1D"  },
  { source:"yfinance",    symbol:"^NSEI",        tf:"1D"  },
  { source:"hyperliquid", symbol:"BNB",          tf:"4h"  },
  { source:"yfinance",    symbol:"INFY.NS",      tf:"1D"  },
  { source:"yfinance",    symbol:"TCS.NS",       tf:"1D"  },
];

// Lightweight Charts colour constants
const CHART_OPTS = {
  layout:    { background: { color: "#131722" }, textColor: "#d1d4dc" },
  grid:      { vertLines: { color: "#1e2230" }, horzLines: { color: "#1e2230" } },
  crosshair: { mode: 1 },
  timeScale: { borderColor: "#2a2e3e", timeVisible: true, secondsVisible: false },
  rightPriceScale: { borderColor: "#2a2e3e" },
};

// Indicator default colours
const IND_COLORS = {
  ema9:  "#f59e0b",
  ema21: "#3b82f6",
  sma50: "#a855f7",
  sma200:"#ec4899",
  bbUpper:"#6366f1",
  bbLower:"#6366f1",
  bbMid:  "#4b5563",
  vwap:   "#22d3ee",
  volume: "#2962ff",
};

// ============================================================
// 2. Debug console
// ============================================================

const debugLog = document.getElementById("debugLog");

function log(level, ...args) {
  const msg = args.map(a => (typeof a === "object" ? JSON.stringify(a) : String(a))).join(" ");
  const entry = document.createElement("div");
  entry.className = `log-${level}`;
  entry.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  debugLog.appendChild(entry);
  // Keep last 200 entries
  while (debugLog.children.length > 200) debugLog.removeChild(debugLog.firstChild);
  debugLog.scrollTop = debugLog.scrollHeight;
  if (level === "error") console.error(msg);
}

function toggleDebugConsole() {
  document.getElementById("debugConsole").classList.toggle("hidden");
}
function clearDebugLog() { debugLog.innerHTML = ""; }

// ============================================================
// 3. LocalStorage helpers
// ============================================================

function lsGet(key, fallback) {
  try { const v = localStorage.getItem(key); return v !== null ? JSON.parse(v) : fallback; }
  catch { return fallback; }
}
function lsSet(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
}

// ============================================================
// 4. Socket.IO
// ============================================================

const socket = io(API_BASE, { transports: ["websocket","polling"] });

const globalStatusDot = document.getElementById("globalStatus");
const tickListeners   = {};   // symbol -> Set<callback>

function registerTickListener(symbol, source, cb) {
  const key = `${source}:${symbol}`;
  if (!tickListeners[key]) tickListeners[key] = new Set();
  tickListeners[key].add(cb);
}

function removeTickListener(symbol, source, cb) {
  const key = `${source}:${symbol}`;
  tickListeners[key]?.delete(cb);
}

socket.on("connect",    () => log("info", "SocketIO connected"));
socket.on("disconnect", () => { log("warn", "SocketIO disconnected"); setGlobalStatus(false); });

socket.on("hl_status", ({ connected }) => setGlobalStatus(connected));

socket.on("hl_tick", ({ symbol, price, time }) => {
  const key = `hyperliquid:${symbol}`;
  tickListeners[key]?.forEach(cb => cb({ price, time }));
});

socket.on("yf_tick", ({ symbol, price, change_pct }) => {
  const key = `yfinance:${symbol}`;
  tickListeners[key]?.forEach(cb => cb({ price, change_pct, time: Math.floor(Date.now() / 1000) }));
});

function setGlobalStatus(connected) {
  globalStatusDot.className = "status-dot " + (connected ? "connected" : "disconnected");
}

// ============================================================
// 5. Indicator math helpers
// ============================================================

function calcEMA(closes, period) {
  const k = 2 / (period + 1);
  const result = [];
  let prev = closes[0];
  closes.forEach((v, i) => {
    const ema = i === 0 ? v : v * k + prev * (1 - k);
    result.push(ema);
    prev = ema;
  });
  return result;
}

function calcSMA(closes, period) {
  return closes.map((_, i) => {
    if (i < period - 1) return null;
    const slice = closes.slice(i - period + 1, i + 1);
    return slice.reduce((a, b) => a + b, 0) / period;
  });
}

function calcBB(closes, period = 20, mult = 2) {
  const sma = calcSMA(closes, period);
  return closes.map((_, i) => {
    if (sma[i] === null) return { mid: null, upper: null, lower: null };
    const slice = closes.slice(i - period + 1, i + 1);
    const mean  = sma[i];
    const std   = Math.sqrt(slice.reduce((s, v) => s + (v - mean) ** 2, 0) / period);
    return { mid: mean, upper: mean + mult * std, lower: mean - mult * std };
  });
}

function calcVWAP(candles) {
  // Intraday cumulative VWAP (resets each day)
  let cumVol = 0, cumTPV = 0;
  let lastDay = null;
  return candles.map(c => {
    const d = new Date(c.time * 1000).toDateString();
    if (d !== lastDay) { cumVol = 0; cumTPV = 0; lastDay = d; }
    const tp = (c.high + c.low + c.close) / 3;
    cumVol += c.volume;
    cumTPV += tp * c.volume;
    return cumVol ? cumTPV / cumVol : tp;
  });
}

function calcRSI(closes, period = 14) {
  const rsi = Array(closes.length).fill(null);
  if (closes.length < period + 1) return rsi;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gains += d; else losses -= d;
  }
  let avgGain = gains / period, avgLoss = losses / period;
  rsi[period] = 100 - 100 / (1 + avgGain / (avgLoss || 1e-10));
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
    rsi[i] = 100 - 100 / (1 + avgGain / (avgLoss || 1e-10));
  }
  return rsi;
}

function calcMACD(closes, fast = 12, slow = 26, signal = 9) {
  const emaFast   = calcEMA(closes, fast);
  const emaSlow   = calcEMA(closes, slow);
  const macdLine  = emaFast.map((v, i) => v - emaSlow[i]);
  const sigLine   = calcEMA(macdLine, signal);
  const histogram = macdLine.map((v, i) => v - sigLine[i]);
  return { macdLine, sigLine, histogram };
}

function cToSeries(candles, values) {
  return candles.map((c, i) => ({ time: c.time, value: values[i] })).filter(p => p.value !== null && !isNaN(p.value));
}

// ============================================================
// 6. ChartPane class
// ============================================================

let paneIdCounter = 0;

class ChartPane {
  constructor(containerEl, initConfig) {
    this.id          = paneIdCounter++;
    this.container   = containerEl;
    this.config      = { ...initConfig };   // { source, symbol, tf }
    this.candles     = [];
    this.lastPrice   = null;
    this.prevClose   = null;
    this.alert       = lsGet(`alert_${this.id}`, null);  // { price, active }
    this.retries     = 0;
    this.stale       = false;
    this.staleTimer  = null;
    this.chartType   = lsGet(`chartType_${this.id}`, "candlestick");
    this.indicators  = lsGet(`ind_${this.id}`, { ema9:false, ema21:false, sma50:false, sma200:false, bb:false, vwap:false, volume:true, rsi:true, macd:false });
    this._tickCb     = null;

    this._buildDOM();
    this._buildCharts();
    this._loadData();
    this._subscribeToFeed();
  }

  // ----------------------------------------------------------
  // DOM construction
  // ----------------------------------------------------------
  _buildDOM() {
    const { source, symbol, tf } = this.config;

    // Header
    const header = document.createElement("div");
    header.className = "pane-header";
    header.innerHTML = `
      <span class="pane-status disconnected" title="Feed status"></span>
      <span class="pane-ticker">${symbol}</span>
      <span class="pane-price">—</span>
      <span class="pane-change">—</span>
      <div class="pane-controls">
        <select class="src-select" title="Data source">
          <option value="hyperliquid" ${source==="hyperliquid"?"selected":""}>Crypto</option>
          <option value="yfinance"    ${source==="yfinance"   ?"selected":""}>India</option>
        </select>
        <select class="sym-select" title="Symbol"></select>
        <select class="tf-select"  title="Timeframe">
          ${TIMEFRAMES.map(t=>`<option value="${t}" ${t===tf?"selected":""}>${t}</option>`).join("")}
        </select>
        <button class="ind-toggle-btn btn-secondary" title="Chart type" onclick="">C</button>
        <button class="icon-btn alert-btn" title="Set alert">🔔</button>
        <button class="icon-btn fullscreen-btn" title="Fullscreen">⛶</button>
      </div>`;

    // Indicator bar
    const indBar = document.createElement("div");
    indBar.className = "indicator-bar";
    const inds = [
      ["ema9","EMA 9"],["ema21","EMA 21"],["sma50","SMA 50"],["sma200","SMA 200"],
      ["bb","BB"],["vwap","VWAP"],["volume","Vol"],["rsi","RSI"],["macd","MACD"],
    ];
    inds.forEach(([key, label]) => {
      const btn = document.createElement("button");
      btn.className = "ind-btn" + (this.indicators[key] ? " active" : "");
      btn.textContent = label;
      btn.dataset.ind = key;
      btn.onclick = () => this._toggleIndicator(key, btn);
      indBar.appendChild(btn);
    });

    // Chart type toggle button text
    header.querySelector(".ind-toggle-btn").textContent = this.chartType === "candlestick" ? "🕯" : "〰";
    header.querySelector(".ind-toggle-btn").onclick = () => this._toggleChartType();

    // Chart area
    const chartArea = document.createElement("div");
    chartArea.className = "chart-area";

    // Sub-panels
    const rsiPanel  = document.createElement("div");
    rsiPanel.className  = "sub-panel";
    rsiPanel.style.height = "80px";
    rsiPanel.innerHTML    = '<span class="sub-panel-label">RSI 14</span>';

    const macdPanel = document.createElement("div");
    macdPanel.className = "sub-panel";
    macdPanel.style.height = "80px";
    macdPanel.innerHTML   = '<span class="sub-panel-label">MACD</span>';

    // Error overlay
    const errDiv = document.createElement("div");
    errDiv.className = "pane-error hidden";
    errDiv.innerHTML = `<span class="err-msg">—</span><button onclick="">Retry</button>`;

    // Loading overlay
    const loadDiv = document.createElement("div");
    loadDiv.className = "pane-loading";
    loadDiv.textContent = "Loading…";

    this.container.appendChild(header);
    this.container.appendChild(indBar);
    this.container.appendChild(chartArea);
    this.container.appendChild(rsiPanel);
    this.container.appendChild(macdPanel);
    this.container.appendChild(errDiv);
    this.container.appendChild(loadDiv);

    // Save refs
    this.els = { header, indBar, chartArea, rsiPanel, macdPanel, errDiv, loadDiv };
    this.els.statusDot   = header.querySelector(".pane-status");
    this.els.ticker      = header.querySelector(".pane-ticker");
    this.els.price       = header.querySelector(".pane-price");
    this.els.change      = header.querySelector(".pane-change");
    this.els.srcSelect   = header.querySelector(".src-select");
    this.els.symSelect   = header.querySelector(".sym-select");
    this.els.tfSelect    = header.querySelector(".tf-select");
    this.els.alertBtn    = header.querySelector(".alert-btn");
    this.els.fsBtn       = header.querySelector(".fullscreen-btn");
    this.els.chartTypeBtn= header.querySelector(".ind-toggle-btn");

    // Bind events
    this.els.srcSelect.onchange = () => this._onSourceChange();
    this.els.symSelect.onchange = () => this._onSymbolChange();
    this.els.tfSelect.onchange  = () => this._onTfChange();
    this.els.alertBtn.onclick   = () => openAlertModal(this);
    this.els.fsBtn.onclick      = () => enterFullscreen(this);
    errDiv.querySelector("button").onclick = () => this._loadData();

    this._populateSymbols();
    this._updateAlertIcon();
    this._applySubPanelVisibility();
  }

  _populateSymbols() {
    const syms = this.config.source === "hyperliquid" ? CRYPTO_SYMBOLS : INDIAN_SYMBOLS;
    this.els.symSelect.innerHTML = syms
      .map(s => `<option value="${s}" ${s===this.config.symbol?"selected":""}>${s}</option>`)
      .join("");
    // If current symbol not in list, fall back to first
    if (!syms.includes(this.config.symbol)) {
      this.config.symbol = syms[0];
      this.els.symSelect.value = syms[0];
    }
  }

  // ----------------------------------------------------------
  // Lightweight Charts setup
  // ----------------------------------------------------------
  _buildCharts() {
    this.mainChart  = LightweightCharts.createChart(this.els.chartArea, { ...CHART_OPTS });
    this.rsiChart   = LightweightCharts.createChart(this.els.rsiPanel,  {
      ...CHART_OPTS,
      height: 80,
      rightPriceScale: { scaleMargins: { top: 0.1, bottom: 0.1 }, borderColor: "#2a2e3e" },
    });
    this.macdChart  = LightweightCharts.createChart(this.els.macdPanel, {
      ...CHART_OPTS,
      height: 80,
      rightPriceScale: { scaleMargins: { top: 0.1, bottom: 0.1 }, borderColor: "#2a2e3e" },
    });

    this._createMainSeries();
    this._syncCrosshair();
    this._observeResize();
  }

  _createMainSeries() {
    // Remove existing series
    if (this.candleSeries)  { try { this.mainChart.removeSeries(this.candleSeries);  } catch{} }
    if (this.lineSeries)    { try { this.mainChart.removeSeries(this.lineSeries);    } catch{} }
    if (this.volumeSeries)  { try { this.mainChart.removeSeries(this.volumeSeries);  } catch{} }

    if (this.chartType === "candlestick") {
      this.candleSeries = this.mainChart.addCandlestickSeries({
        upColor: "#26a69a", downColor: "#ef5350",
        borderUpColor: "#26a69a", borderDownColor: "#ef5350",
        wickUpColor: "#26a69a", wickDownColor: "#ef5350",
      });
    } else {
      this.lineSeries = this.mainChart.addLineSeries({ color: "#2962ff", lineWidth: 2 });
    }

    // Volume (always on main chart, scaled small at bottom)
    this.volumeSeries = this.mainChart.addHistogramSeries({
      color: IND_COLORS.volume,
      priceFormat: { type: "volume" },
      priceScaleId: "volume",
    });
    this.mainChart.priceScale("volume").applyOptions({
      scaleMargins: { top: 0.8, bottom: 0 },
    });
  }

  _destroyIndicatorSeries() {
    const keys = ["ema9S","ema21S","sma50S","sma200S","bbUpperS","bbLowerS","bbMidS","vwapS","rsiS","macdLineS","macdSigS","macdHistS"];
    keys.forEach(k => {
      if (this[k]) {
        const chart = ["rsiS"].includes(k) ? this.rsiChart
                    : ["macdLineS","macdSigS","macdHistS"].includes(k) ? this.macdChart
                    : this.mainChart;
        try { chart.removeSeries(this[k]); } catch {}
        this[k] = null;
      }
    });
  }

  // ----------------------------------------------------------
  // Data loading
  // ----------------------------------------------------------
  async _loadData() {
    this._showLoading(true);
    this._hideError();
    this.retries = 0;
    await this._fetchWithRetry();
  }

  async _fetchWithRetry() {
    const { source, symbol, tf } = this.config;
    try {
      const url = `${API_BASE}/api/history?symbol=${encodeURIComponent(symbol)}&interval=${tf}&limit=500&source=${source}`;
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      this.candles = data.candles || [];
      if (!this.candles.length) throw new Error("No candle data returned");
      this._renderCandles();
      this._renderIndicators();
      this._showLoading(false);
      log("info", `Loaded ${this.candles.length} candles for ${symbol} (${tf}) via ${source}`);
    } catch (err) {
      if (this.retries < 3) {
        this.retries++;
        const delay = 1000 * Math.pow(2, this.retries);
        log("warn", `Fetch failed for ${symbol} — retry ${this.retries}/3 in ${delay}ms: ${err.message}`);
        await new Promise(r => setTimeout(r, delay));
        return this._fetchWithRetry();
      }
      this._showLoading(false);
      this._showError(`Failed to load ${symbol}: ${err.message}`);
      log("error", `Giving up on ${symbol}: ${err.message}`);
    }
  }

  _renderCandles() {
    const series = this.chartType === "candlestick" ? this.candleSeries : this.lineSeries;
    if (!series) return;
    const data = this.chartType === "candlestick"
      ? this.candles
      : this.candles.map(c => ({ time: c.time, value: c.close }));
    series.setData(data);

    // Volume
    if (this.volumeSeries && this.indicators.volume) {
      this.volumeSeries.setData(this.candles.map(c => ({
        time: c.time, value: c.volume,
        color: c.close >= c.open ? "rgba(38,166,154,0.5)" : "rgba(239,83,80,0.5)",
      })));
    } else if (this.volumeSeries) {
      this.volumeSeries.setData([]);
    }

    // Update price display from last candle
    const last = this.candles.at(-1);
    if (last) {
      this.lastPrice = last.close;
      const first = this.candles[0];
      this.prevClose = first ? first.open : last.close;
      this._updatePriceDisplay(last.close, null);
    }
  }

  _renderIndicators() {
    this._destroyIndicatorSeries();
    const closes  = this.candles.map(c => c.close);
    const ind     = this.indicators;

    if (ind.ema9) {
      this.ema9S = this.mainChart.addLineSeries({ color: IND_COLORS.ema9, lineWidth: 1, lastValueVisible: false, priceLineVisible: false });
      this.ema9S.setData(cToSeries(this.candles, calcEMA(closes, 9)));
    }
    if (ind.ema21) {
      this.ema21S = this.mainChart.addLineSeries({ color: IND_COLORS.ema21, lineWidth: 1, lastValueVisible: false, priceLineVisible: false });
      this.ema21S.setData(cToSeries(this.candles, calcEMA(closes, 21)));
    }
    if (ind.sma50) {
      this.sma50S = this.mainChart.addLineSeries({ color: IND_COLORS.sma50, lineWidth: 1, lastValueVisible: false, priceLineVisible: false });
      this.sma50S.setData(cToSeries(this.candles, calcSMA(closes, 50)));
    }
    if (ind.sma200) {
      this.sma200S = this.mainChart.addLineSeries({ color: IND_COLORS.sma200, lineWidth: 1, lastValueVisible: false, priceLineVisible: false });
      this.sma200S.setData(cToSeries(this.candles, calcSMA(closes, 200)));
    }
    if (ind.bb) {
      const bb = calcBB(closes);
      const toSeries = arr => cToSeries(this.candles, arr);
      const mids = bb.map(b => b.mid), ups = bb.map(b => b.upper), lows = bb.map(b => b.lower);
      this.bbUpperS = this.mainChart.addLineSeries({ color: IND_COLORS.bbUpper, lineWidth: 1, lineStyle: 1, lastValueVisible: false, priceLineVisible: false });
      this.bbUpperS.setData(toSeries(ups));
      this.bbLowerS = this.mainChart.addLineSeries({ color: IND_COLORS.bbLower, lineWidth: 1, lineStyle: 1, lastValueVisible: false, priceLineVisible: false });
      this.bbLowerS.setData(toSeries(lows));
      this.bbMidS = this.mainChart.addLineSeries({ color: IND_COLORS.bbMid, lineWidth: 1, lineStyle: 2, lastValueVisible: false, priceLineVisible: false });
      this.bbMidS.setData(toSeries(mids));
    }
    if (ind.vwap) {
      this.vwapS = this.mainChart.addLineSeries({ color: IND_COLORS.vwap, lineWidth: 1, lastValueVisible: false, priceLineVisible: false });
      this.vwapS.setData(cToSeries(this.candles, calcVWAP(this.candles)));
    }
    if (ind.rsi) {
      this.rsiS = this.rsiChart.addLineSeries({ color: "#7c3aed", lineWidth: 1.5, lastValueVisible: true });
      this.rsiS.setData(cToSeries(this.candles, calcRSI(closes)));
    }
    if (ind.macd) {
      const { macdLine, sigLine, histogram } = calcMACD(closes);
      this.macdLineS = this.macdChart.addLineSeries({ color: "#60a5fa", lineWidth: 1.5, lastValueVisible: false });
      this.macdLineS.setData(cToSeries(this.candles, macdLine));
      this.macdSigS  = this.macdChart.addLineSeries({ color: "#f87171", lineWidth: 1, lastValueVisible: false });
      this.macdSigS.setData(cToSeries(this.candles, sigLine));
      this.macdHistS = this.macdChart.addHistogramSeries({ lastValueVisible: false });
      this.macdHistS.setData(this.candles.map((c,i) => ({
        time: c.time,
        value: histogram[i] || 0,
        color: (histogram[i] || 0) >= 0 ? "rgba(38,166,154,0.7)" : "rgba(239,83,80,0.7)",
      })));
    }
  }

  // ----------------------------------------------------------
  // Live feed subscription
  // ----------------------------------------------------------
  _subscribeToFeed() {
    // Unsubscribe old listener
    if (this._tickCb) {
      removeTickListener(this._prevSymbol, this._prevSource, this._tickCb);
    }
    const { source, symbol } = this.config;
    this._prevSymbol = symbol;
    this._prevSource = source;

    if (source === "hyperliquid") {
      socket.emit("subscribe_hl", { symbol });
    } else {
      socket.emit("subscribe_yf", { symbol });
    }

    this._tickCb = ({ price, time, change_pct }) => {
      this._onTick(price, time, change_pct);
    };
    registerTickListener(symbol, source, this._tickCb);
  }

  _onTick(price, time, change_pct) {
    if (price <= 0) return;
    this._clearStale();
    this.els.statusDot.className = "pane-status connected";

    // Append or update last candle
    if (this.candles.length) {
      const tf = this.config.tf;
      const tfMs = { "1m":60,"5m":300,"15m":900,"30m":1800,"1h":3600,"4h":14400,"1D":86400,"1W":604800 }[tf] || 60;
      const last = this.candles.at(-1);
      const barStart = Math.floor(time / tfMs) * tfMs;

      if (last.time === barStart) {
        last.close = price;
        last.high  = Math.max(last.high, price);
        last.low   = Math.min(last.low, price);
      } else if (barStart > last.time) {
        this.candles.push({ time: barStart, open: last.close, high: price, low: price, close: price, volume: 0 });
      }

      const updateSeries = this.chartType === "candlestick" ? this.candleSeries : this.lineSeries;
      if (updateSeries) {
        const lastCandle = this.candles.at(-1);
        updateSeries.update(
          this.chartType === "candlestick"
            ? lastCandle
            : { time: lastCandle.time, value: lastCandle.close }
        );
      }
    }

    this._updatePriceDisplay(price, change_pct);
    this._checkAlert(price);

    // Mark as stale after 10s without a tick
    clearTimeout(this.staleTimer);
    this.staleTimer = setTimeout(() => {
      this.els.statusDot.className = "pane-status stale";
      this.els.price.classList.add("price-stale");
    }, 10000);
  }

  _clearStale() {
    clearTimeout(this.staleTimer);
    this.els.price.classList.remove("price-stale");
  }

  // ----------------------------------------------------------
  // Price display
  // ----------------------------------------------------------
  _updatePriceDisplay(price, changePct) {
    const prev = this.lastPrice;
    const direction = prev !== null ? (price > prev ? "up" : price < prev ? "down" : null) : null;

    this.lastPrice = price;
    this.els.price.textContent = formatPrice(price);
    this.els.price.className   = "pane-price " + (direction === "up" ? "price-up" : direction === "down" ? "price-down" : "");
    this.els.ticker.textContent = this.config.symbol;

    // Flash animation
    if (direction) {
      const el = this.els.price;
      el.classList.remove("flash-up","flash-down");
      void el.offsetWidth;
      el.classList.add(direction === "up" ? "flash-up" : "flash-down");
    }

    // % change
    if (changePct !== null && changePct !== undefined) {
      this.els.change.textContent = (changePct >= 0 ? "+" : "") + changePct.toFixed(2) + "%";
      this.els.change.className   = "pane-change " + (changePct >= 0 ? "price-up" : "price-down");
    } else if (this.prevClose && price) {
      const pct = ((price - this.prevClose) / this.prevClose) * 100;
      this.els.change.textContent = (pct >= 0 ? "+" : "") + pct.toFixed(2) + "%";
      this.els.change.className   = "pane-change " + (pct >= 0 ? "price-up" : "price-down");
    }
  }

  // ----------------------------------------------------------
  // Controls event handlers
  // ----------------------------------------------------------
  _onSourceChange() {
    const newSource = this.els.srcSelect.value;
    this.config.source = newSource;
    // Reset symbol to first in new source list
    const syms = newSource === "hyperliquid" ? CRYPTO_SYMBOLS : INDIAN_SYMBOLS;
    this.config.symbol = syms[0];
    this._populateSymbols();
    this._saveConfig();
    this._reload();
  }

  _onSymbolChange() {
    this.config.symbol = this.els.symSelect.value;
    this._saveConfig();
    this._reload();
  }

  _onTfChange() {
    this.config.tf = this.els.tfSelect.value;
    this._saveConfig();
    this._reload();
  }

  _reload() {
    // Unsubscribe old feed
    if (this._tickCb) {
      removeTickListener(this._prevSymbol, this._prevSource, this._tickCb);
    }
    if (this._prevSource === "yfinance") {
      socket.emit("unsubscribe_yf", { symbol: this._prevSymbol });
    }
    this.candles = [];
    this._loadData();
    this._subscribeToFeed();
  }

  _toggleChartType() {
    this.chartType = this.chartType === "candlestick" ? "line" : "candlestick";
    lsSet(`chartType_${this.id}`, this.chartType);
    this.els.chartTypeBtn.textContent = this.chartType === "candlestick" ? "🕯" : "〰";
    this._createMainSeries();
    if (this.candles.length) { this._renderCandles(); this._renderIndicators(); }
  }

  _toggleIndicator(key, btn) {
    this.indicators[key] = !this.indicators[key];
    btn.classList.toggle("active", this.indicators[key]);
    lsSet(`ind_${this.id}`, this.indicators);
    this._applySubPanelVisibility();
    if (this.candles.length) { this._renderIndicators(); if (this.indicators.volume) this._renderCandles(); }
  }

  _applySubPanelVisibility() {
    this.els.rsiPanel.style.display  = this.indicators.rsi  ? "" : "none";
    this.els.macdPanel.style.display = this.indicators.macd ? "" : "none";
  }

  // ----------------------------------------------------------
  // Alert
  // ----------------------------------------------------------
  _checkAlert(price) {
    if (!this.alert || !this.alert.active) return;
    const { target, lastAbove } = this.alert;
    const nowAbove = price >= target;
    if (lastAbove !== undefined && nowAbove !== lastAbove) {
      this._fireAlert(price, target, nowAbove ? "crossed above" : "crossed below");
    }
    this.alert.lastAbove = nowAbove;
    lsSet(`alert_${this.id}`, this.alert);
  }

  _fireAlert(price, target, dir) {
    const msg = `${this.config.symbol} ${dir} ${formatPrice(target)} (now ${formatPrice(price)})`;
    log("warn", `ALERT: ${msg}`);
    if (Notification.permission === "granted") {
      new Notification("Price Alert", { body: msg, icon: "" });
    } else if (Notification.permission !== "denied") {
      Notification.requestPermission().then(p => {
        if (p === "granted") new Notification("Price Alert", { body: msg });
      });
    }
  }

  setAlert(price) {
    this.alert = { target: price, active: true, lastAbove: this.lastPrice >= price };
    lsSet(`alert_${this.id}`, this.alert);
    this._updateAlertIcon();
  }

  clearAlert() {
    this.alert = null;
    lsSet(`alert_${this.id}`, null);
    this._updateAlertIcon();
  }

  _updateAlertIcon() {
    this.els.alertBtn.classList.toggle("alert-active", !!(this.alert?.active));
  }

  // ----------------------------------------------------------
  // Crosshair sync (subscribe to this pane's crosshair move)
  // ----------------------------------------------------------
  _syncCrosshair() {
    this.mainChart.subscribeCrosshairMove(param => {
      if (!param.time) return;
      // Broadcast to other panes
      dashboard.panes.forEach(p => {
        if (p !== this && p.mainChart) {
          try { p.mainChart.setCrosshairPosition(param.point?.x ?? 0, param.point?.y ?? 0, p.candleSeries ?? p.lineSeries); }
          catch {}
        }
      });
    });
  }

  // ----------------------------------------------------------
  // Resize observer
  // ----------------------------------------------------------
  _observeResize() {
    const ro = new ResizeObserver(() => {
      const { width, height } = this.els.chartArea.getBoundingClientRect();
      if (width > 0 && height > 0) this.mainChart.resize(width, height);
      const rsiH = this.els.rsiPanel.getBoundingClientRect().height || 80;
      const macdH= this.els.macdPanel.getBoundingClientRect().height || 80;
      if (rsiH > 0)  this.rsiChart.resize(this.els.rsiPanel.getBoundingClientRect().width, rsiH);
      if (macdH > 0) this.macdChart.resize(this.els.macdPanel.getBoundingClientRect().width, macdH);
    });
    ro.observe(this.els.chartArea);
    ro.observe(this.els.rsiPanel);
    ro.observe(this.els.macdPanel);
  }

  // ----------------------------------------------------------
  // Helpers
  // ----------------------------------------------------------
  _showLoading(show) { this.els.loadDiv.classList.toggle("hidden", !show); }
  _showError(msg)    { this.els.errDiv.classList.remove("hidden"); this.els.errDiv.querySelector(".err-msg").textContent = msg; }
  _hideError()       { this.els.errDiv.classList.add("hidden"); }

  _saveConfig() {
    lsSet(`pane_${this.id}`, { source: this.config.source, symbol: this.config.symbol, tf: this.config.tf });
  }

  destroy() {
    if (this._tickCb) removeTickListener(this.config.symbol, this.config.source, this._tickCb);
    try { this.mainChart.remove(); this.rsiChart.remove(); this.macdChart.remove(); } catch {}
    clearTimeout(this.staleTimer);
  }
}

// ============================================================
// 7. Dashboard controller
// ============================================================

const dashboard = {
  panes: [],
  count: lsGet("chartCount", 4),

  init() {
    const sel = document.getElementById("chartCountSelect");
    sel.value = this.count;
    sel.onchange = () => { this.count = parseInt(sel.value); lsSet("chartCount", this.count); this.rebuild(); };
    this.rebuild();
  },

  rebuild() {
    // Destroy existing panes
    this.panes.forEach(p => p.destroy());
    this.panes = [];

    const grid = document.getElementById("chartGrid");
    grid.innerHTML = "";
    grid.className = `chart-grid grid-${this.count}`;

    for (let i = 0; i < this.count; i++) {
      const saved  = lsGet(`pane_${i}`, null);
      const defCfg = DEFAULT_PANE_CONFIGS[i] || DEFAULT_PANE_CONFIGS[0];
      const cfg    = saved || defCfg;

      const cell = document.createElement("div");
      cell.className = "chart-pane";
      grid.appendChild(cell);

      const pane = new ChartPane(cell, cfg);
      pane.id = i;   // Stable IDs so localStorage keys are consistent
      this.panes.push(pane);
    }
  },
};

// ============================================================
// 8. Alert modal
// ============================================================

let _alertTargetPane = null;

function openAlertModal(pane) {
  _alertTargetPane = pane;
  const inp = document.getElementById("alertPriceInput");
  inp.value = pane.alert?.target || pane.lastPrice || "";
  document.getElementById("alertModal").classList.remove("hidden");
  inp.focus();

  // Request notification permission proactively
  if (Notification.permission === "default") Notification.requestPermission();
}

function closeAlertModal() {
  document.getElementById("alertModal").classList.add("hidden");
  _alertTargetPane = null;
}

document.getElementById("alertSaveBtn").onclick = () => {
  const val = parseFloat(document.getElementById("alertPriceInput").value);
  if (!isNaN(val) && val > 0 && _alertTargetPane) {
    _alertTargetPane.setAlert(val);
    log("info", `Alert set on ${_alertTargetPane.config.symbol} at ${val}`);
  }
  closeAlertModal();
};

document.addEventListener("keydown", e => { if (e.key === "Escape") { closeAlertModal(); exitFullscreen(); } });

// ============================================================
// 9. Fullscreen
// ============================================================

let _fullscreenPane = null;

function enterFullscreen(pane) {
  _fullscreenPane = pane;
  const overlay = document.getElementById("fullscreenOverlay");
  overlay.innerHTML = "";
  overlay.classList.remove("hidden");

  // Move pane DOM into overlay
  overlay.appendChild(pane.container);
  pane.container.style.flex = "1";
  pane.container.style.minHeight = "0";

  setTimeout(() => {
    const { width, height } = pane.els.chartArea.getBoundingClientRect();
    if (width > 0 && height > 0) pane.mainChart.resize(width, height);
    if (pane.indicators.rsi)  pane.rsiChart.resize(overlay.clientWidth,  80);
    if (pane.indicators.macd) pane.macdChart.resize(overlay.clientWidth, 80);
  }, 50);
}

function exitFullscreen() {
  if (!_fullscreenPane) return;
  const overlay = document.getElementById("fullscreenOverlay");
  const grid    = document.getElementById("chartGrid");
  const idx     = dashboard.panes.indexOf(_fullscreenPane);
  const cells   = grid.querySelectorAll(".chart-pane");

  // Restore pane to its original grid cell — if the cell exists, put it back;
  // otherwise just rebuild (handles edge case where count changed while fullscreen)
  if (cells[idx]) {
    grid.replaceChild(_fullscreenPane.container, cells[idx]);
  }
  _fullscreenPane.container.style.flex = "";
  _fullscreenPane.container.style.minHeight = "";
  overlay.classList.add("hidden");
  overlay.innerHTML = "";
  _fullscreenPane = null;
}

// ============================================================
// 10. Utility
// ============================================================

function formatPrice(p) {
  if (!p && p !== 0) return "—";
  if (p >= 1000) return p.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (p >= 1)    return p.toFixed(4);
  return p.toFixed(6);
}

// ============================================================
// Boot
// ============================================================

dashboard.init();
