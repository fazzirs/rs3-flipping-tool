# RS3 Flipping Tool

A single-file, live RuneScape 3 Grand Exchange flipping tracker. Open `index.html` in any browser and it pulls live prices, margins, volume, and buy limits straight from the official RuneScape Wiki prices API. No build step, no server, no account.

## Features

- **Live flip table** of every tradeable item: instabuy / instasell prices, margin, 2% GE tax, profit, ROI %, daily volume, buy limit, potential profit, and last-trade time. Refreshes every 6 seconds with a ring countdown.
- **Filters & presets** like rs3.exchange: List (Full Catalog / Favorites / Members / F2P), a search box, and number filters, plus curated presets (High Volume Profit, High Volume High ROI, Big Ticket, Big Ticket High ROI, F2P Items, Most Traded, High Alch Profit). Save your own presets too.
- **Full item page**: click any item for a dedicated view with big instabuy/instasell cards (each with its own last-traded time), full stats, a price + volume chart with 1W/1M/6M/1Y/All ranges, and related items.
- **My Trades journal**: log each flip (item, quantity, buy, sell) and track profit, ROI, total profit, best flip, and average ROI. Saved in your browser.
- **Favorites** (★) and everything persisted in `localStorage`.

## Data sources

All data comes from free, public APIs:

- Live prices, volume, buy limits, item mapping: [RuneScape Wiki real-time prices API](https://runescape.wiki/w/RuneScape:Real-time_Prices) (`prices.runescape.wiki`)
- Price history for the charts: Weird Gloop exchange API (`api.weirdgloop.org`)
- Item icons: RuneScape Wiki

RS3 charges a **2% seller tax** (items under 50gp and bonds exempt), which is deducted from every profit figure.

## Usage

Just open `index.html`. The first load needs an internet connection to fetch prices. For personal use.

## Disclaimer

Not affiliated with Jagex or rs3.exchange. RuneScape is a trademark of Jagex Ltd.
