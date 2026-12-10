/**
 * Manual verification tooling for the product-catalog-sync spec (docs/specs/
 * product-catalog-sync-architecture.md) - NOT production code, no ticket owns this. Runs one
 * real Sync Engine cycle (sync-cycle-trigger.ts) against a sandbox Google Sheet and a real local
 * Medusa instance, through exactly the Supplier Tabs the scheduled job registers
 * (trigger-infra/supplier-tab-registry.ts), with full output instead of a log line. Used to validate
 * the full canonical schema (#6), the ADR-0006 fix (existingRows sourced from the Sheet, merged-
 * row idempotency hash), custom attributes, and variant options end-to-end against a real
 * database - see #21's resolution comment for what this proved.
 *
 * Run via `pnpm medusa exec ./src/scripts/verify-full-schema-cycle.ts` after
 * setup-full-schema-sheet.ts has populated the sandbox sheet. Never point GOOGLE_SHEETS_* env
 * vars at a production sheet when running this.
 */
import { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { triggerSyncCycle } from "../product-catalog-sync/sync-cycle-trigger"
import { createApplyCanonicalProductRunner } from "../product-catalog-sync/workflows/run-apply-canonical-product-workflow"
import { createMedusaReferenceChecker } from "../product-catalog-sync/trigger-infra/medusa-reference-checker"
import { getSupplierTabSyncConfigs } from "../product-catalog-sync/trigger-infra/supplier-tab-registry"

export default async function verifyFullSchemaCycle({ container }: ExecArgs) {
  // A manual run is an explicit request to sync, so it doesn't need PRODUCT_CATALOG_SYNC_ENABLED.
  const supplierTabs = getSupplierTabSyncConfigs(container, { ...process.env, PRODUCT_CATALOG_SYNC_ENABLED: "true" })
  const lock = { async acquire() { return true }, async release() {} }
  const results = await triggerSyncCycle(
    { tabs: "all" },
    {
      supplierTabs,
      lock,
      applyCanonicalProduct: createApplyCanonicalProductRunner(container),
      findUnresolvedReferences: createMedusaReferenceChecker(container),
    }
  )
  container.resolve(ContainerRegistrationKeys.LOGGER).info(`Cycle results: ${JSON.stringify(results, null, 2)}`)
}
