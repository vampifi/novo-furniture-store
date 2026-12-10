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
import { seedFor } from "./seeded-columns"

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

const SYNCED_STATUS = "✓ Synced"

type ReadRow = { sheetRow: number; raw: RawRow }

export function createSheetSupplierTabIO({ sheets, tabName, readStoredHashes }: CreateSheetSupplierTabIOInput): SupplierTabIO {
  // What the cycle's read saw: the Seeding source values, and the header to compare at write time.
  let keys: string[] = []
  let readRows: ReadRow[] = []

  const readTab = async () => {
    const [range] = await sheets.batchRead([quoteTabName(tabName)])
    return parseTab(range?.values ?? [])
  }

  /**
   * The rows holding this product, by Supplier SKU then SKU. Usually one; every row sharing the
   * Supplier SKU when it is duplicated, since those rows can't be told apart (ADR 0007).
   */
  const findAllByProduct = (rows: ReadRow[], product: CanonicalProduct): ReadRow[] => {
    const bySupplierSku = product.supplierSku ? rows.filter(({ raw }) => raw["supplier sku"] === product.supplierSku) : []
    return bySupplierSku.length > 0 ? bySupplierSku : rows.filter(({ raw }) => raw.sku === product.sku).slice(0, 1)
  }

  const findByProduct = (rows: ReadRow[], product: CanonicalProduct): ReadRow | undefined => {
    const found = findAllByProduct(rows, product)
    return found.length === 1 ? found[0] : undefined
  }

  /** Where a row the cycle read is now: the read row (for Seeding sources) and the current rows holding it. */
  type Located = { read: ReadRow | undefined; now: ReadRow[] }

  /**
   * A row with neither Supplier SKU nor SKU is found by its contents (ignoring the cells the sync
   * writes), so it is still found after an insert above it moves it, and an edited one is left for
   * the next cycle rather than risk writing onto someone else's row (#33).
   */
  const locateKeyless = (read: ReadRow | undefined, current: ReadRow[]): Located => ({
    read,
    now: read ? current.filter((row) => !hasKey(row) && sameContent(row, read)) : [],
  })

  const locateProduct = (product: CanonicalProduct, current: ReadRow[]): Located => {
    if (findAllByProduct(readRows, product).length > 0) {
      return { read: findByProduct(readRows, product), now: findAllByProduct(current, product) }
    }
    // A keyless row: no key to look it up by, so find the read row this product came from.
    const productText = JSON.stringify(product)
    const read = readRows.find((row) => {
      if (hasKey(row)) return false
      const mapped = rowToCanonicalProduct(row.raw, "")
      return mapped.ok && JSON.stringify(mapped.product) === productText
    })
    return locateKeyless(read, current)
  }

  /** A row the adapter rejected, by its anchor: its Supplier SKU, or its position in the read (spec §6). */
  const locateAnchor = (anchor: string, current: ReadRow[]): Located => {
    const batchPosition = /^batch position #(\d+)$/.exec(anchor)
    if (!batchPosition) {
      const matching = (rows: ReadRow[]) => rows.filter(({ raw }) => raw["supplier sku"] === anchor)
      return { read: matching(readRows)[0], now: matching(current) }
    }
    const read = readRows[Number(batchPosition[1])]
    if (read?.raw.sku != null) return { read, now: current.filter(({ raw }) => raw.sku === read.raw.sku) }
    return locateKeyless(read, current)
  }

  const cell = (sheetRow: number, header: string, value: CellValue): SheetRangeValues => ({
    range: `${quoteTabName(tabName)}!${columnLetter(keys.indexOf(headerKey(header)) + 1)}${sheetRow}`,
    values: [[value]],
  })

  /**
   * Writes for the cells Seeding filled: blank when the cycle read them and still blank now, so
   * nothing typed in the meantime is lost (ADR 0007). A Deliberate Blank is never blank.
   */
  const seededCells = (read: ReadRow, current: ReadRow, product: CanonicalProduct): SheetRangeValues[] =>
    keys.flatMap((key) => {
      if (read.raw[key] !== null || current.raw[key] !== null) return []
      const value = key === "sku" ? product.sku : key === "product handle" ? product.productHandle : seedFor(read.raw, key)
      return value === null || value === undefined ? [] : [cell(current.sheetRow, key, value)]
    })

  return {
    async readCurrentRows() {
      ;({ keys, rows: readRows } = await readTab())
      checkHeader(tabName, keys)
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
      // Re-read just before writing, so rows are found where they are now (ADR 0007).
      const current = await readTab()
      if (current.keys.join("\u0000") !== keys.join("\u0000")) {
        // Columns moved since the read: every column position below would be stale. Medusa may
        // already be updated; the next cycle finds those rows unchanged and marks them synced.
        throw new HeaderChangedDuringCycleError(tabName)
      }
      const writes: SheetRangeValues[] = []

      for (const blocked of outcome.blockedRows) {
        const { read, now } = blocked.product
          ? locateProduct(blocked.product, current.rows)
          : locateAnchor(blocked.anchor, current.rows)
        // Rows that can't be told apart get the status only: seeding one row's values into all of them would be a guess.
        if (read && blocked.product && now.length === 1) {
          writes.push(cell(now[0].sheetRow, "Sync Status", blocked.status), ...seededCells(read, now[0], blocked.product))
        } else {
          writes.push(...now.map((row) => cell(row.sheetRow, "Sync Status", blocked.status)))
        }
      }
      for (const synced of outcome.syncedRows) {
        const { read, now } = locateProduct(synced.product, current.rows)
        if (!read || now.length !== 1) continue
        writes.push(
          cell(now[0].sheetRow, "Sync Status", synced.writeBack.status),
          cell(now[0].sheetRow, "Last Synced At", synced.writeBack.lastSyncedAt.toISOString()),
          ...seededCells(read, now[0], synced.product)
        )
      }

      // Rows that already match Medusa: confirm the status (clearing a stale ⚠), keep Last Synced At.
      for (const product of outcome.unchangedRows) {
        const now = findByProduct(current.rows, product)
        if (now && now.raw["sync status"] !== SYNCED_STATUS) {
          writes.push(cell(now.sheetRow, "Sync Status", SYNCED_STATUS))
        }
      }

      if (writes.length > 0) {
        await sheets.batchWrite(writes)
      }
      return writes.length
    },
  }
}

