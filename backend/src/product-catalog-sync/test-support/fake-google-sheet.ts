/**
 * An in-memory stand-in for GoogleSheetsClient's batchRead/batchWrite (lib/google-sheets), so the
 * Sheet-backed Supplier Tab can be tested against real A1 ranges without the Google API.
 *
 * Supports the range shapes the Sync Engine uses: a whole tab (`Sheet1` or `'My Tab'`) for reads,
 * and a single cell or single-row span (`Sheet1!B5`, `Sheet1!A5:C5`) for writes. Like the real
 * API, a read trims trailing empty cells and rows.
 */
import type { CellValue, SheetRangeResult, SheetRangeValues } from "../../lib/google-sheets"

export type FakeGoogleSheet = {
  batchRead(ranges: string[]): Promise<SheetRangeResult[]>
  batchWrite(updates: SheetRangeValues[]): Promise<unknown>
  /** The tab's current grid, for assertions. */
  tab(name: string): CellValue[][]
  /** Changes the grid directly, as a person editing the Sheet would. */
  setTab(name: string, rows: CellValue[][]): void
}

export function createFakeGoogleSheet(tabs: Record<string, CellValue[][]>): FakeGoogleSheet {
  const grids = new Map(Object.entries(tabs).map(([name, rows]) => [name, rows.map((row) => [...row])]))

  const gridFor = (tabName: string): CellValue[][] => {
    const grid = grids.get(tabName)
    if (!grid) {
      throw new Error(`Unable to parse range: ${tabName}`)
    }
    return grid
  }

  return {
    async batchRead(ranges) {
      return ranges.map((range) => {
        const { tabName, cells } = parseRange(range)
        if (cells) {
          throw new Error(`fake-google-sheet only supports whole-tab reads, got ${range}`)
        }
        return { range, values: trimmed(gridFor(tabName)) }
      })
    },
    async batchWrite(updates) {
      for (const { range, values } of updates) {
        const { tabName, cells } = parseRange(range)
        if (!cells) {
          throw new Error(`fake-google-sheet only supports cell writes, got ${range}`)
        }
        const grid = gridFor(tabName)
        values.forEach((rowValues, rowOffset) => {
          const rowIndex = cells.row + rowOffset
          while (grid.length <= rowIndex) grid.push([])
          rowValues.forEach((value, columnOffset) => {
            const columnIndex = cells.column + columnOffset
            while (grid[rowIndex].length <= columnIndex) grid[rowIndex].push("")
            grid[rowIndex][columnIndex] = value
          })
        })
      }
      return {}
    },
    tab: (name) => trimmed(gridFor(name)),
    setTab: (name, rows) => {
      grids.set(name, rows.map((row) => [...row]))
    },
  }
}

function parseRange(range: string): { tabName: string; cells: { row: number; column: number } | null } {
  const match = /^(?:'((?:[^']|'')+)'|([^!']+))(?:!([A-Z]+)(\d+)(?::[A-Z]+\d+)?)?$/.exec(range)
  if (!match) {
    throw new Error(`Unable to parse range: ${range}`)
  }
  const tabName = match[1] !== undefined ? match[1].replace(/''/g, "'") : match[2]
  if (!match[3]) {
    return { tabName, cells: null }
  }
  const column = [...match[3]].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1
  return { tabName, cells: { row: Number(match[4]) - 1, column } }
}

function trimmed(grid: CellValue[][]): CellValue[][] {
  const isEmpty = (cell: CellValue) => cell === "" || cell === null || cell === undefined
  const rows = grid.map((row) => {
    let end = row.length
    while (end > 0 && isEmpty(row[end - 1])) end--
    return row.slice(0, end)
  })
  let last = rows.length
  while (last > 0 && rows[last - 1].length === 0) last--
  return rows.slice(0, last)
}
