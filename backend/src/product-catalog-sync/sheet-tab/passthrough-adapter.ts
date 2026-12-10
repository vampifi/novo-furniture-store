/**
 * The Supplier Adapter for a tab whose rows are already Canonical Products, typed in by hand (the
 * manual-entry case) rather than produced from a Supplier Pack. Beyond type-casting it only does
 * the checks every adapter must (spec §6: Product Title and Retail Price are required) and
 * Seeding: a blank Business-Owned Field takes its supplier counterpart's value.
 *
 * Reads RawRows keyed by normalised header text (see sheet-supplier-tab-io.ts's `headerKey`).
 * The same mapping also rebuilds `existingRows` from the Sheet (ADR 0006).
 */
import { isNonEmptyString, isPositiveNumber } from "../validation"
import type { AdapterRowResult, CanonicalProduct, RawRow, SupplierAdapter } from "../types"

export const passthroughAdapter: SupplierAdapter = async (rows) =>
  rows.map((row, batchPosition) => rowToCanonicalProduct(row, str(row["supplier sku"]) ?? `batch position #${batchPosition}`))

export function rowToCanonicalProduct(row: RawRow, anchor: string): AdapterRowResult {
  const supplierSku = str(row["supplier sku"])

  const productTitle = seeded(row["product title"], row["supplier title"])
  if (!productTitle) {
    return { ok: false, anchor, error: "Product Title is required" }
  }
  const retailPrice = isDeliberateBlank(row["retail price"]) ? null : num(row["retail price"]) ?? num(row["supplier cost"])
  if (retailPrice === null) {
    return { ok: false, anchor, error: "Retail Price must be a positive number" }
  }

  const sku = str(row.sku) ?? (supplierSku ? `man_${supplierSku}` : "man_")
  const productHandle = str(row["product handle"]) ?? productTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-")

  const product: CanonicalProduct = {
    productHandle,
    sku,
    supplierSku,
    supplierTitle: str(row["supplier title"]) ?? productTitle,
    productTitle,
    supplierSubtitle: str(row["supplier subtitle"]),
    subtitle: seeded(row.subtitle, row["supplier subtitle"]),
    supplierDescription: str(row["supplier description"]),
    description: seeded(row.description, row["supplier description"]),
    supplierCost: num(row["supplier cost"]),
    retailPrice,
    variantOptions: slotsWith(row, /^option (\d+) name$/).flatMap((slot) => {
      const supplierName = str(row[`supplier option ${slot} name`])
      const supplierValue = str(row[`supplier option ${slot} value`])
      const name = seeded(row[`option ${slot} name`], supplierName)
      if (!name) {
        return []
      }
      return [
        {
          supplierOptionName: supplierName ?? "",
          supplierOptionValue: supplierValue ?? "",
          optionName: name,
          optionValue: seeded(row[`option ${slot} value`], supplierValue) ?? "",
        },
      ]
    }),
    imageUrls: slotsWith(row, /^image (\d+) url$/)
      .map((slot) => str(row[`image ${slot} url`]))
      .filter((url): url is string => url !== null),
    variantImageUrls: str(row["variant image url"]) ? [str(row["variant image url"]) as string] : [],
    weight: num(row.weight),
    length: num(row.length),
    width: num(row.width),
    height: num(row.height),
    hsCode: str(row["hs code"]),
    originCountry: str(row["origin country"]),
    midCode: str(row["mid code"]),
    upc: str(row.upc),
    ean: str(row.ean),
    customAttributes: slotsWith(row, /^attribute (\d+) key$/).flatMap((slot) => {
      const attributeKey = str(row[`attribute ${slot} key`])
      if (!attributeKey) {
        return []
      }
      const supplierValue = str(row[`supplier attribute ${slot} value`])
      const visible = row[`attribute ${slot} visible`]
      return [
        {
          attributeKey,
          attributeCategoryId: str(row[`attribute ${slot} category id`]) ?? "",
          supplierAttributeValue: supplierValue ?? "",
          attributeValue: seeded(row[`attribute ${slot} value`], supplierValue) ?? "",
          attributeVisible: isBlank(visible) ? true : bool(visible),
        },
      ]
    }),
    status: (str(row.status)?.toLowerCase() as CanonicalProduct["status"]) ?? "draft",
    productTags: list(row["product tags"]),
    productCategories: list(row["product categories"]),
    collectionId: str(row["collection id"]),
    typeId: str(row["type id"]),
    shippingProfileId: str(row["shipping profile id"]),
    salesChannel: str(row["sales channel"]),
    discountable: isBlank(row.discountable) ? true : bool(row.discountable),
  }

  return { ok: true, product }
}

/**
 * The slot numbers of a repeated column group present in the tab, in order. A RawRow has a key
 * for every column in the tab, blank or not, so a key's presence means the column exists (ADR
 * 0007: Option N exists only where the business Option N columns do).
 */
function slotsWith(row: RawRow, pattern: RegExp): number[] {
  return Object.keys(row)
    .map((key) => pattern.exec(key)?.[1])
    .filter((slot): slot is string => slot !== undefined)
    .map(Number)
    .sort((a, b) => a - b)
}

/** A Business-Owned Field marked `-`: left empty on purpose, so Seeding never fills it (ADR 0007). */
function isDeliberateBlank(v: RawRow[string] | undefined): boolean {
  return typeof v === "string" && v.trim() === "-"
}

/** Seeding: a Business-Owned Field's own value, or its supplier counterpart's when it is blank. */
function seeded(business: RawRow[string] | undefined, supplier: RawRow[string] | undefined): string | null {
  return isDeliberateBlank(business) ? null : str(business) ?? str(supplier)
}

function isBlank(v: RawRow[string] | undefined): boolean {
  return v === null || v === undefined
}
function str(v: RawRow[string] | undefined): string | null {
  if (typeof v === "number") return String(v)
  return isNonEmptyString(v) ? v : null
}
function num(v: RawRow[string] | undefined): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : null
  return n !== null && isPositiveNumber(n) ? n : null
}
function list(v: RawRow[string] | undefined): string[] {
  return isNonEmptyString(v) ? v.split(",").map((s) => s.trim()).filter(Boolean) : []
}
function bool(v: RawRow[string] | undefined): boolean {
  return String(v).trim().toUpperCase() === "TRUE"
}
