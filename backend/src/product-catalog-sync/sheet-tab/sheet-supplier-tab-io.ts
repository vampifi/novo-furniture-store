/**
 * The SupplierTabIO for a Supplier Tab kept in a Google Sheet (ADR 0007). Row 1 is the header,
 * and every column is found by its header text, so the business owner can reorder columns and
 * add repeated column groups (Option N, Image N URL, Attribute N) freely.
 *
 * Each data row becomes a RawRow keyed by its normalised header (see `headerKey`), which the
 * passthrough adapter (./passthrough-adapter.ts) reads.
 */
import type { CellValue, GoogleSheetsClient, SheetRangeValues } from "../../lib/google-sheets"
import { isIncompletePlaceholderSku } from "../row-reconciliation"
import type { ExistingSheetRow } from "../row-reconciliation"
import type { SupplierTabIO } from "../sync-cycle"
import type { CanonicalProduct, RawRow } from "../types"
import { rowToCanonicalProduct } from "./passthrough-adapter"

export type SheetsReadWrite = Pick<GoogleSheetsClient, "batchRead" | "batchWrite">

export type CreateSheetSupplierTabIOInput = {
  sheets: SheetsReadWrite
  tabName: string
  /** The sync hash Medusa stores for each SKU (variant.metadata.sync_hash, ADR 0006). */
  readStoredHashes: (skus: string[]) => Promise<Map<string, string>>
}

/** A header's matching key: letter case and surrounding or repeated spaces are ignored (ADR 0007). */
export function headerKey(header: unknown): string {
  return String(header ?? "").trim().replace(/\s+/g, " ").toLowerCase()
}

/** The columns the sync can't work without: row identity and where results are written. */
const REQUIRED_HEADERS = ["Product Handle", "SKU", "Supplier SKU", "Sync Status", "Last Synced At"]

/** Checks the header row before anything is read or written, throwing on the first problem. */
function checkHeader(tabName: string, keys: string[]): void {
  const named = keys.filter((key) => key !== "")
  const duplicate = named.find((key, index) => named.indexOf(key) !== index)
  if (duplicate !== undefined) {
    throw new Error(`${tabName}: column "${duplicate}" appears more than once`)
  }
  for (const required of REQUIRED_HEADERS) {
    if (!keys.includes(headerKey(required))) {
      throw new Error(`${tabName}: column "${required}" not found`)
    }
  }
  for (const key of named) {
    const option = /^(supplier )?option (\d+) (name|value)$/.exec(key)
    if (!option) continue
    const [, supplier, slot, half] = option
    const otherHalf = half === "name" ? "value" : "name"
    if (!keys.includes(`${supplier ?? ""}option ${slot} ${otherHalf}`)) {
      const label = (h: string) => `${supplier ? "Supplier " : ""}Option ${slot} ${h === "name" ? "Name" : "Value"}`
      throw new Error(
        `${tabName}: column "${label(otherHalf)}" not found (${label(half)} has no matching ${otherHalf === "name" ? "Name" : "Value"} column)`
      )
    }
  }
}

/**
 * The supplier column each seeded Business-Owned column is filled from when blank (Seeding).
 * SKU and Product Handle are derived instead, so they come from the product itself.
 */
function seedSourceKey(key: string): string | null {
  const fixed: Record<string, string> = {
    "product title": "supplier title",
    subtitle: "supplier subtitle",
    description: "supplier description",
    "retail price": "supplier cost",
  }
  if (fixed[key]) return fixed[key]
  const option = /^option (\d+) (name|value)$/.exec(key)
  if (option) return `supplier option ${option[1]} ${option[2]}`
  const attribute = /^attribute (\d+) value$/.exec(key)
  if (attribute) return `supplier attribute ${attribute[1]} value`
  return null
}

type ReadRow = { sheetRow: number; raw: RawRow }

