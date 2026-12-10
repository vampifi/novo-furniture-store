/**
 * Manual verification tooling for the product-catalog-sync spec (docs/specs/
 * product-catalog-sync-architecture.md) - NOT production code, no ticket owns this. Runs one
 * real Sync Engine cycle (sync-cycle-trigger.ts) against a sandbox Google Sheet and a real local
 * Medusa instance, using the Sheet-backed Supplier Tab (product-catalog-sync/sheet-tab/) with the
 * passthrough adapter (the manual-entry scenario) rather than a real Supplier Adapter. Used to validate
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
import { loadServiceAccountConfigFromEnv, createGoogleSheetsClient } from "../lib/google-sheets"
import { triggerSyncCycle } from "../product-catalog-sync/sync-cycle-trigger"
import { createApplyCanonicalProductRunner } from "../product-catalog-sync/workflows/run-apply-canonical-product-workflow"
import { createMedusaReferenceChecker } from "../product-catalog-sync/trigger-infra/medusa-reference-checker"
import { createMedusaStoredSyncHashReader } from "../product-catalog-sync/trigger-infra/medusa-stored-sync-hashes"
import { createSheetSupplierTabIO } from "../product-catalog-sync/sheet-tab/sheet-supplier-tab-io"
import { passthroughAdapter } from "../product-catalog-sync/sheet-tab/passthrough-adapter"
import type { SupplierTabDefinition } from "../product-catalog-sync/sync-cycle"

const TAB_NAME = "Sheet1"

export default async function verifyFullSchemaCycle({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)

  const testTab: SupplierTabDefinition = {
    name: TAB_NAME,
    adapter: passthroughAdapter,
    context: { uploadImage: async (ref) => ref },
    io: createSheetSupplierTabIO({
      sheets: createGoogleSheetsClient(loadServiceAccountConfigFromEnv()),
      tabName: TAB_NAME,
      readStoredHashes: createMedusaStoredSyncHashReader(container),
    }),
  }

  const lock = { async acquire() { return true }, async release() {} }
  const results = await triggerSyncCycle(
    { tabs: "all" },
    {
      supplierTabs: [testTab],
      lock,
      applyCanonicalProduct: createApplyCanonicalProductRunner(container),
      findUnresolvedReferences: createMedusaReferenceChecker(container),
    }
  )
  logger.info(`Cycle results: ${JSON.stringify(results, null, 2)}`)
}
