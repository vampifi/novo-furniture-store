# Supplier Tabs are read by header name, and write-back only touches status cells and blank cells

The Sync Engine is moving from a manually run script to a 60-second poller, while people edit the same Supplier Tab. The script read columns by fixed position and rewrote whole rows from what it read at the start of the cycle, which is only safe when nobody else is touching the Sheet. We decided two rules for every Sheet-backed Supplier Tab.

**Reading: columns are found by header name.** Row 1 is the header. Each column is found by its header text, ignoring letter case and surrounding or repeated spaces but nothing looser. Business owners will reorder columns to suit how they work and add option columns as products demand, so position can't be relied on. Repeated column groups (Option N, Image N URL, Attribute N) work for any N. A missing required column, a duplicated header, or a Name column without its Value column (or the reverse) stops the cycle before anything is written. Columns the sync doesn't know are ignored. Option N exists only when the business-side `Option N Name/Value` columns exist: supplier-side option columns alone never create an option, because offering a variation is the business owner's choice.

**Writing: the sync never overwrites a value someone typed.** Write-back touches only Sync Status, Last Synced At, and cells that were blank when read and that the sync filled by Seeding (including a derived SKU). Just before writing it re-reads the Sheet: any target cell that is no longer blank is skipped, each row is found again by Supplier SKU then SKU (rows with neither by their contents, so an insert above doesn't misplace a status), and if the header row changed during the cycle nothing is written. A Deliberate Blank (`-`) is never seeded over. A row whose content already matches Medusa gets `✓ Synced` with its Last Synced At kept, so a stale `⚠` clears once the row is fixed.

## Considered Options

- **Fixed column positions, refusing to run when the header row differs from the expected layout**: rejected because the business owner will rearrange and add columns as normal use of the Sheet.
- **Whole-row write-back with a lock or "last modified" check**: rejected because Google Sheets offers no conditional write, and any whole-row write can lose an edit made between read and write. Writing only cells the sync owns, or that were blank, makes that window harmless.
- **Seeding once only, on a row's first sync**: rejected because it needs per-cell tracking. Seeding whenever blank, with `-` as an explicit opt-out, gives the same control with nothing extra stored.

## Consequences

- Duplicate Supplier SKUs in a tab block both rows (`✗`) rather than one silently winning, since write-back can no longer tell the rows apart.
- An option name with no value on a row blocks the product with a `⚠`. An option filled on some sibling rows but not others is already blocked (#28).
- Google API failures need no retry logic: a cycle that fails after updating Medusa is corrected by the next cycle's `✓ Synced` rule.
