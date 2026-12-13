# Show a TracePier Playbook result

Show a card in the same turn after each TracePier Playbook has a settled result. Respect a request for text or JSON. Present the run you already have. Fetch it by run ID if you need the full response again. Rendering or opening a card never requires a new run.

1. **MCP Apps host.** Let the client render the app advertised by the invoked MCP tool in `_meta.ui.resourceUri`. This applies to `run_playbook`, `run_quoted_tool`, `guard_action`, and `get_run_receipt`. The host reads the resource and passes the existing call result to the view. Show a short accompanying answer when useful.
2. **Host with its own inline widgets.** If the tool runs through a custom connector or shell command, or the client can't mount MCP Apps, use the host's built-in interactive widget feature when available. In Muse, use its own inline HTML widget and the saved connector result. Emit the widget into the conversation in the same turn, then give a short conclusion. For other hosts, use their supported widget surface. Keep the widget self-contained, with only the facts it displays. Never embed credentials, an entire authenticated response, a raw transaction, or unrelated workspace data.
3. **Text or terminal host.** Give a short conclusion and a **View chart** or **View run card** link to `https://tracepier.fun/dashboard#usage/<run.id>`. This opens the existing run after TracePier sign-in. The ID belongs in the fragment. Keep the API key out of the link and do not publish private run results to build a preview.

Build a card from `run.result.data`, `run.status`, and `run.billing.chargedMicros`. Show the Playbook name, subject, decision or risk where applicable, and the key facts below. Include material warnings, disagreed checks, missing sources, the actual charge, and whether a receipt is signed. If a run has limited evidence, show that status. If an error prevents a result, show the error and any available receipt link.

For a host-rendered widget, use a light surface, put the answer and key figures first, and group supporting checks and sources under **Details and sources**. Use a plus or minus for the disclosure. Keep material warnings visible. Compact tiny prices for display when there are three or more zeros after the decimal and before the first significant digit. Keep the first zero visible and show the number of remaining zeros as a subscript, for example `$0.0₂3` for `$0.0003`. Make the full decimal available in the accessible value and on hover or tap. Use the original numbers for charts and comparisons.

<!-- beta-desks -->## Continue from a card

- **Trenching Terminal.** Start with Launch Triage or Find a Second Wave. Let the user pick a mint before checking holders, safety, sale sizes or a chart. Keep exclusions and missing evidence visible.
- **Meteora LP Workbench.** Start with Find Fee-Paying Pools. Carry the chosen pool into Compare Ranges or Trade, LP or Pass? Show the budget, range, price move and costs used for each result. Editing the inputs does not change a saved receipt.

When the host advertises `hostCapabilities.serverTools`, a user can start a supported follow-up through the host's `tools/call` bridge. Use `run_playbook` with the chosen inputs, `maxCostMicros: 0`, the original receipt's `expectedMode` (`test` or `live`) and a fresh idempotency key. Reuse that key for a retry of the same request. Keep credentials with the host. Never run a follow-up on open or turn a test result into a live request. Without tool access, offer the question to copy.

<!-- end-beta-desks -->| Playbook | Show first |
| --- | --- |
<!-- beta-desks -->| Check This Call | Mint match, launch state, buyer sample and sell quote |
| Find a Second Wave | Buys in each interval, new buyers, verified balances and exclusions, grouped by mint |
| Who’s Still In? | Wallet role, bought and sold units, current balance and missing reads |
| Price My Exit | Independent sale sizes, SOL quotes, minimums, impact, routes and times |
| Replay My Trade | Confirmed wallet change, fees, transfers and trade timeline |
| Find Fee-Paying Pools | Two-way activity, volume, active liquidity and exit result by pool |
| Compare Ranges | Down, flat and up values in SOL, range edges, inventory and costs |
| LP Session Replay | Opens, closes, reopens and funding assets |
| Reset or Wait? | Range status, swap costs and fee requirements to break even |
| Did Fees Beat Holding? | After-cost difference vs holding, or the missing data that prevents comparison |
| Can I Keep Up? | Open, missed and unknown entries at each delay |
| Trade, LP or Pass? | Identical SOL budget across scenarios before future fees |
| What Changed? | Baseline time, comparable fields and changes in coverage |
<!-- end-beta-desks -->| Token Safety Check | Token, risk, mint and freeze authority states, top 10 holder share, and `summary.market.priceUsd` when available |
| Batch Token Safety | Risk per token and the most important reason per row |
| Launch Triage | Ranked candidates with risk and activity |
| Pre-trade Check | Route, quoted value, price impact and received-token risks |
| Price Sanity Check | Prices by source, discrepancies and price freshness |
| Exit Check | Exit availability, estimated proceeds, cost and blockers |
| Agent Guard | Verdict and its reasons. A review calls for a human decision |
| Transaction Preflight | Simulation result, asset movements, permissions and fees |
| Transfer Preflight | Recipient checks, blockers and required fees or rent |
| Market Outlook | Asset, interval, decision, candlesticks and supported price levels |
| Pool Move Explainer | Price move, flow, notable trades and liquidity changes |
| Stablecoin Peg Health | Peg deviation, price agreement and available exit |
| Wallet Health | Balance for fees, risky approvals and reclaimable rent |
| Liquid Staking Health | Backing, observed price agreement and available exit |
| Yield Check | Yield, withdrawal capacity, risk and provider comparison |

## Market Outlook widget

Read `summary.chart.timeframe`, `summary.chart.candles`, and `summary.asOf` under `run.result.data`. The array contains observed closed CoinGecko candles in chronological order with `startAt`, `open`, `high`, `low`, and `close`. Plot a true time axis in UTC, preserve empty intervals, and label the source and USD units. Start on the latest observed candle. Provide hover or tap and Previous/Next controls that update the UTC timestamp and OHLC readout. Keep the controls local to the widget. Show levels only from the returned analysis or trading setup. When candles are missing, show the available outlook and its data limitation.

Include an **Expand chart** control that grows the chart in place and changes to **Collapse chart**. Keep the selected candle and the inspection controls working in both sizes.

For an existing Muse custom connector, persist these presentation defaults in its TracePier connector instructions. Keep authentication and tool commands as configured. The next plain Playbook request should produce its widget without a separate presentation request.