const WRITTEN_BY_SYNC = new Set(["sync status", "last synced at"])

function hasKey({ raw }: ReadRow): boolean {
  return raw["supplier sku"] !== null || raw.sku !== null
}

/** Whether two rows hold the same values, ignoring the cells the sync itself writes. */
function sameContent(a: ReadRow, b: ReadRow): boolean {
  const keys = new Set([...Object.keys(a.raw), ...Object.keys(b.raw)].filter((key) => !WRITTEN_BY_SYNC.has(key)))
  return [...keys].every((key) => (a.raw[key] ?? null) === (b.raw[key] ?? null))
}

/** Write-back refused because the header row changed after the cycle read it (ADR 0007). */
export class HeaderChangedDuringCycleError extends Error {
  constructor(tabName: string) {
    super(`${tabName}: columns changed during the sync cycle, so nothing was written back this cycle`)
  }
}

/** A tab's header keys and non-blank data rows, each with its 1-based sheet row number. */
function parseTab(values: CellValue[][]): { keys: string[]; rows: ReadRow[] } {
  const [header = [], ...dataRows] = values
  const keys = header.map(headerKey)
  const rows = dataRows.flatMap((cells, index) => {
    if (!cells.some((value) => value !== "" && value !== null)) return []
    const raw: RawRow = {}
    keys.forEach((key, column) => {
      const value = cells[column]
      raw[key] = value === undefined || value === null || value === "" ? null : (value as string | number)
    })
    return [{ sheetRow: index + 2, raw }]
  })
  return { keys, rows }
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
