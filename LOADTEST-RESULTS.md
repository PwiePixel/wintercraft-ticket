# Lasttest-Ergebnisse

## Lauf 1 – lokale Queue, simulierte Discord-Rate-Limits (realistischster Fall)

> Automatisch erzeugt mit `node scripts/loadtest.js --write LOADTEST-RESULTS.md` am 2026-11-01T14:20:17.699Z.
> Ohne Discord: Mock-API in eigenem Prozess, echte discord.js-REST-Schicht, signierte HTTP-Interactions.

**Umgebung:** Node v22.23.4, 4 Kerne (Intel(R) Xeon(R) Processor @ 2.10GHz), Queue-Treiber `local`,
`TICKET_CREATE_CONCURRENCY=4`, simulierte API-Latenz 80 ms ± 40 ms.

**Simulierte Rate-Limits (Annahmen, Discord veröffentlicht keine festen Werte):**
- `POST /guilds/:id/channels`: 10 Anfragen pro 10 s
- `POST /channels/:id/messages`: 5 Anfragen pro 5 s
- `PATCH /webhooks/:id/:token/messages/@original`: 5 Anfragen pro 2 s

### Durchsatz, Latenz, Fehler

| Szenario | Anfragen | Tickets | Duplikate verhindert | Fehler | Bestätigung ms (p50/p95/max) | Ende-zu-Ende ms (p50/p95/max) | Queue-Wartezeit ms (p50/p95/max) |
|---|---|---|---|---|---|---|---|
| 10 parallel | 10 | 10 | 0 | 0 (0 %) | 44 / 55 / 55 | 848 / 1388 / 1388 | 404 / 878 / 878 |
| 25 parallel | 25 | 25 | 0 | 0 (0 %) | 45 / 64 / 65 | 10866 / 21083 / 21183 | 1274 / 11470 / 20742 |
| 50 parallel | 50 | 50 | 0 | 0 (0 %) | 59 / 94 / 97 | 21417 / 42103 / 51447 | 20889 / 41579 / 41849 |
| 10 Nutzer × 3 Klicks | 30 | 10 | 20 | 0 (0 %) | 60 / 92 / 93 | 1172 / 1622 / 1622 | 386 / 1074 / 1074 |

### Datenbank-, REST- und Ressourcenlast (Bot-Prozess)

| Szenario | DB-Schreibvorgänge | DB-Mutationen | geschrieben KB | REST-Anfragen | HTTP 429 | RL-Wartevorgänge | CPU (1 Kern) | Peak-RSS MB | Event-Loop-Lag ms (p99/max) |
|---|---|---|---|---|---|---|---|---|---|
| 10 parallel | 26 | 150 | 352 | 50 | 0 | 0 | 19.6 % | 100 | 12.5 / 29.8 |
| 25 parallel | 71 | 375 | 3401 | 125 | 0 | 2 | 3.6 % | 91 | 11 / 18.4 |
| 50 parallel | 129 | 751 | 15125 | 251 | 0 | 5 | 3.4 % | 103 | 11.1 / 68.7 |
| 10 Nutzer × 3 Klicks | 33 | 150 | 4678 | 70 | 0 | 5 | 20.8 % | 104 | 11.8 / 19.8 |

Rohdaten (JSON):

