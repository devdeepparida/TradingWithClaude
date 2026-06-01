"""
data_source.py — Pluggable data source abstraction.

To add a new broker/exchange, implement a class with:
  - get_historical(symbol, interval, limit) -> list[OHLCV]
  - get_symbols() -> list[str]
  - stream_subscribe(symbol, callback)   (optional, for WebSocket feeds)

Then register it in DATA_SOURCES below.
"""

import yfinance as yf
import pandas as pd
import numpy as np
from datetime import datetime, timedelta
import logging

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Timeframe mapping helpers
# ---------------------------------------------------------------------------

# Maps frontend timeframe labels -> yfinance interval strings
YFINANCE_INTERVAL_MAP = {
    "1m":  "1m",
    "5m":  "5m",
    "15m": "15m",
    "30m": "30m",
    "1h":  "60m",
    "4h":  "1h",   # yfinance has no 4h; we resample from 1h
    "1D":  "1d",
    "1W":  "1wk",
}

# How far back to fetch to get ~500 candles per timeframe
LOOKBACK_MAP = {
    "1m":  "1d",
    "5m":  "5d",
    "15m": "8d",
    "30m": "15d",
    "1h":  "30d",
    "4h":  "60d",
    "1D":  "2y",
    "1W":  "10y",
}


def _df_to_candles(df: pd.DataFrame) -> list[dict]:
    """Convert a yfinance OHLCV DataFrame to a list of OHLCV dicts."""
    candles = []
    for ts, row in df.iterrows():
        # Lightweight Charts expects UNIX timestamp (seconds)
        if hasattr(ts, "timestamp"):
            t = int(ts.timestamp())
        else:
            t = int(pd.Timestamp(ts).timestamp())
        o = round(float(row["Open"]), 4)
        h = round(float(row["High"]), 4)
        lo = round(float(row["Low"]), 4)
        c = round(float(row["Close"]), 4)
        v = float(row.get("Volume", 0) or 0)
        if np.isnan(o) or np.isnan(c):
            continue
        candles.append({"time": t, "open": o, "high": h, "low": lo, "close": c, "volume": v})
    return candles


# ---------------------------------------------------------------------------
# yFinance data source (Indian stocks + global equities)
# ---------------------------------------------------------------------------

class YFinanceSource:
    """Fetches OHLCV data from Yahoo Finance via the yfinance library."""

    name = "yfinance"

    # Default symbols for Indian equities
    DEFAULT_SYMBOLS = [
        "RELIANCE.NS", "^NSEI",      # Nifty 50
        "INFY.NS", "TCS.NS",
        "HDFCBANK.NS", "ICICIBANK.NS",
        "WIPRO.NS", "SBIN.NS",
        "TATAMOTORS.NS", "BAJFINANCE.NS",
    ]

    def get_symbols(self) -> list[str]:
        return self.DEFAULT_SYMBOLS

    def get_historical(self, symbol: str, interval: str = "1D", limit: int = 500) -> list[dict]:
        yf_interval = YFINANCE_INTERVAL_MAP.get(interval, "1d")
        period = LOOKBACK_MAP.get(interval, "1y")

        # For 4h, fetch 1h and resample
        resample_to_4h = (interval == "4h")
        if resample_to_4h:
            yf_interval = "1h"
            period = "60d"

        try:
            ticker = yf.Ticker(symbol)
            df = ticker.history(period=period, interval=yf_interval, auto_adjust=True)
            if df.empty:
                logger.warning("yfinance returned empty data for %s/%s", symbol, interval)
                return []

            if resample_to_4h:
                df = df.resample("4h").agg({
                    "Open": "first", "High": "max",
                    "Low": "min",   "Close": "last",
                    "Volume": "sum",
                }).dropna()

            df = df.tail(limit)
            return _df_to_candles(df)
        except Exception as exc:
            logger.error("yfinance fetch error for %s: %s", symbol, exc)
            return []

    def get_latest_price(self, symbol: str) -> dict | None:
        try:
            ticker = yf.Ticker(symbol)
            info = ticker.fast_info
            price = getattr(info, "last_price", None)
            prev  = getattr(info, "previous_close", None)
            if price is None:
                return None
            change_pct = round(((price - prev) / prev) * 100, 2) if prev else 0.0
            return {"symbol": symbol, "price": round(float(price), 4), "change_pct": change_pct}
        except Exception as exc:
            logger.error("yfinance price error for %s: %s", symbol, exc)
            return None


