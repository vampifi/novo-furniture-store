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
      blockedRows: [{ anchor: (failed as { anchor: string }).anchor, product: null, status: "✗ Product Title is required" }],
      applyOutcomes: [],
    })

    expect(sheets.tab("Sheet1")).toEqual([
      header,
      ["call supplier", "✓ Synced", "Solid timber", "Solid timber", 10, 4, "Oak", "s1", "2026-12-10T09:00:00.000Z", "man_s1", "oak"],
      ["", "✗ Product Title is required", "", "", "", 4, "", "s2"],
    ])
  })
})
