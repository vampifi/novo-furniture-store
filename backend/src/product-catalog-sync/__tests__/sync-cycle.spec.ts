import { runSupplierTabSyncCycle } from "../sync-cycle"
import type { SupplierTabDefinition, SupplierTabIO } from "../sync-cycle"
import { checkProductLevelFieldConsistency } from "../product-level-consistency"
import type { ExistingSheetRow } from "../row-reconciliation"
import { hashCanonicalProduct } from "../row-reconciliation"
import type { AdapterContext, AdapterRowResult, CanonicalProduct, RawRow, SupplierAdapter } from "../types"

// Wraps the real implementation in a jest.fn() so one test below can assert call count, without
// changing behavior for every other test in this file (jest.config.js's `clearMocks: true` resets
// the call count between tests). See "computes product-level field consistency exactly once..."
jest.mock("../product-level-consistency", () => {
  const actual = jest.requireActual("../product-level-consistency")
  return { ...actual, checkProductLevelFieldConsistency: jest.fn(actual.checkProductLevelFieldConsistency) }
})

/**
 * Minimal CanonicalProduct factory - mirrors the sibling modules' makeProduct so every test only
 * overrides what it cares about.
 */
function makeProduct(overrides: Partial<CanonicalProduct> = {}): CanonicalProduct {
  return {
    productHandle: "oak-dining-table",
    sku: "acm_abc-123",
    supplierSku: "ABC-123",
    supplierTitle: "Oak Dining Table",
    productTitle: "Oak Dining Table",
    supplierSubtitle: null,
    subtitle: null,
    supplierDescription: null,
    description: null,
    supplierCost: 100,
    retailPrice: 250,
    variantOptions: [],
    imageUrls: [],
    variantImageUrls: [],
    weight: null,
    length: null,
    width: null,
    height: null,
    hsCode: null,
    originCountry: null,
    midCode: null,
    upc: null,
    ean: null,
    customAttributes: [],
    status: "draft",
    productTags: [],
    productCategories: [],
    collectionId: null,
    typeId: null,
    shippingProfileId: null,
    salesChannel: null,
    discountable: true,
    // Each row has its own Supplier SKU, as in a real tab: rows sharing one are blocked (issue #30).
    ...(overrides.sku && !("supplierSku" in overrides) ? { supplierSku: `SUP-${overrides.sku}` } : {}),
    ...overrides,
  }
}

const noopContext: AdapterContext = { uploadImage: jest.fn() }

/** A fake Supplier Adapter: every raw row carries the full AdapterRowResult it should produce. */
function fakeAdapterFor(results: AdapterRowResult[]): SupplierAdapter {
  return async () => results
}

function fakeIO(existingRows: ExistingSheetRow[] = [], rawRows: RawRow[] = []): SupplierTabIO & { writeBack: jest.Mock } {
  return {
    readCurrentRows: jest.fn().mockResolvedValue({ existingRows, rawRows }),
    writeBack: jest.fn().mockResolvedValue(0),
  }
}

function makeTab(overrides: Partial<SupplierTabDefinition> = {}): SupplierTabDefinition {
  return {
    name: "SupplierA",
    adapter: fakeAdapterFor([]),
    context: noopContext,
    io: fakeIO(),
    ...overrides,
  }
}