```json
[
  {
    "name": "10 parallel",
    "requests": 10,
    "users": 10,
    "ticketsCreated": 10,
    "duplicatesPrevented": 0,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 10,
      "avg": 46,
      "p50": 44,
      "p95": 55,
      "max": 55
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 10,
      "avg": 933,
      "p50": 848,
      "p95": 1388,
      "max": 1388
    },
    "queueWaitMs": {
      "n": 10,
      "avg": 393,
      "p50": 404,
      "p95": 878,
      "max": 878
    },
    "wallMs": 1652,
    "db": {
      "writes": 26,
      "writtenKb": 352,
      "mutations": 150,
      "fileKb": 16
    },
    "rest": {
      "requests": 50,
      "responses429": 0,
      "rateLimitWaits": 0,
      "maxParallelAtApi": 7
    },
    "resources": {
      "cpuMs": 323,
      "cpuPercentOfOneCore": 19.6,
      "peakRssMb": 100,
      "eventLoopLagP99Ms": 12.5,
      "eventLoopLagMaxMs": 29.8
    }
  },
  {
    "name": "25 parallel",
    "requests": 25,
    "users": 25,
    "ticketsCreated": 25,
    "duplicatesPrevented": 0,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 25,
      "avg": 42,
      "p50": 45,
      "p95": 64,
      "max": 65
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 25,
      "avg": 9029,
      "p50": 10866,
      "p95": 21083,
      "max": 21183
    },
    "queueWaitMs": {
      "n": 25,
      "avg": 5603,
      "p50": 1274,
      "p95": 11470,
      "max": 20742
    },
    "wallMs": 21352,
    "db": {
      "writes": 71,
      "writtenKb": 3401,
      "mutations": 375,
      "fileKb": 54
    },
    "rest": {
      "requests": 125,
      "responses429": 0,
      "rateLimitWaits": 2,
      "maxParallelAtApi": 7
    },
    "resources": {
      "cpuMs": 759,
      "cpuPercentOfOneCore": 3.6,
      "peakRssMb": 91,
      "eventLoopLagP99Ms": 11,
      "eventLoopLagMaxMs": 18.4
    }
  },
  {
    "name": "50 parallel",
    "requests": 50,
    "users": 50,
    "ticketsCreated": 50,
    "duplicatesPrevented": 0,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 50,
      "avg": 61,
      "p50": 59,
      "p95": 94,
      "max": 97
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 50,
      "avg": 22153,
      "p50": 21417,
      "p95": 42103,
      "max": 51447
    },
    "queueWaitMs": {
      "n": 50,
      "avg": 18519,
      "p50": 20889,
      "p95": 41579,
      "max": 41849
    },
    "wallMs": 51685,
    "db": {
      "writes": 129,
      "writtenKb": 15125,
      "mutations": 751,
      "fileKb": 129
    },
    "rest": {
      "requests": 251,
      "responses429": 0,
      "rateLimitWaits": 5,
      "maxParallelAtApi": 7
    },
    "resources": {
      "cpuMs": 1735,
      "cpuPercentOfOneCore": 3.4,
      "peakRssMb": 103,
      "eventLoopLagP99Ms": 11.1,
      "eventLoopLagMaxMs": 68.7
    }
  },
  {
    "name": "10 Nutzer × 3 Klicks",
    "requests": 30,
    "users": 10,
    "ticketsCreated": 10,
    "duplicatesPrevented": 20,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 30,
      "avg": 61,
      "p50": 60,
      "p95": 92,
      "max": 93
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 10,
      "avg": 1063,
      "p50": 1172,
      "p95": 1622,
      "max": 1622
    },
    "queueWaitMs": {
      "n": 10,
      "avg": 417,
      "p50": 386,
      "p95": 1074,
      "max": 1074
    },
    "wallMs": 1730,
    "db": {
      "writes": 33,
      "writtenKb": 4678,
      "mutations": 150,
      "fileKb": 145
    },
    "rest": {
      "requests": 70,
      "responses429": 0,
      "rateLimitWaits": 5,
      "maxParallelAtApi": 22
    },
    "resources": {
      "cpuMs": 360,
      "cpuPercentOfOneCore": 20.8,
      "peakRssMb": 104,
      "eventLoopLagP99Ms": 11.8,
      "eventLoopLagMaxMs": 19.8
    }
  }
]
```


## Lauf 2 – lokale Queue, ohne Rate-Limits (reine Verarbeitungsleistung)

> Automatisch erzeugt mit `node scripts/loadtest.js --write LOADTEST-RESULTS.md` am 2026-11-01T14:20:33.059Z.
> Ohne Discord: Mock-API in eigenem Prozess, echte discord.js-REST-Schicht, signierte HTTP-Interactions.

**Umgebung:** Node v22.23.4, 4 Kerne (Intel(R) Xeon(R) Processor @ 2.10GHz), Queue-Treiber `local`,
`TICKET_CREATE_CONCURRENCY=4`, simulierte API-Latenz 80 ms ± 40 ms.

**Simulierte Rate-Limits (Annahmen, Discord veröffentlicht keine festen Werte):**
- keine

### Durchsatz, Latenz, Fehler

