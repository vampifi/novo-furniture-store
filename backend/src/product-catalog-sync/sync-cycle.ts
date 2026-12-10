/**
 * The full Sync Engine cycle for one Supplier Tab (spec §8, "End-to-end flow per cycle (one
 * Supplier Tab)"; issue #19). Wires together every already-built stage:
 *
 *   read (injected) -> Adapter -> reconcile (#15) -> product-level consistency (#17, computed
 *   once) -> status resolution (#18) -> apply (#16) -> write back (injected)
 *
 * Framework-free, like every sibling module in this directory - the two concerns this module
 * genuinely doesn't own are injected as `SupplierTabIO` (how a tab's rows are actually read from
 * and written back to its backing Sheet - the per-tab column layout isn't designed yet, see spec
 * §11 "future work") and `applyCanonicalProduct` (the real composed Medusa workflow, #14/#16's
 * existing seam). That keeps this module unit-testable with fakes, and leaves the real Google
 * Sheets wiring and the real Medusa wiring as separate, swappable concerns - see
 * `trigger-infra/` for the real implementations used by the scheduled job and the manual-trigger route.
 *
 * Issue #19's fix for a known duplication: `checkProductLevelFieldConsistency` (#17) used to be
 * called independently by apply-ready-rows.ts (#16) and by whatever computed sync-status.ts's
 * (#18) `consistencyResults` input - twice over two different (and not necessarily identical) row
 * sets. This module computes it exactly once, over `rowsToWriteBack`'s products - matching
 * sync-status.ts's own documented contract - and passes that one result to both downstream
 * consumers.
 */
import { applyReadyRows } from "./apply-ready-rows"
import type { ApplyCanonicalProductForGroup, ApplyReadyRowsOutcome } from "./apply-ready-rows"
import { checkProductLevelFieldConsistency } from "./product-level-consistency"
import { reconcileSupplierTabRows } from "./row-reconciliation"
import type { ExistingSheetRow } from "./row-reconciliation"
import { buildSyncedWriteBack, resolveSyncStatusForCycle } from "./sync-status"
import type { BlockedSyncStatusRow, FailedAdapterRowResult, SyncedWriteBack } from "./sync-status"
import type { AdapterContext, AdapterRowResult, CanonicalProduct, RawRow, SupplierAdapter } from "./types"

/** One row whose Medusa apply succeeded this cycle - ready for its Sheet write-back. */
export interface SupplierTabSyncedRow {
  product: CanonicalProduct
  writeBack: SyncedWriteBack
}

/** Everything one Supplier Tab's cycle resolved this run, ready for `SupplierTabIO.writeBack`. */
export interface SupplierTabSyncOutcome {
  tabName: string
  /** Rows to write `status` back for verbatim - never touch Last Synced At (spec §9). */
  blockedRows: BlockedSyncStatusRow[]
  /** Rows whose Medusa apply succeeded this cycle - write `✓ Synced` + Last Synced At. */
  syncedRows: SupplierTabSyncedRow[]
  /**
   * Rows that already match Medusa (unchanged since their last sync), so nothing was applied. Their
   * Sync Status should read `✓ Synced`, keeping Last Synced At: this clears a stale `⚠` once a row
   * is put back to what Medusa holds (issue #30).
   */
  unchangedRows: CanonicalProduct[]
  /** The raw per-product apply results, for logging. A "failed" one is also in `blockedRows` (#32). */
  applyOutcomes: ApplyReadyRowsOutcome[]
}

/** A finished cycle: its outcome, and how many Sheet cells write-back changed (0 for a quiet cycle). */
export type SupplierTabSyncResult = SupplierTabSyncOutcome & { cellsWritten: number }

/**
 * The per-tab I/O seam this module depends on but doesn't implement: reading a tab's current
 * state (both the previously-synced rows needed for reconciliation, and this cycle's fresh raw
 * rows for the Adapter) and writing this cycle's resolved outcome back. The real Google-Sheets-
 * backed implementation lives in `trigger-infra/` - deliberately not built here, since the per-tab
 * Sheet column layout isn't designed yet for any real supplier (spec §11).
 */