describe("runSupplierTabSyncCycle", () => {
  it("applies a clean new row to Medusa and writes back its Synced status with the given timestamp", async () => {
    const product = makeProduct({ sku: "acm_new" })
    const io = fakeIO([], [{}])
    const applyCanonicalProduct = jest.fn().mockResolvedValue({ productId: "prod_1" })
    const syncedAt = new Date("2026-01-15T10:00:00Z")
    const tab = makeTab({ adapter: fakeAdapterFor([{ ok: true, product }]), io })

    const outcome = await runSupplierTabSyncCycle(tab, { applyCanonicalProduct, now: () => syncedAt })

    expect(applyCanonicalProduct).toHaveBeenCalledWith([product])
    expect(outcome).toEqual({
      tabName: "SupplierA",
      blockedRows: [],
      syncedRows: [{ product, writeBack: { status: "✓ Synced", lastSyncedAt: syncedAt } }],
      unchangedRows: [],
      cellsWritten: 0,
      applyOutcomes: [{ productHandle: "oak-dining-table", result: { outcome: "applied", productId: "prod_1" } }],
    })
    const { cellsWritten, ...writtenOutcome } = outcome
    expect(io.writeBack).toHaveBeenCalledTimes(1)
    expect(io.writeBack).toHaveBeenCalledWith(writtenOutcome)
  })

  it("writes back an Adapter-level failure's status verbatim without calling applyCanonicalProduct", async () => {
    const io = fakeIO([], [{}])
    const applyCanonicalProduct = jest.fn()
    const tab = makeTab({
      adapter: fakeAdapterFor([{ ok: false, anchor: "batch position #0", error: "Title is required" }]),
      io,
    })

    const outcome = await runSupplierTabSyncCycle(tab, { applyCanonicalProduct })

    expect(applyCanonicalProduct).not.toHaveBeenCalled()
    expect(outcome.blockedRows).toEqual([
      { anchor: "batch position #0", product: null, status: "✗ Title is required" },
    ])
    expect(outcome.syncedRows).toEqual([])
  })

  it("excludes a product-level disagreement from the Medusa apply step and writes back its flagged status", async () => {
    const majorityA = makeProduct({ productHandle: "pine-bookshelf", sku: "acm_1", status: "draft" })
    const majorityB = makeProduct({ productHandle: "pine-bookshelf", sku: "acm_2", status: "draft" })
    const dissenter = makeProduct({ productHandle: "pine-bookshelf", sku: "acm_3", status: "published" })
    const applyCanonicalProduct = jest.fn()
    const tab = makeTab({
      adapter: fakeAdapterFor([
        { ok: true, product: majorityA },
        { ok: true, product: majorityB },
        { ok: true, product: dissenter },
      ]),
      io: fakeIO([], [{}, {}, {}]),
    })

    const outcome = await runSupplierTabSyncCycle(tab, { applyCanonicalProduct })

    expect(applyCanonicalProduct).not.toHaveBeenCalled()
    expect(outcome.blockedRows).toEqual([
      {
        anchor: "acm_3",
        product: dissenter,
        status: "⚠ Status doesn't match this product's other 2 variants",
      },
    ])
    expect(outcome.syncedRows).toEqual([])
  })

  it("blocks a product whose rows don't all fill the same options, flagging the rows left blank (issue #28)", async () => {
    const option = (name: string, value: string) => ({
      supplierOptionName: name,
      supplierOptionValue: value,
      optionName: name,
      optionValue: value,
    })
    const matte = makeProduct({ productHandle: "side-table", sku: "acm_1", variantOptions: [option("Size", "Small"), option("Finish", "Matte")] })
    const gloss = makeProduct({ productHandle: "side-table", sku: "acm_2", variantOptions: [option("Size", "Large"), option("Finish", "Gloss")] })
    const noFinish = makeProduct({ productHandle: "side-table", sku: "acm_3", variantOptions: [option("Size", "Medium")] })
    const otherProduct = makeProduct({ productHandle: "oak-dining-table", sku: "acm_9" })
    const applyCanonicalProduct = jest.fn().mockResolvedValue({ productId: "prod_9" })
    const tab = makeTab({
      adapter: fakeAdapterFor([matte, gloss, noFinish, otherProduct].map((product) => ({ ok: true as const, product }))),
      io: fakeIO([], [{}, {}, {}, {}]),
    })

    const outcome = await runSupplierTabSyncCycle(tab, { applyCanonicalProduct })

    expect(applyCanonicalProduct).toHaveBeenCalledTimes(1)
    expect(applyCanonicalProduct).toHaveBeenCalledWith([otherProduct])
    expect(outcome.blockedRows).toEqual([
      {
        anchor: "acm_3",
        product: noFinish,
        status: '⚠ Option "Finish" is blank – every variant of this product needs a value',
      },
    ])
  })

  it("blocks a product with an option name but no value, even when it has a single row (issue #29)", async () => {
    const noValue = makeProduct({
      productHandle: "side-table",
      sku: "acm_1",
      variantOptions: [{ supplierOptionName: "", supplierOptionValue: "", optionName: "Finish", optionValue: "" }],
    })
    const otherProduct = makeProduct({ productHandle: "oak-dining-table", sku: "acm_9" })
    const applyCanonicalProduct = jest.fn().mockResolvedValue({ productId: "prod_9" })
    const tab = makeTab({
      adapter: fakeAdapterFor([noValue, otherProduct].map((product) => ({ ok: true as const, product }))),
      io: fakeIO([], [{}, {}]),
    })

    const outcome = await runSupplierTabSyncCycle(tab, { applyCanonicalProduct })

    expect(applyCanonicalProduct).toHaveBeenCalledTimes(1)
    expect(applyCanonicalProduct).toHaveBeenCalledWith([otherProduct])
    expect(outcome.blockedRows).toEqual([{ anchor: "acm_1", product: noValue, status: '⚠ Option "Finish" has no value' }])
  })

  it("blocks every row sharing a Supplier SKU, applying neither, while other products still sync (issue #30)", async () => {
    const first = makeProduct({ productHandle: "oak-table", sku: "acm_1", supplierSku: "DUP-1" })
    const second = makeProduct({ productHandle: "pine-table", sku: "acm_2", supplierSku: "DUP-1" })
    const otherProduct = makeProduct({ productHandle: "side-table", sku: "acm_9", supplierSku: "OK-9" })
    const applyCanonicalProduct = jest.fn().mockResolvedValue({ productId: "prod_9" })
    const tab = makeTab({
      adapter: fakeAdapterFor([first, second, otherProduct].map((product) => ({ ok: true as const, product }))),
      io: fakeIO([], [{}, {}, {}]),
    })

    const outcome = await runSupplierTabSyncCycle(tab, { applyCanonicalProduct })

    expect(applyCanonicalProduct).toHaveBeenCalledTimes(1)
    expect(applyCanonicalProduct).toHaveBeenCalledWith([otherProduct])
    expect(outcome.blockedRows).toEqual([
      { anchor: "acm_1", product: first, status: '✗ Supplier SKU "DUP-1" appears on 2 rows' },
      { anchor: "acm_2", product: second, status: '✗ Supplier SKU "DUP-1" appears on 2 rows' },
    ])
  })

  it("excludes an incomplete-placeholder-SKU row (ADR 0004) from apply, writing back Needs SKU", async () => {
    const product = makeProduct({ sku: "acm_" })
    const applyCanonicalProduct = jest.fn()
    const tab = makeTab({ adapter: fakeAdapterFor([{ ok: true, product }]), io: fakeIO([], [{}]) })

    const outcome = await runSupplierTabSyncCycle(tab, { applyCanonicalProduct })

    expect(applyCanonicalProduct).not.toHaveBeenCalled()
    expect(outcome.blockedRows).toEqual([{ anchor: "acm_", product, status: "⚠ Needs SKU" }])
  })

  it("flags every row of a product Medusa rejects with the reason, and still syncs other products (issue #32)", async () => {
    const small = makeProduct({ productHandle: "pine-bookshelf", sku: "acm_small" })
    const large = makeProduct({ productHandle: "pine-bookshelf", sku: "acm_large" })
    const other = makeProduct({ productHandle: "oak-dining-table", sku: "acm_other" })
    const failure = new Error('Product variant with ean: 5012345678201, already exists.')
    const applyCanonicalProduct = jest.fn(async (rows: CanonicalProduct[]) => {
      if (rows[0].productHandle === "pine-bookshelf") throw failure
      return { productId: "prod_other" }
    })
    const tab = makeTab({
      adapter: fakeAdapterFor([small, large, other].map((product) => ({ ok: true as const, product }))),
      io: fakeIO([], [{}, {}, {}]),
    })

    const outcome = await runSupplierTabSyncCycle(tab, { applyCanonicalProduct })

    const status = "✗ Medusa rejected this product: Product variant with ean: 5012345678201, already exists."
    expect(outcome.blockedRows).toEqual([
      { anchor: "acm_small", product: small, status },
      { anchor: "acm_large", product: large, status },
    ])
    expect(outcome.syncedRows.map(({ product }) => product)).toEqual([other])
  })

  it("reports how many cells write-back changed, so a quiet cycle can be told apart from a busy one (issue #33)", async () => {
    const io = fakeIO()
    io.writeBack.mockResolvedValue(3)

    const outcome = await runSupplierTabSyncCycle(makeTab({ io }), { applyCanonicalProduct: jest.fn() })

    expect(outcome.cellsWritten).toBe(3)
  })

  it("counts a row the adapter rejected when checking for a duplicate Supplier SKU (issue #33)", async () => {
    const good = makeProduct({ sku: "acm_good", supplierSku: "SUP-9" })
    const tab = makeTab({
      adapter: fakeAdapterFor([
        { ok: true, product: good },
        { ok: false, anchor: "SUP-9", error: "Product Title is required" },
      ]),
      io: fakeIO([], [{}, {}]),
    })

    const outcome = await runSupplierTabSyncCycle(tab, { applyCanonicalProduct: jest.fn() })

    const status = '✗ Supplier SKU "SUP-9" appears on 2 rows'
    expect(outcome.blockedRows).toEqual([
      { anchor: "acm_good", product: good, status },
      { anchor: "SUP-9", product: null, status },
    ])
    expect(outcome.applyOutcomes).toEqual([])
  })

  it("reads the reason from a rejection that isn't an Error, as Medusa's workflow errors aren't (issue #32)", async () => {
    const product = makeProduct({ sku: "acm_dup" })
    const applyCanonicalProduct = jest.fn().mockRejectedValue({ message: "Variant with ean 501 already exists", name: "Error" })
    const tab = makeTab({ adapter: fakeAdapterFor([{ ok: true, product }]), io: fakeIO([], [{}]) })

    const outcome = await runSupplierTabSyncCycle(tab, { applyCanonicalProduct })

    expect(outcome.blockedRows.map(({ status }) => status)).toEqual(["✗ Medusa rejected this product: Variant with ean 501 already exists"])
  })

  it("preserves Business-Owned fields from the existing row when merging an edited Adapter row", async () => {
    const existingProduct = makeProduct({ sku: "acm_business-named", supplierSku: "SUP-1", productTitle: "Business Title" })
    const existing: ExistingSheetRow = {
      product: existingProduct,
      adapterFieldsHash: hashCanonicalProduct(existingProduct),
    }
    const freshProduct = makeProduct({ supplierSku: "SUP-1", supplierCost: 999, sku: "ignored-fresh-sku" })
    const applyCanonicalProduct = jest.fn().mockResolvedValue({ productId: "prod_1" })
    const tab = makeTab({ adapter: fakeAdapterFor([{ ok: true, product: freshProduct }]), io: fakeIO([existing], [{}]) })

    await runSupplierTabSyncCycle(tab, { applyCanonicalProduct })

    expect(applyCanonicalProduct).toHaveBeenCalledWith([
      expect.objectContaining({ sku: "acm_business-named", productTitle: "Business Title", supplierCost: 999 }),
    ])
  })

  it("blocks every row of a product with an unresolved reference, and still applies other products (issue #25)", async () => {
    const [bad1, bad2] = ["A", "B"].map((code) =>
      makeProduct({ productHandle: "bad-table", sku: `acm_${code}`, supplierSku: code, productCategories: ["nope"] })
    )
    const good = makeProduct({ productHandle: "good-table", sku: "acm_G", supplierSku: "G" })
    const applyCanonicalProduct = jest.fn().mockResolvedValue({ productId: "prod_1" })
    const findUnresolvedReferences = jest.fn().mockResolvedValue(new Map([["bad-table", ['Category "nope" doesn\'t exist in Medusa']]]))
    const tab = makeTab({
      adapter: fakeAdapterFor([bad1, bad2, good].map((product) => ({ ok: true as const, product }))),
      io: fakeIO([], [{}, {}, {}]),
    })

    const outcome = await runSupplierTabSyncCycle(tab, { applyCanonicalProduct, findUnresolvedReferences })

    expect(applyCanonicalProduct).toHaveBeenCalledTimes(1)
    expect(applyCanonicalProduct).toHaveBeenCalledWith([good])
    expect(outcome.blockedRows.map((row) => [row.anchor, row.status])).toEqual([
      ["acm_A", '⚠ Category "nope" doesn\'t exist in Medusa'],
      ["acm_B", '⚠ Category "nope" doesn\'t exist in Medusa'],
    ])
    expect(outcome.syncedRows.map((row) => row.product.sku)).toEqual(["acm_G"])
  })

  describe("a product with some changed rows (issue #22)", () => {
    const bookcaseRow = (supplierSku: string, overrides: Partial<CanonicalProduct> = {}) =>
      makeProduct({ productHandle: "bookcase", productTitle: "Bookcase", sku: `acm_${supplierSku}`, supplierSku, ...overrides })

    /** A row already synced as `synced`, whose Business-Owned fields now read as `current` in the Sheet. */
    const existingRow = (synced: CanonicalProduct, current: CanonicalProduct = synced): ExistingSheetRow => ({
      product: current,
      adapterFieldsHash: hashCanonicalProduct(synced),
    })

    const runCycle = async (existing: ExistingSheetRow[], fresh: CanonicalProduct[]) => {
      const applyCanonicalProduct = jest.fn().mockResolvedValue({ productId: "prod_1" })
      const tab = makeTab({
        adapter: fakeAdapterFor(fresh.map((product) => ({ ok: true as const, product }))),
        io: fakeIO(existing, fresh.map(() => ({}))),
      })
      const outcome = await runSupplierTabSyncCycle(tab, { applyCanonicalProduct })
      return { applyCanonicalProduct, outcome }
    }

    it("applies all of the product's rows when one changes, and leaves other products alone", async () => {
      const [a, b, c] = [bookcaseRow("A"), bookcaseRow("B", { retailPrice: 399 }), bookcaseRow("C")]
      const editedB = { ...b, retailPrice: 449 }
      const untouched = makeProduct({ productHandle: "table", sku: "acm_T", supplierSku: "T" })

      const { applyCanonicalProduct } = await runCycle(
        [existingRow(a), existingRow(b, editedB), existingRow(c), existingRow(untouched)],
        [a, b, c, untouched]
      )

      expect(applyCanonicalProduct).toHaveBeenCalledTimes(1)
      expect(applyCanonicalProduct.mock.calls[0][0].map((row: CanonicalProduct) => [row.sku, row.retailPrice])).toEqual([
        ["acm_A", 250],
        ["acm_B", 449],
        ["acm_C", 250],
      ])
    })

    it("flags a changed row that now disagrees with its unchanged siblings, and doesn't sync the product", async () => {
      const [a, b, c] = [bookcaseRow("A"), bookcaseRow("B"), bookcaseRow("C")]
      const editedB = { ...b, productTitle: "Bookcase XL" }

      const { applyCanonicalProduct, outcome } = await runCycle(
        [existingRow(a), existingRow(b, editedB), existingRow(c)],
        [a, b, c]
      )

      expect(applyCanonicalProduct).not.toHaveBeenCalled()
      expect(outcome.blockedRows.map((row) => [row.anchor, row.status])).toEqual([
        ["acm_B", "⚠ Title doesn't match this product's other 2 variants"],
      ])
    })

    it("flags an unchanged row left in the minority by its siblings' edits", async () => {
      const [a, b, c] = [bookcaseRow("A"), bookcaseRow("B"), bookcaseRow("C")]
      const [editedA, editedB] = [a, b].map((row) => ({ ...row, productTitle: "Renamed Bookcase" }))

      const { applyCanonicalProduct, outcome } = await runCycle(
        [existingRow(a, editedA), existingRow(b, editedB), existingRow(c)],
        [a, b, c]
      )

      expect(applyCanonicalProduct).not.toHaveBeenCalled()
      expect(outcome.blockedRows.map((row) => [row.anchor, row.status])).toEqual([
        ["acm_C", "⚠ Title doesn't match this product's other 2 variants"],
      ])
    })

    it("makes no Medusa calls when none of the rows changed", async () => {
      const [a, b] = [bookcaseRow("A"), bookcaseRow("B")]

      const { applyCanonicalProduct } = await runCycle([existingRow(a), existingRow(b)], [a, b])

      expect(applyCanonicalProduct).not.toHaveBeenCalled()
    })

    it("reports rows that already match Medusa, so their Sync Status can be confirmed (issue #30)", async () => {
      const [a, b] = [bookcaseRow("A"), bookcaseRow("B")]
      const other = makeProduct({ productHandle: "side-table", sku: "acm_new" })

      const { outcome } = await runCycle([existingRow(a), existingRow(b)], [a, b, other])

      expect(outcome.unchangedRows).toEqual([a, b])
      expect(outcome.syncedRows.map(({ product }) => product)).toEqual([other])
    })
  })

  it("computes product-level field consistency exactly once per cycle, not once per downstream consumer (issue #19)", async () => {
    const product = makeProduct({ sku: "acm_once" })
    const applyCanonicalProduct = jest.fn().mockResolvedValue({ productId: "prod_1" })
    const tab = makeTab({ adapter: fakeAdapterFor([{ ok: true, product }]), io: fakeIO([], [{}]) })

    await runSupplierTabSyncCycle(tab, { applyCanonicalProduct })

    expect(checkProductLevelFieldConsistency).toHaveBeenCalledTimes(1)
  })

  it("defaults the synced timestamp to the current time when none is injected", async () => {
    const product = makeProduct({ sku: "acm_default-time" })
    const applyCanonicalProduct = jest.fn().mockResolvedValue({ productId: "prod_1" })
    const tab = makeTab({ adapter: fakeAdapterFor([{ ok: true, product }]), io: fakeIO([], [{}]) })

    const before = Date.now()
    const outcome = await runSupplierTabSyncCycle(tab, { applyCanonicalProduct })
    const after = Date.now()

    const [syncedRow] = outcome.syncedRows
    expect(syncedRow.writeBack.lastSyncedAt.getTime()).toBeGreaterThanOrEqual(before)
    expect(syncedRow.writeBack.lastSyncedAt.getTime()).toBeLessThanOrEqual(after)
  })
})
