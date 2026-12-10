# Product Catalog Sync: Google Sheet → Medusa — Architecture Spec

**Status**: Implemented on `integration/product-catalog-sync`, verified end-to-end against a real local Medusa instance with every canonical column populated (§7, "What reaches Medusa"). Bugs found via manual verification and fixed — see ADR 0006 and issues #22–#27. Earlier versions of this document claimed full-schema verification when only title, subtitle, description, status, discountable, options and prices actually reached Medusa.
**Source of record**: [wayfinder map #1](https://github.com/vampifi/novo-furniture-store/issues/1) and its nine resolved tickets; `GLOSSARY.md`; `docs/adr/0001`–`0006`. This document consolidates those decisions into one reference — the issues and ADRs remain the detailed record of *why*.

## 1. Problem

The business owner currently manages the product catalog by hand, directly in the Medusa admin dashboard, reading supplier-provided files ("Supplier Packs" — PDFs, spreadsheets, ZIPs of images, whatever a given supplier sends) and manually transcribing data product by product. This doesn't scale across multiple suppliers, each with their own inconsistent format.

## 2. Destination

A **one-way** sync: a Google Sheet becomes the business owner's working surface for managing the catalog, and changes flow Sheet → Medusa automatically. Medusa remains the sole source of truth for everything the Sheet doesn't cover (stock/inventory, orders, customers, promotions).

### In scope
- The canonical schema every Supplier Tab uses (§5)
- The common Supplier Adapter interface — the contract individual adapters implement (§6)
- The Sync Engine — how it applies changes to Medusa, triggers, idempotency, validation feedback (§7–9)
- Explicit MeiliSearch search-index propagation

### Out of scope
- **Building individual per-supplier adapters.** Only the shared interface they implement is designed here; each adapter is built later, one at a time, as a real supplier's format is seen.
- **Stock/inventory, in either direction.** Medusa remains sole source of truth, untouched by this sync.
- **Designing the Pack Extraction stage** (file ingestion mechanics, where Supplier Packs land, OCR/AI-based extraction) — see ADR 0002. A different problem domain, deserving its own future effort. For the two currently-planned suppliers, extraction is trivial (deterministically parsable files).
- **Field-level extraction-confidence / "needs review" flagging** — deferred until a supplier whose Pack needs OCR/AI extraction is onboarded (ADR 0002).
- **Cross-cycle magnitude-of-change anomaly detection** (e.g. price-swing thresholds) — considered, explicitly dropped as unneeded complexity (§8).

## 3. Domain vocabulary

Full definitions in `GLOSSARY.md`. Summary:

| Term | Meaning |
|---|---|
| **Supplier Pack** | The file bundle a supplier sends the business owner directly — outside any system we control. |
| **Pack Extraction** | The (mostly deferred) stage turning a Supplier Pack into structured rows. Trivial today — the two current suppliers send deterministically parsable files. |
| **Supplier Adapter** | The per-supplier translator: structured rows → Canonical Products. One per supplier; only the shared interface is in scope here. |
| **Canonical Product** | The common product representation every supplier's data is converted into. |
| **Supplier Tab** | A Sheet tab holding one supplier's products, already in canonical columns. One per supplier; no combined master tab. |
| **Adapter-Owned Field** | Refreshed every sync from supplier data; overwrites any business edit. |
| **Business-Owned Field** | Set once by the Adapter at row creation, then frozen — the business owner's to edit, never auto-overwritten again. |
| **SKU** | Business-assigned, stable catalog identifier. The Medusa upsert key. |
| **Supplier SKU** | The supplier's own product code. Used to recognize the same product across sync cycles, independent of any SKU rename. |
| **Sync Engine** | Reads Supplier Tabs on a schedule (or on demand) and applies changes to Medusa. |
| **Custom Attribute** | Pre-existing in this codebase: a category-scoped property definition (e.g. "Material" for Sofas) plus a per-product value. |

## 4. Pipeline

```
Supplier Pack (file bundle, outside our systems)
        │
        ▼
Pack Extraction  (deferred/trivial — ADR 0002)
        │
        ▼
Structured rows (plain records)
        │
        ▼
Supplier Adapter  (§6 — the interface; individual adapters are future work)
        │
        ▼
Canonical Product  (rows written into a Supplier Tab, with Sync Status write-back — §9)
        │
        ▼
Sync Engine  (§7–8 — reads the Sheet, applies to Medusa)
        │
        ▼
Medusa  (products, variants, prices — MeiliSearch index updates automatically)
```

## 5. Canonical Schema

One row per **variant** (not per product), mirroring Medusa's own CSV import convention (ADR 0003). Variants of the same product share a `Product Handle`.

**Recurring pattern**: any supplier-sourced, customer-facing field is a *paired column* — `Supplier X` (Adapter-Owned, always refreshed) plus `X` (Business-Owned, filled from `Supplier X` whenever it is blank (Seeding), otherwise never overwritten). This lets the business owner rename/rewrite anything customer-facing without it being silently overwritten on the next sync.

**Reading a Supplier Tab** (ADR 0007): row 1 is the header, and every column is found by its header text, ignoring letter case and surrounding or repeated spaces. Columns can be in any order, and columns the sync doesn't know are ignored. Product Handle, SKU, Supplier SKU, Sync Status and Last Synced At are required. A missing required column, a duplicated header, or an `Option N Name` column without its `Option N Value` column (or the reverse) stops the cycle before anything is written. Repeated column groups (Option N, Image N URL, Attribute N) work for any N. A Business-Owned Field containing `-` is a **Deliberate Blank**: it is treated as empty and never seeded. The seeded columns are Product Title, Subtitle, Description, Option N Name, Option N Value (only while the row uses Option N) and Attribute N Value (only when Attribute N Key is set), listed once in `seeded-columns.ts`. Retail Price is never seeded from Supplier Cost: a blank one is `✗ Retail Price must be a positive number` (#33).

### Product grouping
| Column | Ownership |
|---|---|
| Product Handle | Set once at creation, frozen after |

### Per-row (= per-variant) identity
| Column | Ownership | Notes |
|---|---|---|
| SKU | Business-Owned | Deterministic default `<first 3 letters of supplier name>_<sanitized supplier SKU>`. Medusa upsert key. When no Supplier SKU exists, defaults to an **incomplete placeholder** — `<first 3 letters of supplier name>_`, nothing after it — which the business owner must complete; the Sync Engine never pushes a row to Medusa while its SKU still matches this pattern (ADR 0004). |
| Supplier SKU | Adapter-Owned | Refreshed every sync; stored in `variant.metadata.supplier_sku`. May be absent (ADR 0004) — no automatic identity matching is attempted in that case. |

### Presentational copy (paired)
| Supplier-provided (Adapter-Owned) | Business version (Business-Owned) |
|---|---|
| Supplier Title | Product Title |
| Supplier Subtitle | Subtitle |
| Supplier Description | Description |

### Pricing
| Column | Ownership |
|---|---|
| Supplier Cost | Adapter-Owned, sheet-only — never pushed to Medusa |
| Retail Price | Business-Owned — the actual Medusa/storefront price |

### Variant options (paired, per option slot N)
| Supplier-provided (Adapter-Owned) | Business version (Business-Owned) |
|---|---|
| Supplier Option N Name | Option N Name |
| Supplier Option N Value | Option N Value |

Option N exists only where the business `Option N Name/Value` columns exist: supplier option columns alone never create an option, since offering a variation is the business owner's choice. A row with an option name but no value (blank or `-`) blocks the product with `⚠ Option "<name>" has no value`.

### Images
| Column | Ownership |
|---|---|
| Image N URL (product-level, repeatable) | Adapter-Owned, adapter-uploaded into existing object storage |
| Variant Image N URL (optional, falls back to product images) | Adapter-Owned, adapter-uploaded |

### Physical/compliance facts (single-column, Adapter-Owned — not presentational, no pairing)
Weight, Length, Width, Height, HS Code, Origin Country, MID Code, UPC, EAN

### Custom Attributes (generalized beyond Material)
| Column | Ownership | Notes |
|---|---|---|
| Attribute N Key | Adapter-Owned | References an existing category-level definition (e.g. "Material") — a reference, not presentational text |
| Attribute N Category Id | Adapter-Owned | Reference only |
| Supplier Attribute N Value | Adapter-Owned | |
| Attribute N Value | Business-Owned | Business override |
| Attribute N Visible | Business-Owned | Whether to show this spec to customers |

### Merchandising decisions (single-column, Business-Owned, no supplier counterpart)
Status (defaults `Draft` on creation), Product Tag N, Product Category N, Collection Id, Type Id, Shipping Profile Id, Sales Channel, Discountable

**Important caveat**: Title, Subtitle, Description, Status, Tags, Categories, Collection Id, Type Id, Shipping Profile Id, Sales Channel, and Discountable are all *product*-level in Medusa's real data model (one value per product), even though the schema repeats them on every variant row. See §8 for how disagreement across a product's sibling rows is handled.

### Kept but hideable
All native Medusa CSV columns stay available even if unused on day one — the business owner can hide unused columns in the Sheet UI rather than the schema omitting them.

### Explicitly not in the Sheet
`Manage Inventory`, `Allow Backorder` (Medusa-admin-only), and anything stock/inventory-related.

## 6. Supplier Adapter Interface

```typescript
type RawRow = Record<string, string | number | null>

interface AdapterContext {
  uploadImage(sourceRef: string): Promise<string>  // returns the final hosted URL
}

type AdapterRowResult =
  | { ok: true; product: CanonicalProduct }
  | { ok: false; supplierSku: string; error: string }

type SupplierAdapter = (rows: RawRow[], context: AdapterContext) => Promise<AdapterRowResult[]>
```

- **Input**: plain records, one per raw row from Pack Extraction — format-agnostic by design.
- **Output**: flat, one row per variant, matching §5's schema exactly — one `AdapterRowResult` per input row.
- **Row/variant independence**: every row's result is fully independent, even siblings of the same product — a product with 3 variants where 1 fails still syncs the other 2.
- **Error anchoring**: failures carry the Supplier SKU, or batch position when none exists (ADR 0004) — never a cross-cycle row index, which isn't guaranteed stable.
- **Statelessness**: the Adapter never checks whether a row already exists in the Sheet. It always produces its full best-guess row, including sensible Business-Owned seed defaults (generated SKU, `Status: Draft`, `Product Title` seeded from `Supplier Title`). The Sync Engine decides whether to use those seeds (new row) or preserve existing Sheet values (existing row).
- **Image upload**: injected via `context.uploadImage` — never hardcoded per adapter, so storage is swappable and adapters are fake-able in tests.
- **Async**, end to end — follows from image upload being I/O-bound.
- **Validation**: shared plausibility-check helpers (price can't be zero/negative, required fields non-empty, etc.) every adapter calls into, rather than per-adapter reimplementation.
- **No automatic identity matching** when Supplier SKU is missing (ADR 0004) — no content fingerprinting, no row-order guessing. The Adapter extracts whatever is present and leaves the rest for the business owner to complete by hand.

## 7. Apply Mechanism

Medusa ships a native product CSV import workflow, but research found it's **fail-fast with no row-level isolation** — one malformed row aborts the entire batch before confirmation (see ADR 0005). That's incompatible with the row/variant independence this spec requires, so the Sync Engine does **not** generate CSV and drive that workflow.

Instead: a **custom Medusa workflow** composes the official `createProductsWorkflow`/`updateProductsWorkflow` as a step (via `.runAsStep()` — the same pattern Medusa's own `batchProductsWorkflow` uses), followed by steps that apply custom attribute values directly.

- **Grouping**: rows grouped by `Handle`, one call per product, including only the Adapter's already-validated ("ok") variants.
- **Create vs. update**: resolved via SKU lookup against Medusa's current data.
- **Custom attributes**: applied via direct steps in the same composed workflow (create the category-level definition if needed, then create/update the product-level value) — bypassing the existing CSV-path monkey-patch's cache/metadata workaround entirely, which exists only to survive that path's async event timing.
- **Transactional behavior**: if a custom-attribute step fails after the product workflow succeeds, the orchestrator automatically rolls back the whole composed workflow using the product workflow's own built-in compensation (e.g. `deleteProducts`) — only the new custom-attribute steps need hand-written compensation.
- **Failure granularity**: a product-level failure (e.g. a DB error) is scoped to that product only; other products and suppliers in the same cycle proceed independently.
- **MeiliSearch**: automatic, no extra step — the same official workflows emit the same `product.created`/`product.updated` events either path would use.
- **Variants are never deleted by the sync**: Medusa treats a product update's `variants` as the complete set, so the update lists every variant the rows don't cover. A variant whose row was removed from the Sheet stays in Medusa (#22).
- **New variants on an existing product**: the product is found by SKU or Handle, any new option values are added, and the variant is created through Medusa's own workflow so it gets an inventory item (#23).
- **Option changes on an existing product**: the product's options are made to match the Sheet. A new option name is created with its values, a changed Option Value moves the existing variant, and an option no row names any more (including after a rename) is removed from the product. A product created without options has Medusa's placeholder "Default option" replaced once it gains one. Medusa requires every variant to have a value for every option, so all rows of a product must fill the same options. A variant that exists only in Medusa admin, with no row, gets no value for a new option (#28).

### What reaches Medusa

| Level | Columns |
|---|---|
| Product | Product Handle, Product Title, Subtitle, Description, Status, Discountable, Image N URL, Product Tag N, Product Category N, Collection Id, Type Id, Shipping Profile Id, Sales Channel, Option N Name/Value |
| Variant | SKU, Retail Price, Option N Value, Weight, Length, Width, Height, HS Code, Origin Country, MID Code, UPC, EAN |
| Variant metadata | Supplier SKU, sync hash, Variant Image N URL (Medusa 2.8 has no per-variant image relation) |
| Custom Attribute records | Attribute N Key, Category Id, Value, Visible |
| Sheet only | Supplier Cost and every other `Supplier X` column, Sync Status, Last Synced At |

Product Category holds a category handle and Sales Channel holds a channel name, because those are what a person types; columns labelled "Id" hold Medusa ids. UPC and EAN must be unique per variant, as Medusa enforces. A duplicate is reported as `✗ Medusa rejected this product: …` naming the value (#32). Blanking a tag, category, image, physical fact, compliance code, Collection Id or Type Id clears it in Medusa; a blank Shipping Profile Id or Sales Channel leaves the existing assignment alone.

## 8. Sync Engine Design

### Trigger & concurrency
Scheduled polling (Medusa `src/jobs`, every 30–60s — adequate per research, though it provides no retries or overlap prevention on its own) and a manual "sync now" request (scopable to one Supplier Tab or all of them) enter the same underlying sync-cycle function. A lock (a Redis flag, already configured) prevents overlap — a trigger firing mid-cycle is simply skipped, not queued. The concrete manual-trigger UI surface (likely Sheets-native) is left to implementation.

**Switching it on** (#31): the scheduled job and manual-trigger route sync only the tabs listed in `trigger-infra/supplier-tab-registry.ts`, and only when `PRODUCT_CATALOG_SYNC_ENABLED=true`; otherwise the backend never touches a Sheet. Enabled with Google credentials missing, it logs one error per tick and keeps running. A cycle that sends nothing to Medusa and changes no Sheet cell logs at debug; one that flags a new row still logs at info (#33). The only registered tab today is the sandbox test sheet (`Sheet1`, passthrough adapter). **Enabling it in production is a separate decision**: it needs the Redis-backed Locking module (the in-memory default doesn't stop two instances overlapping) and the real sheet, never the sandbox one.

### Two distinct matching problems
- **Adapter output ↔ existing Sheet row**: matched via **Supplier SKU** (stable, never business-edited) — decides whether to use the Adapter's fresh seed defaults (new row) or preserve existing Business-Owned values (existing row, merging only Adapter-Owned fields). The "existing" row's product data is read from the **Sheet's current state** (not Medusa) — see ADR 0006 — so a business owner's in-sheet edit is visible to this merge; only the row's stored hash is read from Medusa's metadata.
- **Sheet row ↔ Medusa variant**: matched via **SKU** itself (the real Medusa upsert key) — this is Sheet-to-Medusa, not Adapter-to-Sheet, so the (possibly business-renamed) SKU is correct here.

### Idempotency
A deterministic fingerprint of the **merged row** — Adapter-Owned fields refreshed, Business-Owned fields as currently sitting in the Sheet — is stored in `variant.metadata` as `sync_hash`, alongside `supplier_sku`. A product whose rows all have unchanged hashes is skipped entirely — no Sheet write, no Medusa call. One changed row brings all of that product's rows through the cycle, so consistency checks and the apply see the full set (#22). **Revised by ADR 0006**: the original design hashed only Adapter-Owned fields of the Adapter's fresh output in isolation, which could never detect a Business-Owned-only edit (e.g. a Retail Price change made directly in the Sheet) — found via manual end-to-end verification after initial implementation, not during design. Hashing the merged row, computed after merging rather than over fresh output alone, closes this for every combination of Adapter-Owned/Business-Owned change across a cycle gap.

### Product-level field consistency (new finding during design)
Several canonical-schema columns are product-level in Medusa (one slot per product) despite being repeated per variant row in the Sheet. If a product's sibling rows disagree on a Business-Owned product-level field, **no default is picked** — the product simply doesn't sync until the business owner resolves it. Resolution uses majority rule: if most siblings agree, only the dissenting row(s) are flagged by name; a genuine tie flags every row of that product with a caveat that it may not apply to every variant.

### Validation — deliberately simple
Adapter-level plausibility checks (§6) plus the product-level consistency check above. **No cross-cycle magnitude-of-change anomaly detection** — considered, explicitly dropped as unneeded complexity.

### Cross-cutting policy
Any unresolved flagged issue is never silently cleared. In practice this means: the issue stays visibly uncleared (not necessarily rewritten every cycle — see §9's reconciliation with idempotency). No automatic defaults are ever picked to resolve an ambiguity anywhere in this system — everything ambiguous is flagged for the business owner, never guessed.

### End-to-end flow per cycle (one Supplier Tab)
1. Acquire lock (skip if already held).
2. Batch-read the tab's current rows.
3. Run Pack Extraction → raw rows → that supplier's Adapter → `AdapterRowResult[]`.
4. For each `ok` result: match via Supplier SKU to decide new-seed vs. merge-preserving-Business-Owned; skip if hash unchanged.
5. For each `error` result: mark/refresh its status (§9).
6. Batch-write the tab.
7. Group ready rows by Handle; check product-level field consistency (flag and exclude disagreeing products).
8. For each consistent product with no placeholder SKUs: resolve SKU → Medusa variant, invoke the composed workflow (§7).
9. On success, update `variant.metadata` (`supplier_sku`, sync hash).
10. Release lock.

## 9. Validation & Write-back

One unified `Sync Status` column per row:

| Value | Meaning |
|---|---|
| `✓ Synced` | Row applied successfully, or already matches Medusa (a stale `⚠` is replaced once the row is fixed, keeping Last Synced At) |
| `✗ <error text, verbatim from AdapterRowResult.error>` | Adapter-level validation failure |
| `⚠ Needs SKU` | Incomplete-placeholder SKU (ADR 0004) |
| `⚠ <field> doesn't match this product's other N variants` | Product-level disagreement, dissenting row (majority rule) |
| `⚠ This product's variants disagree on <field> — check all rows, may not apply to every variant` | Product-level disagreement, no clear majority |
| `⚠ <Category/Collection/Type/Shipping Profile/Sales Channel> "<value>" doesn't exist in Medusa` | A reference that can't be resolved; the product doesn't sync, others do (#25, #27) |
| `⚠ Option "<name>" is blank – every variant of this product needs a value` | A row leaves blank an option its sibling rows fill; the product doesn't sync, others do (#28) |
| `⚠ Option "<name>" has no value` | A row names an option but gives it no value; the product doesn't sync, others do (#29) |
| `✗ Supplier SKU "<sku>" appears on N rows` | Rows sharing a Supplier SKU can't be told apart; none of them sync (#30) |
| `✗ Medusa rejected this product: <reason>` | Medusa refused the apply (e.g. a duplicate UPC/EAN, two variants with the same options, a database error); every row of the product is flagged, other products still sync, and it is retried each cycle (#32) |

Plus a **`Last Synced At`** timestamp, updated whenever a row successfully syncs.

**What write-back may touch** (ADR 0007): only Sync Status, Last Synced At, and cells that were blank when the cycle read them and that Seeding filled (including a derived SKU). It never overwrites a value someone typed. Just before writing, the tab is re-read: a target cell that is no longer blank is skipped, each row is found where it is now by Supplier SKU then SKU (a row with neither by its contents, ignoring Sync Status and Last Synced At, so an insert above it doesn't lose it; one edited mid-cycle waits for the next cycle), and a row deleted mid-cycle is skipped. If the header row changed during the cycle, nothing is written and the cycle reports it; Medusa may already be updated, and the next cycle finds those rows unchanged and marks them `✓ Synced`. A Google API failure stops the cycle with no retry; the next cycle recovers the same way.

**Reconciling re-flag-every-cycle with idempotency**: "never silently cleared" doesn't require literally rewriting identical text every cycle. A row with an unchanged hash reproduces identical Adapter output (it's a pure function), so its error is already sitting visibly uncleared from the previous cycle — skipping the rewrite doesn't violate the policy. The one exception is a row whose hash matches Medusa again after being flagged: its stale `⚠` is replaced with `✓ Synced` (#30). The product-level consistency check is unaffected by row hashing; it's a cross-row check on current merged state, always run fresh.

**One status per row, never stacked**: by construction of the pipeline, a row with an Adapter-level failure never reaches the product-consistency-check stage, so exactly one status applies at a time.

## 10. Architectural Decisions

| ADR | Decision |
|---|---|
| [0001](../adr/0001-one-way-sheet-to-medusa-product-sync.md) | One-way sync; Sheet authoritative for Medusa-CSV-schema fields; column-level Adapter/Business ownership split |
| [0002](../adr/0002-defer-extraction-confidence-flagging.md) | No value-plus-confidence wrapper; extraction-confidence flagging deferred until a non-deterministic supplier is onboarded |
| [0003](../adr/0003-supplier-tab-row-per-variant.md) | One row per variant, mirroring Medusa's own CSV convention |
| [0004](../adr/0004-no-automatic-identity-matching-without-supplier-code.md) | No automatic identity matching when a supplier provides no code; incomplete-placeholder SKU, business owner reconciles by hand |
| [0005](../adr/0005-sync-engine-applies-via-composed-workflow.md) | Direct composed-workflow calls, not CSV re-import |
| [0006](../adr/0006-existing-row-sourcing-and-merged-row-hash.md) | `existingRows` sourced from the Sheet, not Medusa; idempotency hashes the merged row, not just Adapter-Owned fields — fixes a post-implementation bug where Business-Owned edits silently never reached Medusa |

## 11. Future Work

- Designing the Pack Extraction stage proper (file ingestion mechanics, where Supplier Packs land, OCR/AI-based extraction for non-deterministic suppliers) — its own future wayfinder effort.
- Field-level extraction-confidence flagging, once that extraction stage exists.
- Building each individual Supplier Adapter, one at a time, against this interface (§6).
- **Open, unresolved**: the Admin dashboard widget from `@linearcommerce/product-custom-attributes` (for viewing/editing custom attributes in the Medusa UI) doesn't appear in the compiled admin bundle, despite the plugin being correctly structured and resolvable. Root cause not found — traced through Medusa's plugin-admin-resolution pipeline without a clear answer; reproduces in a real `medusa build`, so not a local-dev artifact. Doesn't affect correctness: the underlying custom-attribute data is independently verified correct at the database level. Worth a focused investigation or an upstream bug report if the Admin UI view becomes a real requirement.
- **Pending a client decision** (meeting scheduled the day after this spec's implementation was verified): whether to build automated per-supplier adapters at all, or have the business owner's staff populate Supplier Tabs manually. The architecture supports either per-supplier, or a hybrid — see the "manual-entry pivot" discussion recorded in this effort's history. If the client decides against adapters for some/all suppliers, revisit whether the paired `Supplier X`/`X` columns (§5) and the Adapter-Owned/Business-Owned split still earn their complexity for those suppliers, since that split exists specifically to reconcile two independent writers (an automated adapter and a human) — with only one writer, it can simplify.
- Deciding how this spec itself gets reviewed/signed off before handoff.
