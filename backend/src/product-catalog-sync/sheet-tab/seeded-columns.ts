/**
 * The one list of Business-Owned columns filled by Seeding (GLOSSARY.md): while blank, each takes
 * its supplier column's value, unless it holds a Deliberate Blank (`-`). The passthrough adapter
 * reads values through it, write-back uses it to fill blank cells, and the test-sheet setup uses
 * it for header notes, so adding a seeded column is one entry here (ADR 0007).
 *
 * Keys are normalised header text (sheet-supplier-tab-io.ts's `headerKey`). SKU and Product
 * Handle are derived rather than seeded, so they aren't listed.
 */
import { isNonEmptyString } from "../validation"
import type { RawRow } from "../types"

const DASH_NOTE = "Type - to leave this empty on purpose. Blank cells are filled from the supplier's column."

type SeededColumn = {
  /** Matches the business column's key, capturing the slot number of a repeated group. */
  pattern: RegExp
  supplierKey: (slot: string) => string
  /** Whether the row uses this column at all; a column it doesn't use is never seeded. */
  inUse?: (row: RawRow, slot: string) => boolean
  note: string
}

const SEEDED_COLUMNS: SeededColumn[] = [
  {
    pattern: /^product title$/,
    supplierKey: () => "supplier title",
    note: "Blank cells are filled from Supplier Title. A product always needs a title.",
  },
  { pattern: /^subtitle$/, supplierKey: () => "supplier subtitle", note: DASH_NOTE },
  { pattern: /^description$/, supplierKey: () => "supplier description", note: DASH_NOTE },
  {
    pattern: /^option (\d+) name$/,
    supplierKey: (slot) => `supplier option ${slot} name`,
    note: "Type - to leave this option off for this row. Blank cells are filled from the supplier's columns.",
  },
  {
    pattern: /^option (\d+) value$/,
    supplierKey: (slot) => `supplier option ${slot} value`,
    inUse: (row, slot) => seededValue(row, `option ${slot} name`) !== null,
    note: DASH_NOTE,
  },
  {
    pattern: /^attribute (\d+) value$/,
    supplierKey: (slot) => `supplier attribute ${slot} value`,
    inUse: (row, slot) => cellText(row[`attribute ${slot} key`]) !== null,
    note: DASH_NOTE,
  },
]

function seededColumnFor(key: string): { column: SeededColumn; slot: string } | null {
  for (const column of SEEDED_COLUMNS) {
    const match = column.pattern.exec(key)
    if (match) return { column, slot: match[1] ?? "" }
  }
  return null
}

/** A Business-Owned Field marked `-`: left empty on purpose, so Seeding never fills it. */
export function isDeliberateBlank(value: RawRow[string] | undefined): boolean {
  return typeof value === "string" && value.trim() === "-"
}

/** A cell's text (numbers included), or null when blank. */
export function cellText(value: RawRow[string] | undefined): string | null {
  if (typeof value === "number") return String(value)
  return isNonEmptyString(value) ? value : null
}

/**
 * A column's value after Seeding: its own value, or for a seeded column its supplier column's
 * value while blank. Null for a Deliberate Blank, or a seeded column the row doesn't use.
 */
export function seededValue(row: RawRow, key: string): string | null {
  if (isDeliberateBlank(row[key])) return null
  const own = cellText(row[key])
  if (own !== null) return own
  const seeded = seededColumnFor(key)
  if (!seeded || (seeded.column.inUse && !seeded.column.inUse(row, seeded.slot))) return null
  return cellText(row[seeded.column.supplierKey(seeded.slot)])
}

/** The value Seeding puts in this blank cell, or null when it isn't a seeded column or the row doesn't use it. */
export function seedFor(row: RawRow, key: string): string | null {
  return seededColumnFor(key) && row[key] === null ? seededValue(row, key) : null
}

/** The header note explaining `-`, for a seeded column's header (as typed, any case). */
export function seedingNoteFor(header: string): string | null {
  return seededColumnFor(header.trim().replace(/\s+/g, " ").toLowerCase())?.column.note ?? null
}
