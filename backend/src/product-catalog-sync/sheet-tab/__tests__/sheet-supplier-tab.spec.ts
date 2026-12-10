import type { CellValue } from "../../../lib/google-sheets"
import { createFakeGoogleSheet } from "../../test-support/fake-google-sheet"
import { createSheetSupplierTabIO } from "../sheet-supplier-tab-io"
import { passthroughAdapter } from "../passthrough-adapter"
import type { CanonicalProduct } from "../../types"

const noStoredHashes = async () => new Map<string, string>()
const context = { uploadImage: async (ref: string) => ref }

/** Builds a tab from one header row and rows given as header -> value, in the header's order. */
function tab(header: string[], ...rows: Record<string, CellValue>[]): CellValue[][] {
  return [header, ...rows.map((row) => header.map((column) => row[column] ?? ""))]
}

async function readProducts(grid: CellValue[][]) {
  const sheets = createFakeGoogleSheet({ Sheet1: grid })
  const io = createSheetSupplierTabIO({ sheets, tabName: "Sheet1", readStoredHashes: noStoredHashes })
  const { rawRows } = await io.readCurrentRows()
  return passthroughAdapter(rawRows, context)
}

const trimEnd = (cells: CellValue[]) => {
  let end = cells.length
  while (end > 0 && (cells[end - 1] === "" || cells[end - 1] === null)) end--
  return cells.slice(0, end)
}

const okProduct = (result: { ok: boolean }) => (result as { ok: true; product: CanonicalProduct }).product

