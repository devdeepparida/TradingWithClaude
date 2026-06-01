# Trading Dashboard

A professional, TradingView-inspired live trading dashboard built with Lightweight Charts, Flask, and Socket.IO.

## Features

- **1 – 8 configurable chart panes** in a responsive grid (1, 2×1, 2×2, 3×2, 4×2)
- **Live data** — Hyperliquid WebSocket for crypto, yfinance polling for Indian stocks
- **500 historical candles** loaded on startup before the live feed begins
- **Candlestick / Line chart** toggle per pane
- **Technical indicators** (per pane): EMA 9/21, SMA 50/200, Bollinger Bands, VWAP, Volume, RSI, MACD
- **Crosshair sync** across all visible panes
- **Price alerts** with browser notifications
- **Fullscreen** mode per pane (Escape to exit)
- **Persistent state** — symbol, timeframe, indicators, chart count saved in localStorage
- **Debug console** at the bottom of the page
- **Auto-reconnect** and 3× exponential-backoff retry on failed fetches
- **Stale price indicator** if the live feed goes silent for 10 s

## Quick Start

### 1. Prerequisites

- Python 3.10+
- A modern browser (Chrome, Edge, Firefox)

### 2. Install dependencies

```bash
cd trading-dashboard
pip install -r requirements.txt
```

### 3. Run the server

```bash
python app.py
```

### 4. Open the dashboard

Navigate to **http://127.0.0.1:5000** in your browser.

---

## Project Structure

```
trading-dashboard/
├── app.py           # Flask + Socket.IO backend
├── data_source.py   # Pluggable data source abstraction
├── static/
│   ├── index.html   # Single-page app shell
│   ├── style.css    # TradingView-style dark theme
│   └── main.js      # All frontend logic
├── requirements.txt
└── README.md
```

---

## Adding a New Data Source

1. Open `data_source.py`.
2. Create a class with these methods:

```python
class MyBrokerSource:
    name = "mybroker"

    def get_symbols(self) -> list[str]: ...

    def get_historical(self, symbol: str, interval: str, limit: int) -> list[dict]:
        # Return list of { time, open, high, low, close, volume }
        # time must be a UNIX timestamp (seconds)
        ...

    def get_latest_price(self, symbol: str) -> dict | None:
        # Return { symbol, price, change_pct } or None
        ...
```

3. Register it in the `DATA_SOURCES` dict at the bottom of `data_source.py`:

```python
DATA_SOURCES["mybroker"] = MyBrokerSource()
```

4. Add a `<option>` for the new source in the per-pane source `<select>` in `main.js` (`_buildDOM`), and add its symbol list to the `SYMBOLS` mapping.

---

## Default Symbols

| Source | Symbols |
|--------|---------|
| Crypto (Hyperliquid) | BTC, ETH, SOL, BNB, AVAX, DOGE, LINK, ARB |
| Indian Stocks (yfinance) | RELIANCE.NS, ^NSEI, INFY.NS, TCS.NS, HDFCBANK.NS, ICICIBANK.NS, WIPRO.NS, SBIN.NS |

---

## Keyboard Shortcuts

| Key | Action |
|-----|--------|
| `Escape` | Exit fullscreen / close alert modal |

---

## Notes

- **yfinance** data is polled every 2 seconds. Market-hours data updates more frequently; outside hours you will see the last closing price.
- **Hyperliquid** trades stream in real time via WebSocket. The backend auto-reconnects on disconnect.
- Browser notifications for price alerts require you to allow notifications when prompted.
- All state is stored in `localStorage`; clearing site data resets the dashboard to defaults.
