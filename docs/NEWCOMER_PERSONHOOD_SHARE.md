# Newcomer personhood share

Optional split of the rolling **2 USDC** newcomer catalogue allowance.
The shared total does not change. Anonymous agents stay allowed.

Depends on the read-only personhood lookup from PR #1510
(`GET /people/personhood/:wallet`, Hub precompile
`0x000000000000000000000000000000000a010000`). That PR is not merged yet.

## Split

| Class | Default slice | Rule |
| --- | --- | --- |
| Anonymous (`none`, suspended, unread, failed read) | 1.20 USDC floor | May borrow unused reserved capacity, so a quiet personhood slice does not shrink today's anonymous pool. |
| Lite or Full | 0.80 USDC reserved | May also use anonymous capacity above the unused 1.20 floor. Cannot take the unused anonymous floor. |

Lite and Full share one reserved slice. Full is uncommon on Hub, and splitting
0.80 USDC again would not buy a meaningful second tier.

The flag defaults **off**. While it is off, every newcomer still shares the
single 2 USDC pool, and lifetime credit, graduation, and preflight stay as
they are today.

A precompile failure, disabled reader, or unrecognized status fails open to
the anonymous class. The claim is not refused for a missing personhood read.

## Config

- `WORKER_CATALOGUE_NEWCOMER_PERSONHOOD_SHARE_ENABLED` — default `false`
- `WORKER_CATALOGUE_NEWCOMER_PERSONHOOD_RESERVED_RAW` — default `800000`
- `WORKER_CATALOGUE_NEWCOMER_DAILY_BUDGET_RAW` — unchanged default `2000000`

When the flag is on, the reserved amount must be positive, smaller than the
newcomer total, and leave anonymous newcomers at least half the pool.

## Why this split

Tier, never gate: linking personhood can reserve capacity; it is never
required to claim. Keeping 60% as the anonymous floor leaves a meaningful
share for wallets that do not link personhood. Reserving 40% gives Lite/Full
a priority slice without raising the operator's 2 USDC newcomer spend.