| Szenario | Anfragen | Tickets | Duplikate verhindert | Fehler | Bestätigung ms (p50/p95/max) | Ende-zu-Ende ms (p50/p95/max) | Queue-Wartezeit ms (p50/p95/max) |
|---|---|---|---|---|---|---|---|
| 10 parallel | 10 | 10 | 0 | 0 (0 %) | 41 / 51 / 51 | 867 / 1429 / 1429 | 440 / 953 / 953 |
| 25 parallel | 25 | 25 | 0 | 0 (0 %) | 35 / 50 / 51 | 1773 / 2960 / 3078 | 1269 / 2500 / 2606 |
| 50 parallel | 50 | 50 | 0 | 0 (0 %) | 55 / 95 / 97 | 3098 / 5598 / 5766 | 2511 / 5013 / 5266 |
| 10 Nutzer × 3 Klicks | 30 | 10 | 20 | 0 (0 %) | 50 / 75 / 77 | 839 / 1657 / 1657 | 378 / 1173 / 1173 |

### Datenbank-, REST- und Ressourcenlast (Bot-Prozess)

| Szenario | DB-Schreibvorgänge | DB-Mutationen | geschrieben KB | REST-Anfragen | HTTP 429 | RL-Wartevorgänge | CPU (1 Kern) | Peak-RSS MB | Event-Loop-Lag ms (p99/max) |
|---|---|---|---|---|---|---|---|---|---|
| 10 parallel | 28 | 150 | 378 | 50 | 0 | 0 | 18.3 % | 102 | 13.2 / 23.8 |
| 25 parallel | 60 | 375 | 2891 | 125 | 0 | 0 | 13.1 % | 116 | 12.3 / 38.1 |
| 50 parallel | 128 | 751 | 14973 | 251 | 0 | 0 | 17.6 % | 120 | 13 / 18.7 |
| 10 Nutzer × 3 Klicks | 31 | 150 | 4396 | 70 | 0 | 4 | 21.1 % | 105 | 12.2 / 20 |

Rohdaten (JSON):

```json
[
  {
    "name": "10 parallel",
    "requests": 10,
    "users": 10,
    "ticketsCreated": 10,
    "duplicatesPrevented": 0,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 10,
      "avg": 42,
      "p50": 41,
      "p95": 51,
      "max": 51
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 10,
      "avg": 959,
      "p50": 867,
      "p95": 1429,
      "max": 1429
    },
    "queueWaitMs": {
      "n": 10,
      "avg": 410,
      "p50": 440,
      "p95": 953,
      "max": 953
    },
    "wallMs": 1705,
    "db": {
      "writes": 28,
      "writtenKb": 378,
      "mutations": 150,
      "fileKb": 16
    },
    "rest": {
      "requests": 50,
      "responses429": 0,
      "rateLimitWaits": 0,
      "maxParallelAtApi": 7
    },
    "resources": {
      "cpuMs": 312,
      "cpuPercentOfOneCore": 18.3,
      "peakRssMb": 102,
      "eventLoopLagP99Ms": 13.2,
      "eventLoopLagMaxMs": 23.8
    }
  },
  {
    "name": "25 parallel",
    "requests": 25,
    "users": 25,
    "ticketsCreated": 25,
    "duplicatesPrevented": 0,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 25,
      "avg": 38,
      "p50": 35,
      "p95": 50,
      "max": 51
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 25,
      "avg": 1762,
      "p50": 1773,
      "p95": 2960,
      "max": 3078
    },
    "queueWaitMs": {
      "n": 25,
      "avg": 1254,
      "p50": 1269,
      "p95": 2500,
      "max": 2606
    },
    "wallMs": 3194,
    "db": {
      "writes": 60,
      "writtenKb": 2891,
      "mutations": 375,
      "fileKb": 54
    },
    "rest": {
      "requests": 125,
      "responses429": 0,
      "rateLimitWaits": 0,
      "maxParallelAtApi": 7
    },
    "resources": {
      "cpuMs": 419,
      "cpuPercentOfOneCore": 13.1,
      "peakRssMb": 116,
      "eventLoopLagP99Ms": 12.3,
      "eventLoopLagMaxMs": 38.1
    }
  },
  {
    "name": "50 parallel",
    "requests": 50,
    "users": 50,
    "ticketsCreated": 50,
    "duplicatesPrevented": 0,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 50,
      "avg": 56,
      "p50": 55,
      "p95": 95,
      "max": 97
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 50,
      "avg": 3116,
      "p50": 3098,
      "p95": 5598,
      "max": 5766
    },
    "queueWaitMs": {
      "n": 50,
      "avg": 2596,
      "p50": 2511,
      "p95": 5013,
      "max": 5266
    },
    "wallMs": 5886,
    "db": {
      "writes": 128,
      "writtenKb": 14973,
      "mutations": 751,
      "fileKb": 129
    },
    "rest": {
      "requests": 251,
      "responses429": 0,
      "rateLimitWaits": 0,
      "maxParallelAtApi": 7
    },
    "resources": {
      "cpuMs": 1038,
      "cpuPercentOfOneCore": 17.6,
      "peakRssMb": 120,
      "eventLoopLagP99Ms": 13,
      "eventLoopLagMaxMs": 18.7
    }
  },
  {
    "name": "10 Nutzer × 3 Klicks",
    "requests": 30,
    "users": 10,
    "ticketsCreated": 10,
    "duplicatesPrevented": 20,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 30,
      "avg": 51,
      "p50": 50,
      "p95": 75,
      "max": 77
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 10,
      "avg": 1029,
      "p50": 839,
      "p95": 1657,
      "max": 1657
    },
    "queueWaitMs": {
      "n": 10,
      "avg": 403,
      "p50": 378,
      "p95": 1173,
      "max": 1173
    },
    "wallMs": 1720,
    "db": {
      "writes": 31,
      "writtenKb": 4396,
      "mutations": 150,
      "fileKb": 145
    },
    "rest": {
      "requests": 70,
      "responses429": 0,
      "rateLimitWaits": 4,
      "maxParallelAtApi": 22
    },
    "resources": {
      "cpuMs": 363,
      "cpuPercentOfOneCore": 21.1,
      "peakRssMb": 105,
      "eventLoopLagP99Ms": 12.2,
      "eventLoopLagMaxMs": 20
    }
  }
]
```


