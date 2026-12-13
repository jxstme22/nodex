// Public display fields from verified TracePier runs on 12 December 2026. No account or receipt metadata.
export const sample = {
  "scout": {
    "playbook": {
      "id": "pb.solana.launch_triage"
    },
    "subject": {
      "network": "solana",
      "policy": {
        "maxAgeHours": 48,
        "minLiquidityUsd": 25000,
        "limit": 3,
        "enrich": true,
        "page": 1,
        "sort": "h24_tx_count_desc"
      }
    },
    "status": "complete",
    "riskLevel": "low",
    "generatedAt": "2026-12-12T01:08:19.154Z",
    "signals": [
      {
        "id": "shortlist",
        "severity": "info",
        "title": "3 pools screened: 2 low, 1 elevated, 0 unknown, 0 high risk."
      }
    ],
    "checks": [
      {
        "field": "mintAuthority",
        "values": {
          "solana": "revoked",
          "coingecko": "revoked"
        },
        "agree": true,
        "subject": "Hua2idSeCeFDRjergyvcpYB5ryx3P545gT4DWXbZQ6tH"
      },
      {
        "field": "freezeAuthority",
        "values": {
          "solana": "revoked",
          "coingecko": "revoked"
        },
        "agree": true,
        "subject": "Hua2idSeCeFDRjergyvcpYB5ryx3P545gT4DWXbZQ6tH"
      },
      {
        "field": "mintAuthority",
        "values": {
          "solana": "revoked",
          "coingecko": "revoked"
        },
        "agree": true,
        "subject": "rqgDwbp1yoipKSekUqxYupe7XFLTZkRwRUXwJoSpump"
      },
      {
        "field": "freezeAuthority",
        "values": {
          "solana": "revoked",
          "coingecko": "revoked"
        },
        "agree": true,
        "subject": "rqgDwbp1yoipKSekUqxYupe7XFLTZkRwRUXwJoSpump"
      },
      {
        "field": "mintAuthority",
        "values": {
          "solana": "revoked",
          "coingecko": "revoked"
        },
        "agree": true,
        "subject": "8hC8vETj3Di9JsiFXh3vzCpyUfRYTeL9cEA79UrdQ2oJ"
      },
      {
        "field": "freezeAuthority",
        "values": {
          "solana": "revoked",
          "coingecko": "revoked"
        },
        "agree": true,
        "subject": "8hC8vETj3Di9JsiFXh3vzCpyUfRYTeL9cEA79UrdQ2oJ"
      }
    ],
    "summary": {
      "scannedPoolCount": 20,
      "shortlist": [
        {
          "baseToken": {
            "address": "Hua2idSeCeFDRjergyvcpYB5ryx3P545gT4DWXbZQ6tH",
            "symbol": "TOWN"
          },
          "poolAddress": "Gz3BB2mXZnLnQMxKRWj6eUYi9EyY8NyYEf8Fx5dGSe4B",
          "ageHours": 25.16,
          "liquidityUsd": 52927.3379,
          "riskLevel": "low",
          "signals": [],
          "volume24hUsd": 9608327.35227326
        },
        {
          "baseToken": {
            "address": "rqgDwbp1yoipKSekUqxYupe7XFLTZkRwRUXwJoSpump",
            "symbol": "NBR"
          },
          "poolAddress": "BRYMedvYCpZtps3xdzrU3dWsi37eTZeqw6bZkAWvGNWU",
          "ageHours": 19.53,
          "liquidityUsd": 657739.5402,
          "riskLevel": "low",
          "signals": [],
          "volume24hUsd": 335084.796039545
        },
        {
          "baseToken": {
            "address": "8hC8vETj3Di9JsiFXh3vzCpyUfRYTeL9cEA79UrdQ2oJ",
            "symbol": "TENEO"
          },
          "poolAddress": "H5kb9njWZ1YzqgTm1rUcB8eue1BgPpAeBgHFjpvEbZLH",
          "ageHours": 13.38,
          "liquidityUsd": 46847.8199,
          "riskLevel": "elevated",
          "signals": [
            {
              "id": "top10_holder_concentration",
              "severity": "warning",
              "title": "Top 10 holders hold 55.3843% of reported supply."
            },
            {
              "id": "liquidity",
              "severity": "warning",
              "title": "Pool liquidity is 46848 USD."
            }
          ],
          "volume24hUsd": 5049552.21604502
        }
      ]
    }
  },
  "TOWN": {
    "playbook": {
      "id": "pb.solana.exit_check"
    },
    "subject": {
      "network": "solana",
      "tokenAddress": "Hua2idSeCeFDRjergyvcpYB5ryx3P545gT4DWXbZQ6tH",
      "exitTo": "USDC",
      "sizeUsd": 1000
    },
    "status": "complete",
    "riskLevel": "elevated",
    "generatedAt": "2026-12-12T01:08:30.484Z",
    "signals": [
      {
        "id": "exit_cost",
        "severity": "warning",
        "title": "Selling 1000 USD returns 953.67 USD, 463.3 bps below the listed price."
      },
      {
        "id": "size_slippage",
        "severity": "warning",
        "title": "Your size gets 358.2 bps less per token than a small sale, which is the price impact of your size."
      },
      {
        "id": "exit_route",
        "severity": "ok",
        "title": "Jupiter routes the sale through 2 hops into USDC."
      },
      {
        "id": "freeze_authority",
        "severity": "ok",
        "title": "Freeze authority is revoked."
      }
    ],
    "checks": [
      {
        "field": "priceUsd",
        "agree": true,
        "values": {
          "jupiter": null,
          "coingecko": 0.0000033530477151446185,
          "executable": 0.0000033165
        }
      }
    ],
    "summary": {
      "position": {
        "tokens": 298236137.673594,
        "notionalUsd": 1000
      },
      "exit": {
        "receivedUsd": 953.67,
        "rateUsd": 0.0000031977,
        "costBps": 463.3,
        "sizeSlippageBps": 358.2,
        "route": [
          "Pump.fun Amm",
          "BisonFi"
        ],
        "minimumReceivedRaw": "944289123"
      },
      "lastTradeAt": null
    }
  },
  "NBR": {
    "playbook": {
      "id": "pb.solana.exit_check"
    },
    "subject": {
      "network": "solana",
      "tokenAddress": "rqgDwbp1yoipKSekUqxYupe7XFLTZkRwRUXwJoSpump",
      "exitTo": "USDC",
      "sizeUsd": 1000
    },
    "status": "complete",
    "riskLevel": "low",
    "generatedAt": "2026-12-12T01:08:31.371Z",
    "signals": [
      {
        "id": "exit_route",
        "severity": "ok",
        "title": "Jupiter routes the sale through 4 hops into USDC."
      },
      {
        "id": "exit_cost",
        "severity": "ok",
        "title": "Selling 1000 USD returns 991.79 USD, 82.1 bps below the listed price."
      },
      {
        "id": "size_slippage",
        "severity": "ok",
        "title": "Your size gets 30.1 bps less per token than a small sale, which is the price impact of your size."
      },
      {
        "id": "size_vs_liquidity",
        "severity": "ok",
        "title": "Your position is 0.31% of the 327539 USD liquidity Jupiter reports."
      },
      {
        "id": "freeze_authority",
        "severity": "ok",
        "title": "Freeze authority is revoked."
      }
    ],
    "checks": [
      {
        "field": "priceUsd",
        "agree": true,
        "values": {
          "jupiter": 0.10648407366079048,
          "coingecko": 0.10665700014847827,
          "executable": 0.1059289086
        }
      }
    ],
    "summary": {
      "position": {
        "tokens": 9391.075732,
        "notionalUsd": 1000
      },
      "exit": {
        "receivedUsd": 991.79,
        "rateUsd": 0.1056097159,
        "costBps": 82.1,
        "sizeSlippageBps": 30.1,
        "route": [
          "Pump.fun Amm",
          "BisonFi",
          "BisonFi",
          "Deriverse"
        ],
        "minimumReceivedRaw": "982032228"
      },
      "lastTradeAt": null
    }
  },
  "safety-TOWN": {
    "playbook": {
      "id": "pb.solana.token_safety"
    },
    "subject": {
      "network": "solana",
      "tokenAddress": "Hua2idSeCeFDRjergyvcpYB5ryx3P545gT4DWXbZQ6tH"
    },
    "status": "complete",
    "riskLevel": "high",
    "generatedAt": "2026-12-12T01:10:37.353Z",
    "signals": [
      {
        "id": "jupiter_suspicious",
        "severity": "critical",
        "title": "Jupiter flags this token as suspicious."
      },
      {
        "id": "organic_activity",
        "severity": "warning",
        "title": "Jupiter rates organic trading activity low (0/100)."
      },
      {
        "id": "honeypot",
        "severity": "unknown",
        "title": "Honeypot status is unavailable. Missing data is not a clean result."
      },
      {
        "id": "geckoterminal_verified",
        "severity": "info",
        "title": "GeckoTerminal does not mark this token as verified."
      },
      {
        "id": "lp_lock",
        "severity": "info",
        "title": "No Raydium or Meteora DAMM v2 pool with meaningful liquidity was found, so LP lock was not checked. Other venues are not covered."
      },
      {
        "id": "mint_authority",
        "severity": "ok",
        "title": "Mint authority is revoked on-chain."
      },
      {
        "id": "freeze_authority",
        "severity": "ok",
        "title": "Freeze authority is revoked on-chain."
      },
      {
        "id": "top10_holder_concentration",
        "severity": "ok",
        "title": "Top 10 holders hold this share of reported supply (pool vaults and exchanges included): 46.3194%."
      },
      {
        "id": "developer_holding",
        "severity": "ok",
        "title": "Developer-reported holding: 0.12%."
      },
      {
        "id": "liquidity",
        "severity": "ok",
        "title": "Liquidity across the top pools: 52688.77 USD."
      }
    ],
    "checks": [
      {
        "field": "mintAuthority",
        "agree": true
      },
      {
        "field": "freezeAuthority",
        "agree": true
      },
      {
        "field": "liquidityUsd",
        "agree": false
      },
      {
        "field": "top10HolderPct",
        "agree": true
      }
    ],
    "summary": {
      "token": {
        "symbol": "TOWN"
      }
    }
  },
  "safety-NBR": {
    "playbook": {
      "id": "pb.solana.token_safety"
    },
    "subject": {
      "network": "solana",
      "tokenAddress": "rqgDwbp1yoipKSekUqxYupe7XFLTZkRwRUXwJoSpump"
    },
    "status": "complete",
    "riskLevel": "elevated",
    "generatedAt": "2026-12-12T01:10:36.484Z",
    "signals": [
      {
        "id": "organic_activity",
        "severity": "warning",
        "title": "Jupiter rates organic trading activity low (0/100)."
      },
      {
        "id": "new_market",
        "severity": "warning",
        "title": "The oldest observed pool is 19.57 hours old.",
        "value": 19.57
      },
      {
        "id": "honeypot",
        "severity": "unknown",
        "title": "Honeypot status is unavailable. Missing data is not a clean result."
      },
      {
        "id": "token_2022",
        "severity": "info",
        "title": "Token-2022 mint with 2 extensions, inspected below."
      },
      {
        "id": "geckoterminal_verified",
        "severity": "info",
        "title": "GeckoTerminal does not mark this token as verified."
      },
      {
        "id": "lp_lock",
        "severity": "info",
        "title": "No Raydium or Meteora DAMM v2 pool with meaningful liquidity was found, so LP lock was not checked. Other venues are not covered."
      },
      {
        "id": "mint_authority",
        "severity": "ok",
        "title": "Mint authority is revoked on-chain."
      },
      {
        "id": "freeze_authority",
        "severity": "ok",
        "title": "Freeze authority is revoked on-chain."
      },
      {
        "id": "top10_holder_concentration",
        "severity": "ok",
        "title": "Top 10 holders hold this share of reported supply (pool vaults and exchanges included): 9.77%."
      },
      {
        "id": "developer_holding",
        "severity": "ok",
        "title": "Developer-reported holding: 0%."
      },
      {
        "id": "liquidity",
        "severity": "ok",
        "title": "Liquidity across the top pools: 657802.39 USD."
      }
    ],
    "checks": [
      {
        "field": "mintAuthority",
        "agree": true
      },
      {
        "field": "freezeAuthority",
        "agree": true
      },
      {
        "field": "liquidityUsd",
        "agree": false
      },
      {
        "field": "top10HolderPct",
        "agree": true
      }
    ],
    "summary": {
      "token": {
        "symbol": "NBR"
      }
    }
  },
  "pool": {
    "playbook": {
      "id": "pb.solana.pool_move_explain"
    },
    "subject": {
      "network": "solana",
      "poolAddress": "Gz3BB2mXZnLnQMxKRWj6eUYi9EyY8NyYEf8Fx5dGSe4B",
      "before": "2026-12-12T01:11:33.930Z",
      "lookbackHours": 1
    },
    "status": "partial",
    "riskLevel": "low",
    "generatedAt": "2026-12-12T01:11:34.718Z",
    "signals": [
      {
        "id": "price_move",
        "severity": "info",
        "title": "The price moved -0.81% from 0.0000033140235022400554 to 0.0000032872204688854728 USD in the window."
      },
      {
        "id": "trade_flow",
        "severity": "info",
        "title": "26 buys (1238.96 USD) and 22 sells (1193.13 USD) in a sample of 48 trades: net buying."
      },
      {
        "id": "largest_trade_share",
        "severity": "info",
        "title": "The largest trade was 65.07 USD, 2.68% of observed volume."
      },
      {
        "id": "onchain_confirmation",
        "severity": "info",
        "title": "Solana RPC confirms 8 of 8 sampled transactions as finalized.",
        "value": {
          "sampled": 8,
          "finalized": 8,
          "failed": 0
        }
      },
      {
        "id": "evidence",
        "severity": "ok",
        "title": "1 of 1 closed hourly candles were observed."
      },
      {
        "id": "liquidity_change",
        "severity": "ok",
        "title": "0 liquidity events: 0 USD added and 0 USD removed (0% of the reserve)."
      }
    ],
    "checks": [
      {
        "field": "sampledTransactions",
        "agree": true
      },
      {
        "field": "baseTokenPriceUsd",
        "agree": null
      }
    ],
    "summary": {
      "trades": {
        "trades": 48,
        "complete": false
      },
      "window": {
        "requestedBefore": "2026-12-12T01:11:33.930Z",
        "startInclusive": "2026-12-12T00:00:00.000Z",
        "endExclusive": "2026-12-12T01:00:00.000Z"
      }
    }
  },
  "tenth": {
    "playbook": {
      "id": "pb.solana.exit_check"
    },
    "subject": {
      "network": "solana",
      "tokenAddress": "Hua2idSeCeFDRjergyvcpYB5ryx3P545gT4DWXbZQ6tH",
      "exitTo": "USDC",
      "amount": 29823613.76736
    },
    "status": "complete",
    "riskLevel": "low",
    "generatedAt": "2026-12-12T01:08:57.914Z",
    "signals": [
      {
        "id": "exit_route",
        "severity": "ok",
        "title": "Jupiter routes the sale through 3 hops into USDC."
      },
      {
        "id": "exit_cost",
        "severity": "ok",
        "title": "Selling 99.31 USD returns 98.52 USD, 79.5 bps below the listed price."
      },
      {
        "id": "size_slippage",
        "severity": "ok",
        "title": "Your size gets 35.5 bps less per token than a small sale, which is the price impact of your size."
      },
      {
        "id": "freeze_authority",
        "severity": "ok",
        "title": "Freeze authority is revoked."
      }
    ],
    "checks": [
      {
        "field": "priceUsd",
        "agree": true,
        "values": {
          "jupiter": null,
          "coingecko": 0.0000033299378039814656,
          "executable": 0.0000033152
        }
      }
    ],
    "summary": {
      "position": {
        "tokens": 29823613.76736,
        "notionalUsd": 99.31
      },
      "exit": {
        "receivedUsd": 98.52,
        "rateUsd": 0.0000033035,
        "costBps": 79.5,
        "sizeSlippageBps": 35.5,
        "route": [
          "Pump.fun Amm",
          "BisonFi",
          "Deriverse"
        ],
        "minimumReceivedRaw": "97552248"
      },
      "lastTradeAt": null
    }
  },
  "repeat": {
    "playbook": {
      "id": "pb.solana.exit_check"
    },
    "subject": {
      "network": "solana",
      "tokenAddress": "Hua2idSeCeFDRjergyvcpYB5ryx3P545gT4DWXbZQ6tH",
      "exitTo": "USDC",
      "amount": 298236137.67359
    },
    "status": "complete",
    "riskLevel": "elevated",
    "generatedAt": "2026-12-12T01:08:58.866Z",
    "signals": [
      {
        "id": "exit_cost",
        "severity": "warning",
        "title": "Selling 998.06 USD returns 953.1 USD, 450.4 bps below the listed price."
      },
      {
        "id": "size_slippage",
        "severity": "warning",
        "title": "Your size gets 358.1 bps less per token than a small sale, which is the price impact of your size."
      },
      {
        "id": "exit_route",
        "severity": "ok",
        "title": "Jupiter routes the sale through 2 hops into USDC."
      },
      {
        "id": "freeze_authority",
        "severity": "ok",
        "title": "Freeze authority is revoked."
      }
    ],
    "checks": [
      {
        "field": "priceUsd",
        "agree": true,
        "values": {
          "jupiter": null,
          "coingecko": 0.0000033465305083937706,
          "executable": 0.0000033145
        }
      }
    ],
    "summary": {
      "position": {
        "tokens": 298236137.67359,
        "notionalUsd": 998.06
      },
      "exit": {
        "receivedUsd": 953.1,
        "rateUsd": 0.0000031958,
        "costBps": 450.4,
        "sizeSlippageBps": 358.1,
        "route": [
          "Pump.fun Amm",
          "BisonFi"
        ],
        "minimumReceivedRaw": "943725921"
      },
      "lastTradeAt": null
    }
  },
  "follow": {
    "subject": {
      "network": "solana",
      "tokenAddress": "rqgDwbp1yoipKSekUqxYupe7XFLTZkRwRUXwJoSpump"
    },
    "generatedAt": "2026-12-12T01:32:25.071Z",
    "signals": [
      {
        "id": "organic_activity",
        "value": 0,
        "severity": "warning"
      },
      {
        "id": "new_market",
        "value": 19.93,
        "severity": "warning"
      }
    ],
    "playbook": {
      "id": "pb.solana.token_safety"
    }
  }
};
