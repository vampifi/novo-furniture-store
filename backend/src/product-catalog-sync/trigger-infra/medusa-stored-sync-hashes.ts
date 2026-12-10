/**
 * Reads the sync hash Medusa stores on each variant (variant.metadata.sync_hash, ADR 0006), for
 * a Sheet-backed Supplier Tab to pair with the Sheet's current rows.
 */
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaContainer } from "@medusajs/framework/types"

export function createMedusaStoredSyncHashReader(container: MedusaContainer) {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)

  return async (skus: string[]): Promise<Map<string, string>> => {
    const { data: variants } = await query.graph({
      entity: "product_variant",
      fields: ["sku", "metadata"],
      filters: { sku: skus },
    })
    const hashBySku = new Map<string, string>()
    for (const variant of variants) {
      const hash = (variant.metadata as Record<string, unknown> | null)?.sync_hash
      if (typeof hash === "string" && variant.sku) {
        hashBySku.set(variant.sku, hash)
      }
    }
    return hashBySku
  }
}
