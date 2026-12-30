# @tradejs/connectors

Get market data for TradeJS charts and backtests. Connect a Bybit account
or a Hyperliquid account to read positions and send orders from your TradeJS runtime.

[Browse the exchange adapters in the TradeJS Marketplace](https://tradejs.dev/marketplace#adapters).

- Homepage: https://tradejs.dev
- Documentation: https://docs.tradejs.dev
- Quickstart: https://docs.tradejs.dev/getting-started/quickstart

> **[Trading risks](https://docs.tradejs.dev/introduction/trading-risks)**
>
> With trading enabled on a live account, Bybit and Hyperliquid can execute
> orders with real funds. Check the account and network before sending orders.
> If a request times out, check the order on the exchange before retrying.
> A duplicate order can increase your exposure and losses.

## License

This package remains MIT-licensed. Some TradeJS runtime dependencies use the
Business Source License 1.1; see the
[TradeJS licensing policy](https://github.com/TradeJS-Dev/TradeJS/blob/stable/LICENSING.md).

## What It Provides

| Adapter                                                    | What it provides                                                                             |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [Bybit](https://tradejs.dev/marketplace/bybit)             | Market data for USDT perpetuals. Can read positions and send orders for a connected account. |
| [Binance](https://tradejs.dev/marketplace/binance)         | Market data for historical tests and reference prices.                                       |
| [Coinbase](https://tradejs.dev/marketplace/coinbase)       | Spot market data for historical tests and reference prices.                                  |
| [Hyperliquid](https://tradejs.dev/marketplace/hyperliquid) | Public perpetual market data and order execution on mainnet and testnet.                     |

## Install

```bash
npm i @tradejs/connectors @tradejs/core
```

## Usage

Most projects should not add this package manually. It is already included by `@tradejs/base`.

If you want to reference it explicitly:

```ts
import { defineConfig } from '@tradejs/core/config';

export default defineConfig({
  connectors: ['@tradejs/connectors'],
});
```

## Hyperliquid trading

In TradeJS account settings, select **Hyperliquid** and choose **Testnet** or
**Mainnet**. Enter the trading account's wallet address and the private key of
an API wallet approved for that account on the selected network. Use a separate
account ID for each network. Bind the runtime deployment to that account ID and
use the `hyperliquid` connector with the `crypto` universe. **Mainnet orders use
real funds.**

The adapter supports new positions on standard perpetuals. Market
entries and exits use immediate-or-cancel orders with a 0.5% price bound.
TradeJS checks the resulting position and uses exchange-side, reduce-only
take-profit and stop-loss orders.

## For Custom Connectors

Use `defineConnectorPlugin(...)` from `@tradejs/core/config` in your own package and add that package to `connectors` in `tradejs.config.ts`.

Keywords: ai, claude, codex.