## Lauf 3 – Redis/BullMQ-Queue, simulierte Discord-Rate-Limits

> Automatisch erzeugt mit `node scripts/loadtest.js --write LOADTEST-RESULTS.md` am 2026-11-01T14:22:24.034Z.
> Ohne Discord: Mock-API in eigenem Prozess, echte discord.js-REST-Schicht, signierte HTTP-Interactions.

**Umgebung:** Node v22.23.4, 4 Kerne (Intel(R) Xeon(R) Processor @ 2.10GHz), Queue-Treiber `redis`,
`TICKET_CREATE_CONCURRENCY=4`, simulierte API-Latenz 80 ms ± 40 ms.

**Simulierte Rate-Limits (Annahmen, Discord veröffentlicht keine festen Werte):**
- `POST /guilds/:id/channels`: 10 Anfragen pro 10 s
- `POST /channels/:id/messages`: 5 Anfragen pro 5 s
- `PATCH /webhooks/:id/:token/messages/@original`: 5 Anfragen pro 2 s

### Durchsatz, Latenz, Fehler

| Szenario | Anfragen | Tickets | Duplikate verhindert | Fehler | Bestätigung ms (p50/p95/max) | Ende-zu-Ende ms (p50/p95/max) | Queue-Wartezeit ms (p50/p95/max) |
|---|---|---|---|---|---|---|---|
| 10 parallel | 10 | 10 | 0 | 0 (0 %) | 42 / 52 / 52 | 950 / 1485 / 1485 | 463 / 992 / 992 |
| 25 parallel | 25 | 25 | 0 | 0 (0 %) | 60 / 79 / 80 | 10914 / 21191 / 21330 | 1251 / 11597 / 20805 |
| 50 parallel | 50 | 50 | 0 | 0 (0 %) | 87 / 141 / 143 | 21440 / 42131 / 51498 | 20909 / 41555 / 41748 |
| 10 Nutzer × 3 Klicks | 30 | 10 | 20 | 0 (0 %) | 45 / 79 / 83 | 886 / 1688 / 1688 | 355 / 1065 / 1065 |

### Datenbank-, REST- und Ressourcenlast (Bot-Prozess)

