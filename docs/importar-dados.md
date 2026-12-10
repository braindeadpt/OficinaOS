# Importing and exporting data

Settings → **Data**. Only the **OWNER** profile (`settings:edit`) has access to
the `/api/export/*` and `/api/import/*` routes — front desk and technicians get
403, because these operations move personal data in bulk (customer name,
phone, email).

## Supported formats

| Format | Notes |
|---|---|
| `.csv` | UTF-8; if UTF-8 decoding fails, falls back to **Windows-1252** (what Portuguese Excel produces) |
| `.xlsx` | Modern Excel, read by `read-excel-file` |
| `.xls` | **Not supported** — the old Excel binary isn't read; use **Save as** in Excel/LibreOffice to convert it to `.xlsx` or `.csv` first |

## Limits

- File: **10 MB** max.
- Rows: **20,000** per file.
- `.xlsx` is checked before opening: the declared uncompressed size in the ZIP
  cannot exceed **50 MB** (zip-bomb protection).
- The server POST accepts **5 MB** per request; the client automatically sends
  in blocks of **500 rows**.

## Migration step by step

A safe migration is a sequence of small, reversible batches — not one large
file. Nothing is written during mapping or preview; writes happen only after
the owner confirms the preview.

1. **Count the stock physically.** Before exporting anything, count the units
   on the shelves and keep that list. Import files are often stale, so the
   physical count is the reference used in the final reconciliation.
2. **Export the old program.** Export customers, open repairs and
   articles/services to CSV or XLSX where the old program allows it. If it only
   produces an old binary `.xls`, open it in Excel or LibreOffice and use
   **Save as** to convert it to `.xlsx` or CSV first. Old invoices are not
   imported.
3. **Download a template when useful.** Settings → Data has CSV and XLSX
   templates for each import entity, with Portuguese, Spanish or English
   headers and two fictional example rows. They are examples, not mandatory
   layouts — existing columns can be mapped manually.
4. **Import customers first.** Upload the customer file, choose the migration
   profile or adjust the column mapping, inspect the preview and only then
   confirm. Download the error/review CSVs when rows need correction in the
   source file.
5. **Import open repairs.** Use the **open repairs** entity, never the
   historical one. Every row must have a known status; an unknown or empty
   status is a row error because the importer never guesses the operational
   state of a live repair. Repairs for customers that already exist are held
   for review under the default duplicate policy, **review**. When every row
   is held, the confirm button stays disabled. Correcting the source file does
   not clear these matches. To reuse the matched customers without changing
   them, set the duplicate policy to **ignore** and check the preview again.
   Customers whose email matches but whose phone differs, whose phone matches
   but whose tax ID differs, or whose tax ID matches but whose phone differs
   stay in review under every policy — including **ignore** — and need manual
   inspection. Inspect the conflicting field in the customer record before
   retrying the row: the phone when the email or tax ID matches but the phone
   differs, or the tax ID when the phone matches but the tax ID differs. Correct
   the conflicting value in the source file or customer record as appropriate;
   retrying without correcting it holds the row for review again.
6. **Import articles and services.** Import the parts/articles file and the
   service catalogue. Stock writes create normal adjustment movements, so the
   inventory ledger remains auditable.
7. **Import history only if needed.** Historical repairs are optional. Use the
   **repair history** entity and confirm the delivered-history checkbox only
   when rows without status really belong to delivered history. Rows with a
   terminal imported status keep that status and its final date; the importer
   does not invent a delivery transition.
8. **Reconcile before using the shop.** Compare the batch reconciliation with
   the old program and the physical count: rows read, customers created/reused,
   open jobs by status, total stock units and the sample source rows shown in
   the batch. Correct the source file and import the missing/error rows.
