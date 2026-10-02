# ORA County Sales Monitor — Notion Worker

This worker is a hosted version of the `county-sales-monitor` skill (v0.5), covering the pull, filter and format stages for the three Tier A counties: Franklin OH, Baltimore Co MD and Polk IA. It runs on Notion's infrastructure on a weekly schedule, with no dependency on the Desktop app or the scheduler fleets.

## What it does

The worker defines two syncs, and each writes to its own Notion-managed database.

`countySalesSync` writes to **County Sales Comps (Worker)**, with one row per transaction. Every cycle re-pulls a trailing 365-day window from each county. It then rolls multi-parcel deeds into transactions, applies the skill's flags, and computes $/SF only on clean rows. Rows are upserted on the key `County|Parcel|SaleDate|Price`. The sync runs in incremental mode and never deletes, so the database accumulates rows across runs.

Because the full window is re-pulled each cycle, late-posted deeds are caught. Persistent sync state records each key's first-seen date. A deed first seen more than 30 days after its sale date, on any cycle after the baseline, is flagged `LATE-POSTED`. The `Days to First Seen` column measures each county's recording lag directly.

`countySalesCoverageSync` writes to **County Sales Coverage (Worker)**, with one row per county per cycle. Each row carries a status (OK / WARN / ERROR / NO PUBLIC SALE PRICE), raw and transaction counts, the clean-row count, the NONARMS count, median $/SF, the newest sale date and the newest county entry date. The four Tier C counties get a structural-absence line every cycle. A failed county is recorded as ERROR here instead of disappearing.

## Doctrine carried (all from the skill; not re-derived)

| Rule | Implementation |
|---|---|
| SF cap | < 150,000 SF where SF is published. Rows with unpublished SF are kept and flagged `SF-UNPUBLISHED`. |
| Exclusions | Government/exempt only: Baltimore `EXCLASS`, Polk DOR "Government or Exempt". Institutional buyers are kept. |
| NONARMS (flagged, never dropped) | Price null, $0 or < $25,000; price/assessed outside 0.5–4.0x; shared surname or entity stem (Polk only, where a seller is published); Polk DOR non-market quality classes. |
| `CONTRACT-SALE` | Polk `instrument = Contract`. |
| Multi-parcel | Polk `gps`: SF is summed from the inventory export. If any member is missing, SF is unknown (`SF-INCOMPLETE`), never a partial sum. Franklin and Baltimore: grouped on (date, price, buyer) and flagged `MULTI-PARCEL-INFERRED`. |
| $/SF | Blank unless price and SF are both real and the row carries none of NONARMS, CONTRACT-SALE or SF-INCOMPLETE. Never zero, never imputed. |
| `ORA-AFFILIATED` | Buyer or seller matches Oxford, Goldberg or FJ&S. |
| Use codes | Franklin DTE 3xx. Baltimore CIUSE 50000/50710/51000/52000/55000. Polk occupancy 46/25C/20A/48/44/20B. |

## Known limits (deliberate in v1)

- **Franklin seller is "not published."** The Tax Accounting `Transfer*.txt` file (43 MB, monthly, lags the GIS layer by about a month) is not ingested. Buyer is the current owner of record.
- **Franklin `SALEDATE` holds only the last sale (G7).** A parcel that sold twice in the window appears once.
- **Baltimore `TRADATE` lags recording by 4+ months.** Judge regressions by `Newest Sale Date` on the coverage rows, not by row count.
- **Baltimore `CONVEY1` is stored raw in `Validity Code`.** It is undecoded publicly, so it is never used as a flag on its own.
- **Polk 25D Flex and 46A Cold Storage are not in the ratified occupancy list,** so they are excluded pending ratification.
- **No email.** Workers have no Outlook path. The monthly digest is a separate reader of these databases.

## Deploy (Claude Code / WSL2 surface)

```bash
curl -fsSL https://ntn.dev | bash        # installs the ntn CLI
npm install
npm run check && npm test                 # typecheck + 12 rule tests
npm run simulate                          # full live cycle through the SDK handler; writes nothing to Notion
ntn workers deploy                        # prompts for Notion workspace auth; creates both databases
ntn workers sync trigger countySalesSync --preview
ntn workers sync trigger countySalesSync
ntn workers sync trigger countySalesCoverageSync
ntn workers sync status
```

After the first run:

1. Move both databases under Knowledge Base `3386ecd8`.
2. Run a parity check against the legacy `County Sales Comps` pilot database (`311cf712…`, 304 rows).
3. Move the legacy database to the archive. Do not delete it.

## Operations

| Task | Command |
|---|---|
| Pause | `ntn workers capabilities disable countySalesSync` |
| Logs | `ntn workers runs list`, then `ntn workers runs logs <runId>` |
| Inspect state | `ntn workers sync state get countySalesSync` |
| Re-baseline | `ntn workers sync state reset countySalesSync` |

Re-baselining resets the first-seen dates, so the next cycle becomes a new baseline with no LATE-POSTED flags.

**Schema changes migrate the managed database on deploy and can drop data.** Review any change to `schema.properties` before redeploying.

**Never rename a county's `county` label.** It is part of the upsert key, and renaming it would duplicate every row for that county.