describe("Sheet-backed Supplier Tab", () => {
  it("reads each field from the column with its header, whatever order the columns are in", async () => {
    const header = ["Retail Price", "Sync Status", "Product Title", "Supplier SKU", "Last Synced At", "SKU", "Product Handle"]
    const [result] = await readProducts(
      tab(header, { "Supplier SKU": "sku-101", "Product Title": "Oak Dining Table", "Retail Price": 899.99 })
    )

    expect(result.ok).toBe(true)
    expect(okProduct(result)).toMatchObject({
      supplierSku: "sku-101",
      sku: "man_sku-101",
      productTitle: "Oak Dining Table",
      productHandle: "oak-dining-table",
      retailPrice: 899.99,
    })
  })

  it("matches headers ignoring letter case and surrounding spaces, but nothing looser", async () => {
    const header = [" product title ", "RETAIL  PRICE", "Supplier SKU", "Price", "SKU", "Product Handle", "Sync Status", "Last Synced At"]
    const [result] = await readProducts(
      tab(header, { "Supplier SKU": "sku-101", " product title ": "Oak Dining Table", "RETAIL  PRICE": 899.99, Price: 5 })
    )

    expect(okProduct(result)).toMatchObject({ productTitle: "Oak Dining Table", retailPrice: 899.99 })
  })

  async function readError(grid: CellValue[][]): Promise<string> {
    const sheets = createFakeGoogleSheet({ Sheet1: grid })
    const io = createSheetSupplierTabIO({ sheets, tabName: "Sheet1", readStoredHashes: noStoredHashes })
    return io.readCurrentRows().then(
      () => "no error",
      (error: Error) => error.message
    )
  }

  it("refuses to read a tab missing a column the sync needs, naming it", async () => {
    const header = ["Product Handle", "SKU", "Product Title", "Retail Price", "Sync Status", "Last Synced At"]

    expect(await readError(tab(header, { SKU: "man_1", "Product Title": "Oak", "Retail Price": 10 }))).toBe(
      'Sheet1: column "Supplier SKU" not found'
    )
  })

  it("refuses to read a tab with the same header twice, naming it", async () => {
    const header = ["Product Handle", "SKU", "Supplier SKU", "Retail Price", "Product Title", "retail price ", "Sync Status", "Last Synced At", ""]
    const grid = tab(header, { "Supplier SKU": "s1", "Product Title": "Oak", "Retail Price": 10 })

    expect(await readError(grid)).toBe('Sheet1: column "retail price" appears more than once')
  })

  it("refuses to read an option Name column without its Value column, or the reverse", async () => {
    const base = ["Product Handle", "SKU", "Supplier SKU", "Product Title", "Retail Price", "Sync Status", "Last Synced At"]
    const row = { "Supplier SKU": "s1", "Product Title": "Oak", "Retail Price": 10 }

    expect(await readError(tab([...base, "Option 3 Name"], row))).toBe(
      'Sheet1: column "Option 3 Value" not found (Option 3 Name has no matching Value column)'
    )
    expect(await readError(tab([...base, "Supplier Option 2 Value"], row))).toBe(
      'Sheet1: column "Supplier Option 2 Name" not found (Supplier Option 2 Value has no matching Name column)'
    )
  })

  const BASE_HEADER = ["Product Handle", "SKU", "Supplier SKU", "Product Title", "Retail Price", "Sync Status", "Last Synced At"]
  const BASE_ROW = { "Supplier SKU": "s1", "Product Title": "Oak", "Retail Price": 10 }

  it("reads any number of option slots, but only where the business Option N columns exist", async () => {
    const header = [
      ...BASE_HEADER,
      "Supplier Option 1 Name", "Supplier Option 1 Value", "Option 1 Name", "Option 1 Value",
      "Supplier Option 2 Name", "Supplier Option 2 Value",
      "Option 3 Name", "Option 3 Value",
    ]
    const [result] = await readProducts(
      tab(header, {
        ...BASE_ROW,
        "Supplier Option 1 Name": "Colour", "Supplier Option 1 Value": "Walnut",
        "Supplier Option 2 Name": "Size", "Supplier Option 2 Value": "Large",
        "Option 3 Name": "Finish", "Option 3 Value": "Matte",
      })
    )

    expect(okProduct(result).variantOptions).toEqual([
      { supplierOptionName: "Colour", supplierOptionValue: "Walnut", optionName: "Colour", optionValue: "Walnut" },
      { supplierOptionName: "", supplierOptionValue: "", optionName: "Finish", optionValue: "Matte" },
    ])
  })

  it("reads any number of Image N URL and Attribute N columns", async () => {
    const attributeColumns = (n: number) => [
      `Attribute ${n} Key`, `Attribute ${n} Category Id`, `Supplier Attribute ${n} Value`, `Attribute ${n} Value`, `Attribute ${n} Visible`,
    ]
    const header = [...BASE_HEADER, "Image 1 URL", "Image 4 URL", "Image 2 URL", ...attributeColumns(1), ...attributeColumns(2)]
    const [result] = await readProducts(
      tab(header, {
        ...BASE_ROW,
        "Image 1 URL": "https://example.com/1.jpg", "Image 4 URL": "https://example.com/4.jpg",
        "Attribute 1 Key": "material", "Attribute 1 Category Id": "attrs", "Attribute 1 Value": "Oak",
        "Attribute 2 Key": "finish", "Attribute 2 Category Id": "attrs", "Supplier Attribute 2 Value": "Matte", "Attribute 2 Visible": "FALSE",
      })
    )

    expect(okProduct(result)).toMatchObject({
      imageUrls: ["https://example.com/1.jpg", "https://example.com/4.jpg"],
      customAttributes: [
        { attributeKey: "material", attributeCategoryId: "attrs", supplierAttributeValue: "", attributeValue: "Oak", attributeVisible: true },
        { attributeKey: "finish", attributeCategoryId: "attrs", supplierAttributeValue: "Matte", attributeValue: "Matte", attributeVisible: false },
      ],
    })
  })

  it("treats - as a Deliberate Blank that Seeding never fills, while a truly blank field is still seeded", async () => {
    const header = [
      ...BASE_HEADER, "Supplier Subtitle", "Subtitle", "Supplier Description", "Description",
      "Supplier Option 1 Name", "Supplier Option 1 Value", "Option 1 Name", "Option 1 Value",
      "Supplier Option 2 Name", "Supplier Option 2 Value", "Option 2 Name", "Option 2 Value",
    ]
    const [result] = await readProducts(
      tab(header, {
        ...BASE_ROW,
        "Supplier Subtitle": "Solid timber", Subtitle: "-",
        "Supplier Description": "A table.",
        "Supplier Option 1 Name": "Colour", "Supplier Option 1 Value": "Walnut",
        "Supplier Option 2 Name": "Size", "Supplier Option 2 Value": "Large", "Option 2 Name": " - ",
      })
    )

    expect(okProduct(result)).toMatchObject({
      subtitle: null,
      description: "A table.",
      variantOptions: [{ supplierOptionName: "Colour", supplierOptionValue: "Walnut", optionName: "Colour", optionValue: "Walnut" }],
    })
  })

  it("rejects a row whose Product Title is a Deliberate Blank, since a product needs a title", async () => {
    const header = [...BASE_HEADER, "Supplier Title"]
    const [result] = await readProducts(tab(header, { ...BASE_ROW, "Supplier Title": "Oak", "Product Title": "-" }))

    expect(result).toEqual({ ok: false, anchor: "s1", error: "Product Title is required" })
  })

  it("rebuilds existing rows from the Sheet's current values, for SKUs Medusa holds a sync hash for (ADR 0006)", async () => {
    const sheets = createFakeGoogleSheet({
      Sheet1: tab(
        BASE_HEADER,
        { ...BASE_ROW, SKU: "man_s1", "Retail Price": 25 },
        { ...BASE_ROW, "Supplier SKU": "s2", SKU: "man_s2" },
        { ...BASE_ROW, "Supplier SKU": "s3" }
      ),
    })
    const readStoredHashes = jest.fn(async () => new Map([["man_s1", "hash-1"]]))
    const io = createSheetSupplierTabIO({ sheets, tabName: "Sheet1", readStoredHashes })

    const { existingRows } = await io.readCurrentRows()

    expect(readStoredHashes).toHaveBeenCalledWith(["man_s1", "man_s2"])
    expect(existingRows).toEqual([
      { adapterFieldsHash: "hash-1", product: expect.objectContaining({ sku: "man_s1", supplierSku: "s1", retailPrice: 25 }) },
    ])
  })

  it("writes results into the columns found by header: status, Last Synced At, and blank cells Seeding filled", async () => {
    const header = ["Notes", "Sync Status", "Subtitle", "Supplier Subtitle", "Retail Price", "Supplier Cost", "Product Title",
      "Supplier SKU", "Last Synced At", "SKU", "Product Handle"]
    const grid = tab(
      header,
      { Notes: "call supplier", "Supplier SKU": "s1", "Product Title": "Oak", "Supplier Subtitle": "Solid timber", "Retail Price": 10, "Supplier Cost": 4 },
      { "Supplier SKU": "s2", "Supplier Cost": 4 }
    )
    const sheets = createFakeGoogleSheet({ Sheet1: grid })
    const io = createSheetSupplierTabIO({ sheets, tabName: "Sheet1", readStoredHashes: noStoredHashes })
    const { rawRows } = await io.readCurrentRows()
    const [synced, failed] = await passthroughAdapter(rawRows, context)
    const syncedAt = new Date("2026-12-10T09:00:00.000Z")

    await io.writeBack({
      tabName: "Sheet1",
      syncedRows: [{ product: okProduct(synced), writeBack: { status: "✓ Synced", lastSyncedAt: syncedAt } }],
      unchangedRows: [],
      blockedRows: [{ anchor: (failed as { anchor: string }).anchor, product: null, status: "✗ Product Title is required" }],
      applyOutcomes: [],
    })

    expect(sheets.tab("Sheet1")).toEqual([
      header,
      ["call supplier", "✓ Synced", "Solid timber", "Solid timber", 10, 4, "Oak", "s1", "2026-12-10T09:00:00.000Z", "man_s1", "oak"],
      ["", "✗ Product Title is required", "", "", "", 4, "", "s2"],
    ])
  })

  it("rejects a blank Retail Price rather than filling it from Supplier Cost (issue #33)", async () => {
    const [result] = await readProducts(tab([...BASE_HEADER, "Supplier Cost"], { ...BASE_ROW, "Retail Price": "", "Supplier Cost": 40 }))

    expect(result).toEqual({ ok: false, anchor: "s1", error: "Retail Price must be a positive number" })
  })

  it("seeds only the cells the product uses: not an option's value when its name is -, nor a keyless attribute's value (issue #33)", async () => {
    const header = [
      ...BASE_HEADER,
      "Supplier Option 1 Name", "Supplier Option 1 Value", "Option 1 Name", "Option 1 Value",
      "Supplier Option 2 Name", "Supplier Option 2 Value", "Option 2 Name", "Option 2 Value",
      "Attribute 1 Key", "Supplier Attribute 1 Value", "Attribute 1 Value",
    ]
    const sheets = createFakeGoogleSheet({
      Sheet1: tab(header, {
        ...BASE_ROW,
        "Supplier Option 1 Name": "Colour", "Supplier Option 1 Value": "Walnut",
        "Supplier Option 2 Name": "Size", "Supplier Option 2 Value": "Large", "Option 2 Name": "-",
        "Supplier Attribute 1 Value": "Oak",
      }),
    })
    const io = createSheetSupplierTabIO({ sheets, tabName: "Sheet1", readStoredHashes: noStoredHashes })
    const [product] = (await passthroughAdapter((await io.readCurrentRows()).rawRows, context)).map(okProduct)

    await io.writeBack({
      tabName: "Sheet1",
      syncedRows: [{ product, writeBack: { status: "✓ Synced", lastSyncedAt: new Date("2026-12-10T09:00:00.000Z") } }],
      unchangedRows: [],
      blockedRows: [],
      applyOutcomes: [],
    })

    const written = Object.fromEntries(header.map((column, i) => [column, sheets.tab("Sheet1")[1][i] ?? ""]))
    expect(written).toMatchObject({ "Option 1 Name": "Colour", "Option 1 Value": "Walnut", "Option 2 Name": "-", "Option 2 Value": "", "Attribute 1 Value": "" })
  })

  describe("write-back while people edit the Sheet (issue #30)", () => {
    const HEADER = ["Supplier SKU", "SKU", "Product Handle", "Product Title", "Retail Price", "Supplier Subtitle", "Subtitle", "Sync Status", "Last Synced At"]
    const syncedAt = new Date("2026-12-10T09:00:00.000Z")

    /** Reads the tab and runs the passthrough adapter, as the first half of a cycle does. */
    async function startCycle(grid: CellValue[][]) {
      const sheets = createFakeGoogleSheet({ Sheet1: grid })
      const io = createSheetSupplierTabIO({ sheets, tabName: "Sheet1", readStoredHashes: noStoredHashes })
      const { rawRows } = await io.readCurrentRows()
      const products = (await passthroughAdapter(rawRows, context)).map(okProduct)
      const synced = (product: CanonicalProduct) => ({ product, writeBack: { status: "✓ Synced", lastSyncedAt: syncedAt } })
      const writeSynced = (...rows: CanonicalProduct[]) =>
        io.writeBack({ tabName: "Sheet1", syncedRows: rows.map(synced), unchangedRows: [], blockedRows: [], applyOutcomes: [] })
      return { sheets, io, products, writeSynced }
    }

    const row = (supplierSku: string, extra: Record<string, CellValue> = {}) => ({
      "Supplier SKU": supplierSku, "Product Title": `Table ${supplierSku}`, "Retail Price": 10, "Supplier Subtitle": "Solid timber", ...extra,
    })

    it("doesn't overwrite a blank cell someone filled in during the cycle", async () => {
      const { sheets, products, writeSynced } = await startCycle(tab(HEADER, row("s1")))
      const edited = sheets.tab("Sheet1")
      edited[1][HEADER.indexOf("Subtitle")] = "Typed mid-cycle"
      sheets.setTab("Sheet1", edited)

      await writeSynced(products[0])

      expect(sheets.tab("Sheet1")[1]).toEqual(
        ["s1", "man_s1", "table-s1", "Table s1", 10, "Solid timber", "Typed mid-cycle", "✓ Synced", "2026-12-10T09:00:00.000Z"]
      )
    })

    it("finds each row where it is at write time, and skips a row deleted during the cycle", async () => {
      const { sheets, products, writeSynced } = await startCycle(tab(HEADER, row("s1"), row("s2"), row("s3")))
      const [, first, , third] = sheets.tab("Sheet1")
      const inserted = ["new-row", "", "", "Typed mid-cycle"]
      sheets.setTab("Sheet1", [HEADER, inserted, third, first]) // s2 deleted, s3 and s1 swapped, a row inserted above

      await writeSynced(...products)

      const statusBySupplierSku = Object.fromEntries(
        sheets.tab("Sheet1").slice(1).map((cells) => [cells[0], cells[HEADER.indexOf("Sync Status")] ?? ""])
      )
      expect(statusBySupplierSku).toEqual({ "new-row": "", s3: "✓ Synced", s1: "✓ Synced" })
      expect(sheets.tab("Sheet1")[1]).toEqual(inserted)
    })

    it("writes nothing, and says so, when the header row changed during the cycle", async () => {
      const { sheets, products, writeSynced } = await startCycle(tab(HEADER, row("s1")))
      const padded = sheets.tab("Sheet1").map((cells) => HEADER.map((_, column) => cells[column] ?? ""))
      const moved = padded.map(([first, ...rest]) => [...rest, first]) // Supplier SKU moved to the end
      sheets.setTab("Sheet1", moved)

      const error = await writeSynced(products[0]).then(() => "no error", (e: Error) => e.message)

      expect(error).toBe("Sheet1: columns changed during the sync cycle, so nothing was written back this cycle")
      expect(sheets.tab("Sheet1")).toEqual(moved.map(trimEnd))
    })

    it("writes a row with no Supplier SKU or SKU where it now is, but not once it has been edited (issue #33)", async () => {
      const noKeys = { "Retail Price": 10 }
      const failed = () => ({ anchor: "batch position #1", product: null, status: "✗ Product Title is required" })
      const statuses = (sheets: ReturnType<typeof createFakeGoogleSheet>) =>
        sheets.tab("Sheet1").map((cells) => cells[HEADER.indexOf("Sync Status")] ?? "")

      const moved = await startCycle(tab(HEADER, row("s1"), noKeys))
      const [header, ...rows] = moved.sheets.tab("Sheet1")
      moved.sheets.setTab("Sheet1", [header, ["s0"], ...rows]) // a keyed row inserted above both
      await moved.io.writeBack({ tabName: "Sheet1", syncedRows: [], unchangedRows: [], blockedRows: [failed()], applyOutcomes: [] })
      expect(statuses(moved.sheets)).toEqual(["Sync Status", "", "", "✗ Product Title is required"])

      const edited = await startCycle(tab(HEADER, row("s1"), noKeys))
      edited.sheets.setTab("Sheet1", [...edited.sheets.tab("Sheet1").slice(0, 2), ["", "", "", "Now titled", 10]])
      await edited.io.writeBack({ tabName: "Sheet1", syncedRows: [], unchangedRows: [], blockedRows: [failed()], applyOutcomes: [] })
      expect(statuses(edited.sheets)).toEqual(["Sync Status", "", ""])
    })

    it("writes a duplicate Supplier SKU's status to every row that has it", async () => {
      const { sheets, io, products } = await startCycle(tab(HEADER, row("s1", { SKU: "man_s1" }), row("s1"), row("s2")))
      const status = '✗ Supplier SKU "s1" appears on 2 rows'

      await io.writeBack({
        tabName: "Sheet1",
        syncedRows: [],
        unchangedRows: [],
        blockedRows: products.slice(0, 2).map((product) => ({ anchor: product.sku, product, status })),
        applyOutcomes: [],
      })

      expect(sheets.tab("Sheet1").map((cells) => cells[HEADER.indexOf("Sync Status")] ?? "")).toEqual(["Sync Status", status, status, ""])
    })

    it("reports how many cells it wrote: none when every row already says ✓ Synced (issue #33)", async () => {
      const { io, products } = await startCycle(tab(HEADER, row("s1", { "Sync Status": "✓ Synced" }), row("s2")))
      const outcome = (unchangedRows: typeof products) => ({ tabName: "Sheet1", syncedRows: [], unchangedRows, blockedRows: [], applyOutcomes: [] })

      expect(await io.writeBack(outcome([products[0]]))).toBe(0)
      expect(await io.writeBack(outcome(products))).toBe(1)
    })

    it("marks a row that already matches Medusa as synced, keeping its Last Synced At", async () => {
      const stale = { "Sync Status": "⚠ Option \"Size\" is blank", "Last Synced At": "2026-11-12T12:50:20.000Z" }
      const { sheets, io, products } = await startCycle(tab(HEADER, row("s1", { SKU: "man_s1", ...stale })))

      await io.writeBack({ tabName: "Sheet1", syncedRows: [], unchangedRows: products, blockedRows: [], applyOutcomes: [] })

      const [cells] = sheets.tab("Sheet1").slice(1)
      expect([cells[HEADER.indexOf("Sync Status")], cells[HEADER.indexOf("Last Synced At")]]).toEqual(["✓ Synced", "2026-11-12T12:50:20.000Z"])
    })

    it("finds a row with no Supplier SKU or SKU by its contents, even after a row is inserted above it (issue #33)", async () => {
      const keyless = { "Product Title": "Half-entered table", "Retail Price": 20 }
      const { sheets, io, products } = await startCycle(tab(HEADER, row("s1"), keyless))
      const [header, ...rows] = sheets.tab("Sheet1")
      sheets.setTab("Sheet1", [header, ["", "", "", "Another half-entered table", 30], ...rows]) // a keyless row inserted above both
      const needsSku = products[1]

      await io.writeBack({
        tabName: "Sheet1",
        syncedRows: [],
        unchangedRows: [],
        blockedRows: [{ anchor: needsSku.sku, product: needsSku, status: "⚠ Needs SKU" }],
        applyOutcomes: [],
      })

      expect(sheets.tab("Sheet1").map((cells) => [cells[HEADER.indexOf("Product Title")], cells[HEADER.indexOf("Sync Status")] ?? ""])).toEqual([
        ["Product Title", "Sync Status"],
        ["Another half-entered table", ""],
        ["Table s1", ""],
        ["Half-entered table", "⚠ Needs SKU"],
      ])
    })
  })
})