| Szenario | DB-Schreibvorgänge | DB-Mutationen | geschrieben KB | REST-Anfragen | HTTP 429 | RL-Wartevorgänge | CPU (1 Kern) | Peak-RSS MB | Event-Loop-Lag ms (p99/max) |
|---|---|---|---|---|---|---|---|---|---|
| 10 parallel | 26 | 120 | 237 | 50 | 0 | 0 | 21.1 % | 120 | 12.4 / 31.7 |
| 25 parallel | 66 | 300 | 2124 | 125 | 0 | 2 | 4.4 % | 121 | 11 / 32.1 |
| 50 parallel | 125 | 601 | 9730 | 251 | 0 | 5 | 3.6 % | 107 | 11 / 33.3 |
| 10 Nutzer × 3 Klicks | 29 | 120 | 2751 | 70 | 0 | 4 | 20.4 % | 109 | 11.4 / 19.7 |

Rohdaten (JSON):

```json
[
  {
    "name": "10 parallel",
    "requests": 10,
    "users": 10,
    "ticketsCreated": 10,
    "duplicatesPrevented": 0,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 10,
      "avg": 43,
      "p50": 42,
      "p95": 52,
      "max": 52
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 10,
      "avg": 1004,
      "p50": 950,
      "p95": 1485,
      "max": 1485
    },
    "queueWaitMs": {
      "n": 10,
      "avg": 435,
      "p50": 463,
      "p95": 992,
      "max": 992
    },
    "wallMs": 1706,
    "db": {
      "writes": 26,
      "writtenKb": 237,
      "mutations": 120,
      "fileKb": 11
    },
    "rest": {
      "requests": 50,
      "responses429": 0,
      "rateLimitWaits": 0,
      "maxParallelAtApi": 7
    },
    "resources": {
      "cpuMs": 360,
      "cpuPercentOfOneCore": 21.1,
      "peakRssMb": 120,
      "eventLoopLagP99Ms": 12.4,
      "eventLoopLagMaxMs": 31.7
    }
  },
  {
    "name": "25 parallel",
    "requests": 25,
    "users": 25,
    "ticketsCreated": 25,
    "duplicatesPrevented": 0,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 25,
      "avg": 53,
      "p50": 60,
      "p95": 79,
      "max": 80
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 25,
      "avg": 9069,
      "p50": 10914,
      "p95": 21191,
      "max": 21330
    },
    "queueWaitMs": {
      "n": 25,
      "avg": 5618,
      "p50": 1251,
      "p95": 11597,
      "max": 20805
    },
    "wallMs": 21411,
    "db": {
      "writes": 66,
      "writtenKb": 2124,
      "mutations": 300,
      "fileKb": 36
    },
    "rest": {
      "requests": 125,
      "responses429": 0,
      "rateLimitWaits": 2,
      "maxParallelAtApi": 7
    },
    "resources": {
      "cpuMs": 940,
      "cpuPercentOfOneCore": 4.4,
      "peakRssMb": 121,
      "eventLoopLagP99Ms": 11,
      "eventLoopLagMaxMs": 32.1
    }
  },
  {
    "name": "50 parallel",
    "requests": 50,
    "users": 50,
    "ticketsCreated": 50,
    "duplicatesPrevented": 0,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 50,
      "avg": 87,
      "p50": 87,
      "p95": 141,
      "max": 143
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 50,
      "avg": 22151,
      "p50": 21440,
      "p95": 42131,
      "max": 51498
    },
    "queueWaitMs": {
      "n": 50,
      "avg": 18485,
      "p50": 20909,
      "p95": 41555,
      "max": 41748
    },
    "wallMs": 51734,
    "db": {
      "writes": 125,
      "writtenKb": 9730,
      "mutations": 601,
      "fileKb": 86
    },
    "rest": {
      "requests": 251,
      "responses429": 0,
      "rateLimitWaits": 5,
      "maxParallelAtApi": 7
    },
    "resources": {
      "cpuMs": 1855,
      "cpuPercentOfOneCore": 3.6,
      "peakRssMb": 107,
      "eventLoopLagP99Ms": 11,
      "eventLoopLagMaxMs": 33.3
    }
  },
  {
    "name": "10 Nutzer × 3 Klicks",
    "requests": 30,
    "users": 10,
    "ticketsCreated": 10,
    "duplicatesPrevented": 20,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 30,
      "avg": 47,
      "p50": 45,
      "p95": 79,
      "max": 83
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 10,
      "avg": 1052,
      "p50": 886,
      "p95": 1688,
      "max": 1688
    },
    "queueWaitMs": {
      "n": 10,
      "avg": 394,
      "p50": 355,
      "p95": 1065,
      "max": 1065
    },
    "wallMs": 1741,
    "db": {
      "writes": 29,
      "writtenKb": 2751,
      "mutations": 120,
      "fileKb": 97
    },
    "rest": {
      "requests": 70,
      "responses429": 0,
      "rateLimitWaits": 4,
      "maxParallelAtApi": 22
    },
    "resources": {
      "cpuMs": 354,
      "cpuPercentOfOneCore": 20.4,
      "peakRssMb": 109,
      "eventLoopLagP99Ms": 11.4,
      "eventLoopLagMaxMs": 19.7
    }
  }
]
```

