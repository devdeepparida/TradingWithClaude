"""
app.py — Flask backend for the Trading Dashboard.

Responsibilities:
  1. Serve static files (index.html, CSS, JS)
  2. REST endpoint  GET /api/history   — historical OHLCV candles
  3. REST endpoint  GET /api/symbols   — symbol list per data source
  4. REST endpoint  GET /api/price     — latest snapshot price
  5. SocketIO relay — proxy Hyperliquid WebSocket ticks to browser clients
  6. SocketIO relay — poll yfinance every second and broadcast updates

Run:
    python app.py
"""

import threading
import time
import json
import logging
import websocket
from flask import Flask, request, jsonify, send_from_directory
from flask_cors import CORS
from flask_socketio import SocketIO, emit

from data_source import get_source, DATA_SOURCES

# ---------------------------------------------------------------------------
# App setup
# ---------------------------------------------------------------------------

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
logger = logging.getLogger(__name__)

app = Flask(__name__, static_folder="static", static_url_path="")
CORS(app)
socketio = SocketIO(app, cors_allowed_origins="*", async_mode="threading", logger=False, engineio_logger=False)

# ---------------------------------------------------------------------------
# REST endpoints
# ---------------------------------------------------------------------------

@app.route("/")
def index():
    return send_from_directory("static", "index.html")


@app.route("/api/history")
def api_history():
    """
    GET /api/history?symbol=BTC&interval=1h&limit=500&source=hyperliquid

    Returns a JSON list of OHLCV candle objects:
      [{ time, open, high, low, close, volume }, ...]
    """
    symbol   = request.args.get("symbol", "BTC")
    interval = request.args.get("interval", "1D")
    limit    = int(request.args.get("limit", 500))
    source   = request.args.get("source", "hyperliquid")

    ds = get_source(source)
    candles = ds.get_historical(symbol, interval, limit)
    return jsonify({"candles": candles, "symbol": symbol, "interval": interval})


@app.route("/api/symbols")
def api_symbols():
    """
    GET /api/symbols?source=yfinance

    Returns the symbol list for the requested data source.
    """
    source = request.args.get("source", "hyperliquid")
    ds = get_source(source)
    return jsonify({"symbols": ds.get_symbols(), "source": source})


@app.route("/api/price")
def api_price():
    """
    GET /api/price?symbol=RELIANCE.NS&source=yfinance

    Returns the latest snapshot price and % change.
    """
    symbol = request.args.get("symbol", "BTC")
    source = request.args.get("source", "hyperliquid")
    ds = get_source(source)
    data = ds.get_latest_price(symbol)
    if data is None:
        return jsonify({"error": "Price unavailable"}), 503
    return jsonify(data)


@app.route("/api/sources")
def api_sources():
    """Return the list of registered data source names."""
    return jsonify({"sources": list(DATA_SOURCES.keys())})


# ---------------------------------------------------------------------------
# Hyperliquid WebSocket relay
# ---------------------------------------------------------------------------
# Connects to wss://api.hyperliquid.xyz/ws, subscribes to all tickers,
# and re-emits ticks to connected browser clients via SocketIO.

_hl_ws = None
_hl_subscriptions: set[str] = set()   # symbols currently subscribed
_hl_lock = threading.Lock()


def _hl_on_message(ws, message):
    try:
        data = json.loads(message)
        channel = data.get("channel", "")
        if channel == "trades":
            payload = data.get("data", [])
            for trade in payload:
                coin = trade.get("coin", "")
                price = float(trade.get("px", 0))
                size  = float(trade.get("sz", 0))
                ts    = int(trade.get("time", time.time() * 1000)) // 1000
                socketio.emit("hl_tick", {
                    "symbol": coin,
                    "price":  price,
                    "size":   size,
                    "time":   ts,
                })
    except Exception as exc:
        logger.debug("HL WS parse error: %s", exc)


def _hl_on_error(ws, error):
    logger.warning("Hyperliquid WS error: %s", error)
    socketio.emit("hl_status", {"connected": False})