# ---------------------------------------------------------------------------
# Hyperliquid data source (crypto perpetuals)
# ---------------------------------------------------------------------------

class HyperliquidSource:
    """
    Fetches historical candle data from the Hyperliquid REST API.
    Live streaming is handled separately on the frontend via the Hyperliquid
    WebSocket (wss://api.hyperliquid.xyz/ws), relayed through the Flask-SocketIO
    proxy in app.py so browser clients don't need direct WS connections.
    """

    name = "hyperliquid"
    BASE_URL = "https://api.hyperliquid.xyz/info"

    DEFAULT_SYMBOLS = [
        "BTC", "ETH", "SOL", "BNB",
        "AVAX", "DOGE", "LINK", "ARB",
    ]

    # Maps frontend timeframes -> Hyperliquid interval strings
    HL_INTERVAL_MAP = {
        "1m":  "1m",
        "5m":  "5m",
        "15m": "15m",
        "30m": "30m",
        "1h":  "1h",
        "4h":  "4h",
        "1D":  "1d",
        "1W":  "1w",
    }

    def get_symbols(self) -> list[str]:
        return self.DEFAULT_SYMBOLS

    def get_historical(self, symbol: str, interval: str = "1D", limit: int = 500) -> list[dict]:
        import requests

        hl_interval = self.HL_INTERVAL_MAP.get(interval, "1d")

        # Calculate start time to get ~limit candles
        interval_minutes = {
            "1m": 1, "5m": 5, "15m": 15, "30m": 30,
            "1h": 60, "4h": 240, "1d": 1440, "1w": 10080,
        }
        mins = interval_minutes.get(hl_interval, 1440)
        start_ms = int((datetime.utcnow() - timedelta(minutes=mins * limit)).timestamp() * 1000)

        payload = {
            "type": "candleSnapshot",
            "req": {
                "coin": symbol,
                "interval": hl_interval,
                "startTime": start_ms,
            },
        }
        try:
            resp = requests.post(self.BASE_URL, json=payload, timeout=10)
            resp.raise_for_status()
            raw = resp.json()
            candles = []
            for c in raw[-limit:]:
                candles.append({
                    "time":   int(c["t"] // 1000),
                    "open":   float(c["o"]),
                    "high":   float(c["h"]),
                    "low":    float(c["l"]),
                    "close":  float(c["c"]),
                    "volume": float(c["v"]),
                })
            return candles
        except Exception as exc:
            logger.error("Hyperliquid fetch error for %s: %s", symbol, exc)
            return []

    def get_latest_price(self, symbol: str) -> dict | None:
        import requests
        try:
            resp = requests.post(
                self.BASE_URL,
                json={"type": "allMids"},
                timeout=5,
            )
            resp.raise_for_status()
            mids = resp.json()
            price = float(mids.get(symbol, 0))
            return {"symbol": symbol, "price": price, "change_pct": 0.0}
        except Exception as exc:
            logger.error("Hyperliquid price error for %s: %s", symbol, exc)
            return None


# ---------------------------------------------------------------------------
# ---- ADD NEW DATA SOURCES HERE ----
#
# Example Alpaca stub:
#
# class AlpacaSource:
#     name = "alpaca"
#     def get_symbols(self): ...
#     def get_historical(self, symbol, interval, limit): ...
#     def get_latest_price(self, symbol): ...
#
# Then add to DATA_SOURCES: "alpaca": AlpacaSource()
# ---------------------------------------------------------------------------

# Registry — keys match the `source` field sent by the frontend
DATA_SOURCES: dict[str, YFinanceSource | HyperliquidSource] = {
    "yfinance":    YFinanceSource(),
    "hyperliquid": HyperliquidSource(),
}


def get_source(name: str):
    """Return a registered data source by name, falling back to yfinance."""
    return DATA_SOURCES.get(name, DATA_SOURCES["yfinance"])