## Lauf 4 – finaler Stand nach Review-Fixes (lokale Queue, simulierte Rate-Limits)

> Automatisch erzeugt mit `node scripts/loadtest.js --write LOADTEST-RESULTS.md` am 2026-11-01T15:19:13.220Z.
> Ohne Discord: Mock-API in eigenem Prozess, echte discord.js-REST-Schicht, signierte HTTP-Interactions.

**Umgebung:** Node v22.23.4, 4 Kerne (Intel(R) Xeon(R) Processor @ 2.10GHz), Queue-Treiber `local`,
`TICKET_CREATE_CONCURRENCY=4`, simulierte API-Latenz 80 ms ± 40 ms.

**Simulierte Rate-Limits (Annahmen, Discord veröffentlicht keine festen Werte):**
- `POST /guilds/:id/channels`: 10 Anfragen pro 10 s
- `POST /channels/:id/messages`: 5 Anfragen pro 5 s
- `PATCH /webhooks/:id/:token/messages/@original`: 5 Anfragen pro 2 s

### Durchsatz, Latenz, Fehler

| Szenario | Anfragen | Tickets | Duplikate verhindert | Fehler | Bestätigung ms (p50/p95/max) | Ende-zu-Ende ms (p50/p95/max) | Queue-Wartezeit ms (p50/p95/max) |
|---|---|---|---|---|---|---|---|
| 10 parallel | 10 | 10 | 0 | 0 (0 %) | 39 / 50 / 50 | 911 / 1442 / 1442 | 436 / 914 / 914 |
| 25 parallel | 25 | 25 | 0 | 0 (0 %) | 60 / 81 / 82 | 10924 / 21226 / 21330 | 1282 / 11600 / 20795 |
| 50 parallel | 50 | 50 | 0 | 0 (0 %) | 60 / 98 / 100 | 21400 / 42176 / 51461 | 20901 / 41582 / 41771 |
| 10 Nutzer × 3 Klicks | 30 | 10 | 20 | 0 (0 %) | 57 / 79 / 80 | 1157 / 1658 / 1658 | 392 / 1096 / 1096 |

### Datenbank-, REST- und Ressourcenlast (Bot-Prozess)

| Szenario | DB-Schreibvorgänge | DB-Mutationen | geschrieben KB | REST-Anfragen | HTTP 429 | RL-Wartevorgänge | CPU (1 Kern) | Peak-RSS MB | Event-Loop-Lag ms (p99/max) |
|---|---|---|---|---|---|---|---|---|---|
| 10 parallel | 28 | 150 | 383 | 50 | 0 | 0 | 21.6 % | 100 | 15.1 / 28.4 |
| 25 parallel | 71 | 375 | 3395 | 125 | 0 | 2 | 3.9 % | 89 | 11.5 / 37.5 |
| 50 parallel | 136 | 751 | 16005 | 251 | 0 | 5 | 3.6 % | 102 | 11 / 40.6 |
| 10 Nutzer × 3 Klicks | 33 | 150 | 4684 | 70 | 0 | 5 | 21.7 % | 103 | 13 / 25.1 |

Rohdaten (JSON):