def _hl_on_close(ws, close_status_code, close_msg):
    logger.info("Hyperliquid WS closed — will reconnect in 5s")
    socketio.emit("hl_status", {"connected": False})
    time.sleep(5)
    _start_hl_ws()


def _hl_on_open(ws):
    logger.info("Hyperliquid WS connected")
    socketio.emit("hl_status", {"connected": True})
    # Subscribe to all known crypto symbols
    with _hl_lock:
        for coin in list(_hl_subscriptions):
            _hl_send_subscribe(ws, coin)


def _hl_send_subscribe(ws, coin: str):
    try:
        ws.send(json.dumps({
            "method": "subscribe",
            "subscription": {"type": "trades", "coin": coin},
        }))
    except Exception as exc:
        logger.debug("HL subscribe error: %s", exc)


def _start_hl_ws():
    global _hl_ws
    _hl_ws = websocket.WebSocketApp(
        "wss://api.hyperliquid.xyz/ws",
        on_open=_hl_on_open,
        on_message=_hl_on_message,
        on_error=_hl_on_error,
        on_close=_hl_on_close,
    )
    t = threading.Thread(target=_hl_ws.run_forever, kwargs={"ping_interval": 20}, daemon=True)
    t.start()


@socketio.on("subscribe_hl")
def handle_hl_subscribe(data):
    """Browser asks to subscribe to a Hyperliquid symbol (e.g. BTC)."""
    coin = data.get("symbol", "").upper()
    if not coin:
        return
    with _hl_lock:
        _hl_subscriptions.add(coin)
    if _hl_ws and _hl_ws.sock and _hl_ws.sock.connected:
        _hl_send_subscribe(_hl_ws, coin)


# ---------------------------------------------------------------------------
# yFinance polling relay (Indian stocks / any yfinance symbol)
# ---------------------------------------------------------------------------
# Polls subscribed symbols every 2 seconds and emits price updates.

_yf_subscriptions: dict[str, float] = {}   # symbol -> last_price
_yf_lock = threading.Lock()
_yf_running = False


def _yf_poll_loop():
    """Background thread: poll subscribed yfinance symbols and emit ticks."""
    while True:
        with _yf_lock:
            symbols = list(_yf_subscriptions.keys())
        for symbol in symbols:
            try:
                ds = get_source("yfinance")
                info = ds.get_latest_price(symbol)
                if info:
                    socketio.emit("yf_tick", info)
                    with _yf_lock:
                        _yf_subscriptions[symbol] = info["price"]
            except Exception as exc:
                logger.debug("yfinance poll error for %s: %s", symbol, exc)
        time.sleep(2)


@socketio.on("subscribe_yf")
def handle_yf_subscribe(data):
    """Browser asks to subscribe to a yfinance symbol."""
    symbol = data.get("symbol", "")
    if not symbol:
        return
    with _yf_lock:
        _yf_subscriptions[symbol] = 0.0
    # Start polling thread on first subscription
    global _yf_running
    if not _yf_running:
        _yf_running = True
        t = threading.Thread(target=_yf_poll_loop, daemon=True)
        t.start()


@socketio.on("unsubscribe_yf")
def handle_yf_unsubscribe(data):
    symbol = data.get("symbol", "")
    with _yf_lock:
        _yf_subscriptions.pop(symbol, None)


# ---------------------------------------------------------------------------
# SocketIO lifecycle
# ---------------------------------------------------------------------------

@socketio.on("connect")
def handle_connect():
    logger.info("Browser client connected: %s", request.sid)
    # Immediately report Hyperliquid connection status
    emit("hl_status", {"connected": bool(_hl_ws and _hl_ws.sock and _hl_ws.sock.connected)})


@socketio.on("disconnect")
def handle_disconnect():
    logger.info("Browser client disconnected: %s", request.sid)


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    logger.info("Starting Hyperliquid WebSocket relay…")
    # Pre-subscribe default crypto symbols
    for coin in ["BTC", "ETH", "SOL", "BNB"]:
        _hl_subscriptions.add(coin)
    _start_hl_ws()

    logger.info("Flask-SocketIO server starting on http://127.0.0.1:5000")
    socketio.run(app, host="0.0.0.0", port=5000, debug=False)