export interface SupplierTabIO {
  readCurrentRows(): Promise<{ existingRows: ExistingSheetRow[]; rawRows: RawRow[] }>
  /** Writes the outcome back, resolving to the number of cells it changed. */
  writeBack(outcome: SupplierTabSyncOutcome): Promise<number>
}

/** One Supplier Tab's full configuration: what to read, how to translate it, where to write it. */
export interface SupplierTabDefinition {
  name: string
  adapter: SupplierAdapter
  context: AdapterContext
  io: SupplierTabIO
}

/**
 * Which of these rows' references don't exist in Medusa, as `productHandle -> messages`. Lets a
 * bad reference be flagged in Sync Status rather than guessed (spec §8, "Cross-cutting policy").
 */
export type FindUnresolvedReferences = (products: CanonicalProduct[]) => Promise<Map<string, string[]>>

export interface RunSupplierTabSyncCycleDeps {
  /** The real composed apply-canonical-product workflow (#14/#16) - see
   * `workflows/run-apply-canonical-product-workflow.ts`'s `createApplyCanonicalProductRunner`,
   * which both the scheduled job and the manual-trigger route use to build this. */
  applyCanonicalProduct: ApplyCanonicalProductForGroup
  /** See `FindUnresolvedReferences` - real implementation in `trigger-infra/`. */
  findUnresolvedReferences?: FindUnresolvedReferences
  /** Injectable clock, for deterministic tests - defaults to `() => new Date()`. */
  now?: () => Date
}

function isFailedAdapterResult(result: AdapterRowResult): result is Extract<AdapterRowResult, { ok: false }> {
  return !result.ok
}

function isOkAdapterResult(result: AdapterRowResult): result is Extract<AdapterRowResult, { ok: true }> {
  return result.ok
}

/**
 * Runs one full sync cycle for a single Supplier Tab, per spec §8's end-to-end flow (steps 2-9;
 * step 1 "acquire lock" and step 10 "release lock" are the caller's concern - see
 * `sync-cycle-trigger.ts`, which wraps this function with the overlap lock for every tab it runs).
 */
export async function runSupplierTabSyncCycle(
  tab: SupplierTabDefinition,
  deps: RunSupplierTabSyncCycleDeps
): Promise<SupplierTabSyncResult> {
  const now = deps.now ?? (() => new Date())

  const { existingRows, rawRows } = await tab.io.readCurrentRows()
  const adapterResults = await tab.adapter(rawRows, tab.context)

  const { uniqueProducts: freshProducts, failedRows, duplicateRows } = splitDuplicateSupplierSkus(
    adapterResults.filter(isOkAdapterResult).map((result) => result.product),
    adapterResults.filter(isFailedAdapterResult)
  )

  const { rowsToWriteBack, rowsNeedingMedusaSync } = reconcileSupplierTabRows(existingRows, freshProducts)
  const reconciledSupplierSkus = new Set(rowsToWriteBack.map(({ product }) => product.supplierSku))

  // Computed once (issue #19) - shared by resolveSyncStatusForCycle and applyReadyRows below,
  // rather than each independently calling checkProductLevelFieldConsistency. See this module's
  // doc comment for the correctness gap that duplication used to risk.
  const consistencyResults = checkProductLevelFieldConsistency(rowsToWriteBack.map((row) => row.product))

  const statusResult = resolveSyncStatusForCycle({
    failedRows,
    rowsToWriteBack,
    rowsNeedingMedusaSync,
    consistencyResults,
  })

  const unresolvedReferences =
    (await deps.findUnresolvedReferences?.(statusResult.readyForMedusaSync)) ?? new Map<string, string[]>()
  const readyToApply = statusResult.readyForMedusaSync.filter((product) => !unresolvedReferences.has(product.productHandle))
  const blockedByReference = statusResult.readyForMedusaSync
    .filter((product) => unresolvedReferences.has(product.productHandle))
    .map((product) => ({
      anchor: product.sku,
      product,
      status: `⚠ ${(unresolvedReferences.get(product.productHandle) as string[]).join("; ")}`,
    }))

  const applyOutcomes = await applyReadyRows(
    readyToApply,
    consistencyResults,
    deps.applyCanonicalProduct
  )

  // Only an "applied" outcome is written back as Synced. A product Medusa rejected (a duplicate
  // UPC/EAN, a repeated option combination, a database error) has every row flagged with the
  // reason (issue #32); it is retried every cycle, so the flag clears once the row is fixed. A
  // "skipped" outcome shouldn't occur here (applyReadyRows re-derives readiness from the same
  // consistencyResults) and gets no status.
  const appliedHandles = new Set(
    applyOutcomes.filter((outcome) => outcome.result.outcome === "applied").map((outcome) => outcome.productHandle)
  )
  const rejectionByHandle = new Map(
    applyOutcomes.flatMap(({ productHandle, result }) =>
      result.outcome === "failed" ? [[productHandle, rejectionReason(result.error)] as const] : []
    )
  )
  const blockedByRejection: BlockedSyncStatusRow[] = readyToApply
    .filter((product) => rejectionByHandle.has(product.productHandle))
    .map((product) => ({
      anchor: product.sku,
      product,
      status: `✗ Medusa rejected this product: ${rejectionByHandle.get(product.productHandle)}`,
    }))

  const syncedAt = now()
  const syncedRows: SupplierTabSyncedRow[] = readyToApply
    .filter((product) => appliedHandles.has(product.productHandle))
    .map((product) => ({ product, writeBack: buildSyncedWriteBack(syncedAt) }))

  const outcome: SupplierTabSyncOutcome = {
    tabName: tab.name,
    blockedRows: [...duplicateRows, ...statusResult.blockedRows, ...blockedByReference, ...blockedByRejection],
    syncedRows,
    unchangedRows: freshProducts.filter(
      (product) => product.supplierSku !== null && !reconciledSupplierSkus.has(product.supplierSku)
    ),
    applyOutcomes,
  }

  const cellsWritten = await tab.io.writeBack(outcome)

  return { ...outcome, cellsWritten }
}