9. **Undo a wrong batch.** If an import was wrong, undo that batch from the
   batches list within 30 days. Undo removes or restores only what the batch
   wrote and still owns; stock is reversed with inverse adjustment movements,
   never by deleting ledger rows. Before importing again, reconcile the rows
   the undo left in place and exclude them from the corrected file unless they
   have been separately resolved. Immediately after undo, the current view
   lists the affected source rows; record that list because reloading the page
   or undoing another batch replaces it, and the batch list does not retain it.
   For each listed source row, check which entity remains. An open-repair row
   can create both a customer and a job; if undo retains the customer but
   deletes the unchanged job, reimport that row instead of excluding it, using
   the appropriate duplicate policy for the customer that already exists.
   Reimport matches an existing customer by phone, tax ID or email. If the
   retained customer's phone, tax ID or email changed, first set that field in
   the source row to the customer's current value; otherwise the importer
   creates a new customer.
   Partial undo can restore imported fields independently. Before excluding a
   row, compare every imported field on the retained entity — stock, price,
   category and the rest — with the intended value and correct any difference
   separately. A retained repair without a job code or external reference can
   otherwise be imported as a duplicate. Then fix the file and import again.

## Templates and migration profiles

Each import entity has downloadable **CSV** and **XLSX** templates. The header
language can be Portuguese, Spanish or English; every template has two rows of
fictitious data. Template categories and job statuses use OficinaOS enum values
(for example `SCREEN`, `HARDWARE`, `IN_REPAIR` or `DELIVERED`) so the examples
are valid if imported as-is.

The mapping step also has built-in source profiles:

- **Excel/CSV generic** — the normal PT/ES/EN alias-based suggestion, available
  for every entity;
- **Moloni — customers** and **Moloni — articles** — partial mappings using
  only customer/article column names published in Moloni's public import/export
  documentation and example files;
- **Vendus — articles** — a partial mapping using the product CSV column names
  documented by Vendus for export/edit/reimport.

A source profile is a starting point, not a guarantee that the export contains
every optional column. Moloni list exports are configurable: enable the relevant
customer/article columns before exporting, and for articles prefer the CSV
option described by Moloni as suitable for reimport. Missing columns stay
unmapped and can be assigned by hand; undocumented extra columns are ignored
unless the owner maps them. No InvoiceXpress profile is built in: the public
documentation confirms customer and item exports but does not publish their
CSV/XLS column headers. The public Vendus customer documentation likewise
documents a migration import layout but not the customer export headers, so
there is no Vendus customer profile.

## Separator and numbers

The separator is **detected once from the header** — `;`, `,` and TAB are
counted outside quotes and the most frequent wins (on tie, `;`). All rows are
split only on that separator, so commas inside a field (quoted or not) don't
break columns when the file is `;`.

Numbers in Portuguese format: comma is the decimal separator and dot is the
thousands separator.

| Written | Imported |
|---|---|
| `12,50` | `12.5` |
| `1.234,56` | `1234.56` |
| `1.000` | `1000` |
| `89.9` | `89.9` |