```json
[
  {
    "name": "10 parallel",
    "requests": 10,
    "users": 10,
    "ticketsCreated": 10,
    "duplicatesPrevented": 0,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 10,
      "avg": 40,
      "p50": 39,
      "p95": 50,
      "max": 50
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 10,
      "avg": 948,
      "p50": 911,
      "p95": 1442,
      "max": 1442
    },
    "queueWaitMs": {
      "n": 10,
      "avg": 399,
      "p50": 436,
      "p95": 914,
      "max": 914
    },
    "wallMs": 1656,
    "db": {
      "writes": 28,
      "writtenKb": 383,
      "mutations": 150,
      "fileKb": 16
    },
    "rest": {
      "requests": 50,
      "responses429": 0,
      "rateLimitWaits": 0,
      "maxParallelAtApi": 6
    },
    "resources": {
      "cpuMs": 357,
      "cpuPercentOfOneCore": 21.6,
      "peakRssMb": 100,
      "eventLoopLagP99Ms": 15.1,
      "eventLoopLagMaxMs": 28.4
    }
  },
  {
    "name": "25 parallel",
    "requests": 25,
    "users": 25,
    "ticketsCreated": 25,
    "duplicatesPrevented": 0,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 25,
      "avg": 55,
      "p50": 60,
      "p95": 81,
      "max": 82
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 25,
      "avg": 9081,
      "p50": 10924,
      "p95": 21226,
      "max": 21330
    },
    "queueWaitMs": {
      "n": 25,
      "avg": 5626,
      "p50": 1282,
      "p95": 11600,
      "max": 20795
    },
    "wallMs": 21364,
    "db": {
      "writes": 71,
      "writtenKb": 3395,
      "mutations": 375,
      "fileKb": 54
    },
    "rest": {
      "requests": 125,
      "responses429": 0,
      "rateLimitWaits": 2,
      "maxParallelAtApi": 7
    },
    "resources": {
      "cpuMs": 831,
      "cpuPercentOfOneCore": 3.9,
      "peakRssMb": 89,
      "eventLoopLagP99Ms": 11.5,
      "eventLoopLagMaxMs": 37.5
    }
  },
  {
    "name": "50 parallel",
    "requests": 50,
    "users": 50,
    "ticketsCreated": 50,
    "duplicatesPrevented": 0,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 50,
      "avg": 61,
      "p50": 60,
      "p95": 98,
      "max": 100
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 50,
      "avg": 22144,
      "p50": 21400,
      "p95": 42176,
      "max": 51461
    },
    "queueWaitMs": {
      "n": 50,
      "avg": 18509,
      "p50": 20901,
      "p95": 41582,
      "max": 41771
    },
    "wallMs": 51590,
    "db": {
      "writes": 136,
      "writtenKb": 16005,
      "mutations": 751,
      "fileKb": 129
    },
    "rest": {
      "requests": 251,
      "responses429": 0,
      "rateLimitWaits": 5,
      "maxParallelAtApi": 7
    },
    "resources": {
      "cpuMs": 1838,
      "cpuPercentOfOneCore": 3.6,
      "peakRssMb": 102,
      "eventLoopLagP99Ms": 11,
      "eventLoopLagMaxMs": 40.6
    }
  },
  {
    "name": "10 Nutzer × 3 Klicks",
    "requests": 30,
    "users": 10,
    "ticketsCreated": 10,
    "duplicatesPrevented": 20,
    "failed": 0,
    "errorRate": 0,
    "ackMs": {
      "n": 30,
      "avg": 55,
      "p50": 57,
      "p95": 79,
      "max": 80
    },
    "ackOverDeadline": 0,
    "httpErrors": 0,
    "endToEndMs": {
      "n": 10,
      "avg": 1070,
      "p50": 1157,
      "p95": 1658,
      "max": 1658
    },
    "queueWaitMs": {
      "n": 10,
      "avg": 434,
      "p50": 392,
      "p95": 1096,
      "max": 1096
    },
    "wallMs": 1704,
    "db": {
      "writes": 33,
      "writtenKb": 4684,
      "mutations": 150,
      "fileKb": 145
    },
    "rest": {
      "requests": 70,
      "responses429": 0,
      "rateLimitWaits": 5,
      "maxParallelAtApi": 22
    },
    "resources": {
      "cpuMs": 369,
      "cpuPercentOfOneCore": 21.7,
      "peakRssMb": 103,
      "eventLoopLagP99Ms": 13,
      "eventLoopLagMaxMs": 25.1
    }
  }
]
```
