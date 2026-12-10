/**
 * Every Supplier Tab the Sync Engine runs a cycle for. The scheduled job
 * (`src/jobs/product-catalog-sync.ts`) and the manual-trigger admin route both read this list, so
 * onboarding a supplier is one entry in SHEET_SUPPLIER_TABS beside its Supplier Adapter.
 *
 * Off unless `PRODUCT_CATALOG_SYNC_ENABLED=true`: without it the backend never touches a Sheet,
 * so a deploy can't start syncing by accident. Enabling it in production is its own decision
 * (spec §8): it needs the Redis-backed lock and the real sheet, not this sandbox one.
 */
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaContainer } from "@medusajs/framework/types"
import { createGoogleSheetsClient, loadServiceAccountConfigFromEnv } from "../../lib/google-sheets"
import type { GoogleSheetsServiceAccountConfig } from "../../lib/google-sheets"
import { passthroughAdapter } from "../sheet-tab/passthrough-adapter"
import { createSheetSupplierTabIO } from "../sheet-tab/sheet-supplier-tab-io"
import type { SupplierTabDefinition } from "../sync-cycle"
import type { SupplierAdapter } from "../types"
import { createMedusaStoredSyncHashReader } from "./medusa-stored-sync-hashes"

/** The tabs in GOOGLE_SHEETS_SPREADSHEET_ID to sync, each with the adapter that reads it. */
const SHEET_SUPPLIER_TABS: { tabName: string; adapter: SupplierAdapter }[] = [
  // The sandbox test sheet: rows typed in by hand, already Canonical Products.
  { tabName: "Sheet1", adapter: passthroughAdapter },
]

export function getSupplierTabSyncConfigs(
  container: MedusaContainer,
  env: Record<string, string | undefined> = process.env
): SupplierTabDefinition[] {
  if (env.PRODUCT_CATALOG_SYNC_ENABLED !== "true") {
    return []
  }

  let config: GoogleSheetsServiceAccountConfig
  try {
    config = loadServiceAccountConfigFromEnv(env)
  } catch (error) {
    container
      .resolve(ContainerRegistrationKeys.LOGGER)
      .error(`[product-catalog-sync] PRODUCT_CATALOG_SYNC_ENABLED is true, but Google Sheets isn't configured (${(error as Error).message}). Nothing synced.`)
    return []
  }

  const sheets = createGoogleSheetsClient(config)
  const readStoredHashes = createMedusaStoredSyncHashReader(container)
  return SHEET_SUPPLIER_TABS.map(({ tabName, adapter }) => ({
    name: tabName,
    adapter,
    context: { uploadImage: async (ref) => ref },
    io: createSheetSupplierTabIO({ sheets, tabName, readStoredHashes }),
  }))
}