An empty cell is simply ignored (the field isn't changed). A non-numeric value
**never becomes `0`** — it becomes a row error.

## Per-row errors

Each row is validated individually (`safeParse`): an invalid row doesn't abort
the batch. The summary returns `created`, `updated`, `skipped` and
`errors: [{ row, field, message }]`, where `row` is the sheet row (the first
data row is 2, because 1 is the header). Messages are translated — never raw
Prisma text. On the import screen you can **download a CSV with the errors**
(`row;field;error`).

## Semantics per entity

### Parts and services

- **Case-insensitive** name matching. A name existing more than once in the
  catalog produces a conflict error — one is never updated at random.
- `category` **only changes if the column is in the file**; invalid values are
  row errors.
- Stock changes generate an `ADJUSTMENT` `StockMovement` with the delta
  (`new − old`), inside a per-row transaction — the stock ledger keeps the
  who/when/why trail.

### Customers

- Customer imports accept name, phone, email, tax ID, address and notes.
- `address` and `notes` are personal customer fields. They are written only
  when the actor has the personal-data permission used for trade-ins; without
  it, direct customer creation is refused with
  `CUSTOMER_PERSONAL_FIELDS_FORBIDDEN` and customer-import rows carrying those
  fields are row errors. Import/export routes are already OWNER-only, so a
  technician cannot use the importer to bypass that rule.

### Jobs — open and historical import

- Open repairs and historical repairs are separate entities:
  `/api/import/jobs-open` and `/api/import/jobs-history` (the same entity names
  are used under `/api/import/:entity/preview`). There is no combined
  `/api/import/jobs` import endpoint.
- The customer is found by **normalized phone** (`normalizePhone` +
  `findByNormalizedPhone`, same as `customers.service.create`); if missing,
  created.
- The brand is looked up case-insensitive; if missing, created.
- `jobCode` and `ref`/`externalRef` serve to **deduplicate reimports**: a row
  whose reference already exists counts as `skipped`, never duplicated.
- An open repair without `status` is a row error — the status is never guessed.
- In a historical import, a row without `status` is also a row error unless the
  owner explicitly confirms that the file is delivered history
  (`historyDelivered` in the import options / the confirmation checkbox in the
  UI). Only with that confirmation does a missing status default to
  `DELIVERED`.
- Dates accept ISO (`2025-12-01`, `2025-12-01T10:30:00Z`) and PT format
  (`01/12/2025`); the final date cannot be before the intake date.
- Each imported job records `JOB_CREATED` in the audit log. When the file has
  a final date, the imported terminal status (`DELIVERED`, `RETURNED` or
  `CANCELLED`) is stamped at that date with import metadata; the importer does
  not invent a transition to `DELIVERED` for another terminal status.


## Column and value mapping

Before the preview, the import screen shows a column-mapping step. Each
OficinaOS field can be assigned to one file column or left as **Do not import**.
The initial suggestion uses the existing Portuguese, Spanish and English header
aliases; the owner can change every selection before anything is sent for
validation. A mapping can be saved with a name and reused later for the same
entity.

For job files there is a second step for status values. Each distinct status
found in the file can be mapped to an OficinaOS status — for example `Pronto`,
`Listo` or `Ready` to `DONE`. Unmapped original values are validated normally
and invalid ones stay row errors; no status is guessed.

## Import batches, reconciliation and undo

A confirmed import creates an `ImportBatch` with the entity, file name, SHA-256
file hash, user, counts and status (`RUNNING`, `COMPLETED`, `FAILED`,
`UNDONE` or `PARTIALLY_UNDONE`). The file content is never stored in the
batch. Every created or updated customer, job, part and service is linked to
the batch with only the scalar before/after values needed for a safe undo.
Customer lineage is limited to the six importable customer fields (name,
phone, email, tax ID, address and notes); unrelated operational consent or
invoicing state is never copied. Brands and device models created as a side
effect of a job row are linked in the same way. Preview-confirmed and direct
confirmed writes run with batch
finalization in one serializable transaction. If the confirmed write fails
before commit, the batch is kept as `FAILED` instead of disappearing silently.
Imports execute inside the shop server process, so a restart also marks any
interrupted `RUNNING` batch as `FAILED` instead of leaving it permanently
locked.

When the batch finishes, the reconciliation shows:

- rows read, created, updated, skipped, held for review and with errors;
- customers created and reused;
- open imported jobs by status;
- total stock units after the import;
- up to 10 random physical source-file line numbers for the shop to
  spot-check in its own file (blank lines and multiline cells included).

The batches list in Settings → Data allows an OWNER to undo a completed batch.
Undo works in reverse write order:

- created records are deleted only when they are still unchanged (the row is
  locked inside the undo transaction and the checks use the original values
  plus conditional writes/deletes, so a concurrent edit or new operational
  link is not overwritten);
- records changed, used or removed after the import are listed and left
  untouched — for an imported job this includes later notes, photos, quotes,
  parts, payments, referrals or return claims; imported customers, articles and
  services are likewise kept when later sales, repairs, purchases, support or
  invoicing records reference them;
- customer updates restore only fields that still hold the imported value;
- a catalogue update to a part or service is not reclaimed by an older batch
  when a later import batch still owns the same field, even if the current
  value happens to match. Ownership is field-scoped: a later batch that only
  changed an unrelated field does not block the reversal. A persistent global
  `writeOrder` sequences catalogue lineage writes, so two batches finished in
  the same database millisecond cannot point at each other as the newer owner.
  While that newer batch can still be undone, the older undo is refused with a
  clear conflict so the owner can undo the newer batch first. If the newer
  batch is already terminally blocked or outside its own 30-day undo window,
  only the dependent row in the older batch is kept as changed and unrelated
  rows can still be undone; once a later reversal succeeds, that ownership is
  released even if another field in the same row stayed blocked. Catalogue
  lineage also keeps non-personal `updatedAt` provenance for the before/after
  write. A reversal restores that write provenance only when no unrelated write
  happened after the import, which lets a fully reversed later import stop
  blocking creation undo without hiding a genuine manual edit. Within one
  batch, a later row that stayed blocked keeps owning the affected field while
  earlier rows are evaluated; a later row that was reversed releases it.
  Catalogue rows are locked in a stable order before ownership is read, so a
  newer import cannot commit in between and concurrent undos do not lock rows
  in opposite orders. The non-personal before/after `updatedAt` timestamps are
  also kept as lineage metadata after payload cleanup, and undo writes keep the
  row's pre-undo `updatedAt` instead of masquerading as external edits. When
  disjoint updates are reversed out of order, the undo collapses timestamps
  only through import writes already marked as reversed. A created catalogue
  row is deleted only
  when that provenance shows no external write — reversal counts alone never
  hide a manual edit, even one reverted to the same values;
- rows can be partially restored (for example stock restored while a manually
  edited price is left alone); the undo result is stored in the batch so an
  idempotent retry returns the same counts instead of empty zeros. An
  unexpected database error instead aborts the undo without a terminal result,
  so it can be retried after the cause is fixed;
- stock is restored with inverse `ADJUSTMENT` movements — stock ledger rows are
  never deleted. When the imported article itself is deleted, the movement keeps
  immutable `partName`, `partCode`, `partCategory` and `partLifetimeId`
  snapshots and the nullable FK becomes `NULL`, so an inventory rerun for a
  prior date can still include that article until the inverse movement date
  without mixing a later catalogue row that reuses the same name or code;
- the undo itself is audited as `DATA_IMPORT_UNDONE` with counts only;
- undo is available for **30 days** from batch creation. After that deadline
  the batch is refused with `IMPORT_UNDO_EXPIRED`, and the periodic cleanup
  erases the copied before/after field values while keeping only record ids,
  row outcomes, counts and audit metadata;
- merging a customer purges the import-lineage copies of the merged-away
  customer through the central customer-lineage purge hook. The affected
  import rows can no longer be undone and, if the batch is undone, are listed
  as changed with the explicit customer-lineage-erased reason; unrelated rows
  in the same batch can still be undone. Future delete/anonymize operations
  must use the same central hook;
- once undo reaches a terminal state (`UNDONE` or `PARTIALLY_UNDONE`), the
  reversible before/after payloads are cleared from the batch records. The
  batch keeps only counts, row outcomes, audit metadata, non-sensitive field
  names of fields still owned for reversal ordering and a boolean marker for
  unreversed stock ownership, so customer addresses,
  contact details, tax IDs and notes are not retained after they are no
  longer needed for reversal.

## External part references

`PartsCatalog.externalRef` is an optional stable reference from the previous
program. When a parts file has this column, reimports match it before the
article name. A repeated name is still a conflict, and a reference/name pair
pointing at two different catalogue rows is rejected rather than updating one
of them at random.

## Export

- CSV `;`, UTF-8 with BOM; for Excel an `.xlsx` is generated client-side with
  numeric columns as real `Number`.
- **Formula-injection protection**: cells starting with `=`, `+`, `-`, `@`,
  TAB or CR are prefixed with `'` — the public pre-check stores third-party
  text in the DB, and that must not become formulas when opened in Excel.
- Export is **paginated** (blocks of 1000) instead of reading 50,000 rows at
  once.

## Auditing

Each operation records `DATA_EXPORTED` / `DATA_IMPORTED` in the audit log with
only counts, entity and batch identifier — no names, phones, emails or row
content (the #81 denylist). Undoing a batch records `DATA_IMPORT_UNDONE` with
counts only.