/**
 * Rows sharing a Supplier SKU can't be told apart, by reconciliation or by write-back, so every
 * one of them is blocked rather than one silently winning (ADR 0007).
 */
function splitDuplicateSupplierSkus(
  products: CanonicalProduct[],
  failed: FailedAdapterRowResult[]
): {
  uniqueProducts: CanonicalProduct[]
  failedRows: FailedAdapterRowResult[]
  duplicateRows: BlockedSyncStatusRow[]
} {
  // A rejected row is anchored to its Supplier SKU when it has one (anchorForRow), so it counts too.
  const failedSupplierSku = ({ anchor }: FailedAdapterRowResult) => (anchor.startsWith("batch position #") ? null : anchor)
  const countBySupplierSku = new Map<string, number>()
  for (const supplierSku of [...products.map((product) => product.supplierSku), ...failed.map(failedSupplierSku)]) {
    if (supplierSku !== null) countBySupplierSku.set(supplierSku, (countBySupplierSku.get(supplierSku) ?? 0) + 1)
  }
  const isDuplicate = (supplierSku: string | null) => supplierSku !== null && (countBySupplierSku.get(supplierSku) ?? 0) > 1
  const status = (supplierSku: string) => `✗ Supplier SKU "${supplierSku}" appears on ${countBySupplierSku.get(supplierSku)} rows`
  const duplicateFailedSkus = [...new Set(failed.map(failedSupplierSku).filter(isDuplicate))] as string[]
  return {
    uniqueProducts: products.filter((product) => !isDuplicate(product.supplierSku)),
    failedRows: failed.filter((row) => !isDuplicate(failedSupplierSku(row))),
    duplicateRows: [
      ...products
        .filter((product) => isDuplicate(product.supplierSku))
        .map((product) => ({ anchor: product.sku, product, status: status(product.supplierSku as string) })),
      // One entry per Supplier SKU: write-back puts it on every row that has it.
      ...duplicateFailedSkus.map((supplierSku) => ({ anchor: supplierSku, product: null, status: status(supplierSku) })),
    ],
  }
}

/** The reason Medusa gave, as one line fit for a Sync Status cell. */
function rejectionReason(error: unknown): string {
  // Medusa's workflow engine rejects with a plain `{ message, ... }` object, not an Error.
  const message =
    typeof error === "object" && error !== null && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : String(error)
  return message.replace(/\s+/g, " ").trim() || "unknown error"
}