export function createSheetSupplierTabIO({ sheets, tabName, readStoredHashes }: CreateSheetSupplierTabIOInput): SupplierTabIO {
  // What the last read saw, so write-back finds each column by header and each row by key.
  let keys: string[] = []
  let readRows: ReadRow[] = []

  const rowForProduct = (product: CanonicalProduct): ReadRow | undefined =>
    (product.supplierSku ? readRows.find(({ raw }) => raw["supplier sku"] === product.supplierSku) : undefined) ??
    readRows.find(({ raw }) => raw.sku === product.sku)

  const rowForAnchor = (anchor: string): ReadRow | undefined => {
    const batchPosition = /^batch position #(\d+)$/.exec(anchor)
    return batchPosition ? readRows[Number(batchPosition[1])] : readRows.find(({ raw }) => raw["supplier sku"] === anchor)
  }

  const cell = (row: ReadRow, header: string, value: CellValue): SheetRangeValues => ({
    range: `${quoteTabName(tabName)}!${columnLetter(keys.indexOf(headerKey(header)) + 1)}${row.sheetRow}`,
    values: [[value]],
  })

  /** Writes for the blank cells Seeding filled on this row (never a Deliberate Blank, which isn't blank). */
  const seededCells = (row: ReadRow, product: CanonicalProduct): SheetRangeValues[] =>
    keys.flatMap((key) => {
      if (row.raw[key] !== null) return []
      const value =
        key === "sku" ? product.sku : key === "product handle" ? product.productHandle : (() => {
          const source = seedSourceKey(key)
          return source ? row.raw[source] ?? null : null
        })()
      return value === null || value === undefined ? [] : [cell(row, key, value)]
    })

  return {
    async readCurrentRows() {
      const [range] = await sheets.batchRead([quoteTabName(tabName)])
      const [header = [], ...dataRows] = range?.values ?? []
      keys = header.map(headerKey)
      checkHeader(tabName, keys)

      readRows = dataRows.flatMap((cells, index) => {
        if (!cells.some((value) => value !== "" && value !== null)) return []
        const raw: RawRow = {}
        keys.forEach((key, column) => {
          const value = cells[column]
          raw[key] = value === undefined || value === null || value === "" ? null : (value as string | number)
        })
        return [{ sheetRow: index + 2, raw }]
      })
      const rawRows = readRows.map(({ raw }) => raw)

      // ADR 0006: an existing row is the Sheet's current state, read through the same mapping the
      // passthrough adapter applies; only its hash comes from Medusa.
      const skuOf = (raw: RawRow) => (typeof raw.sku === "string" && raw.sku.trim() !== "" ? raw.sku : null)
      const skus = rawRows.map(skuOf).filter((sku): sku is string => sku !== null && !isIncompletePlaceholderSku(sku))
      const hashBySku = skus.length > 0 ? await readStoredHashes(skus) : new Map<string, string>()

      const existingRows: ExistingSheetRow[] = rawRows.flatMap((raw) => {
        const sku = skuOf(raw)
        const storedHash = sku ? hashBySku.get(sku) : undefined
        const result = storedHash ? rowToCanonicalProduct(raw, sku as string) : null
        return result?.ok ? [{ product: result.product, adapterFieldsHash: storedHash as string }] : []
      })

      return { existingRows, rawRows }
    },
    async writeBack(outcome) {
      const writes: SheetRangeValues[] = []

      for (const blocked of outcome.blockedRows) {
        const row = blocked.product ? rowForProduct(blocked.product) : rowForAnchor(blocked.anchor)
        if (!row) continue
        writes.push(cell(row, "Sync Status", blocked.status), ...(blocked.product ? seededCells(row, blocked.product) : []))
      }
      for (const synced of outcome.syncedRows) {
        const row = rowForProduct(synced.product)
        if (!row) continue
        writes.push(
          cell(row, "Sync Status", synced.writeBack.status),
          cell(row, "Last Synced At", synced.writeBack.lastSyncedAt.toISOString()),
          ...seededCells(row, synced.product)
        )
      }

      if (writes.length > 0) {
        await sheets.batchWrite(writes)
      }
    },
  }
}

function quoteTabName(tabName: string): string {
  return /^[A-Za-z0-9_]+$/.test(tabName) ? tabName : `'${tabName.replace(/'/g, "''")}'`
}

function columnLetter(oneBasedIndex: number): string {
  let letters = ""
  for (let n = oneBasedIndex; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters
  }
  return letters
}
