# QuickBooks imports — customers, vendors, open balances

Three CSV imports, all Admin-only, all preview-first (nothing imports
until you review the preview and click Import):

1. **Customers** — Admin → Import tab.
2. **Open balances** (open invoices) — Admin → Import tab, below customers.
3. **Vendors** — Payables tab → Vendors → **Import vendors**.

No live QuickBooks API / OAuth — export a CSV from QuickBooks, upload it
in the app, review, import. QuickBooks Online's own export column names
are accepted as-is for vendors and open balances, so usually there is no
spreadsheet renaming step. Re-importing the same file is safe: duplicate
customers/vendors are flagged and unchecked, duplicate invoice numbers
are skipped.

---

## 1. Customers

### Template

Download the template from the Import screen, or use these headers:

```
Company, Contact, Phone, Email, Billing Address, Billing City, Billing State, Billing ZIP, Terms, Tax Exempt
```

- `Company` — required. This is the customer record name.
- `Tax Exempt` — `Yes` / `No` (also accepts Y, True, 1).
- `Terms` — e.g. `Net 30`. Blank defaults to COD (the shop default);
  set fleet accounts to their real terms on the customer profile after
  import, or fill the column in the spreadsheet.

### QuickBooks Online — export customers

1. QuickBooks Online → Sales → Customers (or Customers & leads).
2. Click the gear / export icon → **Export to Excel** (or Export).
3. Open the export in Excel / Google Sheets.
4. Rename / rearrange columns to match the template headers above.
   QBO's usual columns map like this:

| QBO export column | Template column |
|---|---|
| Customer / Display Name | Company |
| Primary contact / Contact name | Contact |
| Phone | Phone |
| Email | Email |
| Billing Address (street) | Billing Address |
| Billing City | Billing City |
| Billing State | Billing State |
| Billing ZIP / Postal code | Billing ZIP |
| Terms | Terms |
| Tax exempt / Taxable | Tax Exempt (`Yes` if exempt) |

5. Save as **CSV** (File → Save As → CSV, or Download → CSV).
6. Upload in the app: Admin → Import → Choose CSV file.

Notes:
- QBO sometimes exports the billing address as one combined field.
  Split it into street / city / state / ZIP in the spreadsheet before
  uploading, or leave city/state/ZIP blank — they are optional.
- If a customer has multiple contacts, put the main one on the row.
  Extra contacts can be added in the app after import.

### QuickBooks Desktop — export customers

1. QuickBooks Desktop → Customers → Customer Center.
2. Select the customers to export (or all), then **Excel → Export Customer List**,
   or File → Utilities → Export → Lists to IIF / CSV.
   The cleanest route is the Customer List export to Excel.
3. In Excel, keep one row per customer and rename columns to the template:

| QB Desktop column | Template column |
|---|---|
| Customer / Name | Company |
| Contact | Contact |
| Phone | Phone |
| Email | Email |
| Bill To / Address | Billing Address |
| City | Billing City |
| State | Billing State |
| ZIP | Billing ZIP |
| Terms | Terms |
| Tax Exempt (Y/N) | Tax Exempt |

4. Save as **CSV** and upload in the app.

Notes:
- Desktop "Customer:Job" names (e.g. `Acme Corp:Shop 2`) come through as
  one Company name. Split them into separate customers in the spreadsheet
  if you want them separate here.
- Desktop IIF files are **not** CSV — do not upload an `.iif` file.
  Export to Excel first, then save as CSV.

### Duplicate detection (preview, before anything is imported)

A row is flagged in the preview if:
- the Company name already exists (case-insensitive), or
- the phone number already exists on a contact, or
- the email address already exists on a contact, or
- the same company, phone, or email already appeared on an earlier
  row of this same file ("Listed twice in this file").

Flagged rows are **unchecked by default**. You can still check one and
import it if it is genuinely a second location / second contact — the
flag is a warning, not a block. Nothing is imported until you click
"Import selected customers".

---

## 2. Open balances (open invoices)

Imports every unpaid invoice as a real invoice here — same QuickBooks
number, same dates, same open balance — so Receivables and aging tie to
tickets, never to a lump balance. Already-paid invoices are **not**
imported (open balance must be greater than $0).

### Template

Download the template from the Import screen, or use these headers:

```
Customer, Invoice No, Date, Due Date, Terms, Amount, Open Balance, Memo
```

- `Customer` — must match a customer already in the app (company name,
  or a contact's name), or you choose **Create customer** per row in the
  preview. Import customers first (section 1) for the cleanest match.
- `Invoice No` — kept exactly as QuickBooks has it (`1042` stays
  `1042` — that is the number the customer references). The app's own
  INV- sequence skips taken numbers, so it can never collide later.
- `Amount` — the full invoice total. `Open Balance` — what is still
  owed. If part was already collected in QuickBooks, the invoice comes
  in **Partially Paid** with one "Prior payments imported from
  QuickBooks" payment row for the difference. If nothing was collected,
  it comes in **Billed**. That prior-payment row only makes the balance
  right — it is **not** counted as money collected here (the cash
  arrived in QuickBooks, before this app), so the Payments tab, End of
  Day, and Reports never claim it as a collection. It is flagged
  "prior payment — collected in QuickBooks" wherever it appears.
- `Due Date` — optional; blank means invoice date + terms. COD invoices
  never get a due date, even if the file carries one.
- `Terms` — optional; blank means the customer's profile terms, else
  Net 30.
- `Memo` — becomes the invoice's single line description (tax is
  already inside the imported total, so the line is non-taxable and
  nothing is re-taxed). Blank means "Imported from QuickBooks".

### QuickBooks Online — export open invoices

1. QuickBooks Online → Reports → **Accounts Receivable Aging Detail**
   (or Sales → Invoices, filtered to Open / Overdue).
2. Set the report date to today. Aging Detail mixes in payments and
   credit memos — the import excludes those rows automatically and
   tells you how many it excluded.
3. **Export to Excel** (or Export → Export to CSV where offered).
4. Save as **CSV** and upload in the app: Admin → Import → Import open
   balances → Choose CSV file.

QBO's columns are recognized as-is:

| QBO export column | Import field |
|---|---|
| Customer | Customer |
| Num / Invoice No. | Invoice No |
| Date | Date |
| Due Date | Due Date |
| Terms | Terms |
| Amount | Amount |
| Open Balance | Open Balance |
| Memo / Description | Memo |
| Transaction Type | only `Invoice` rows import |

### Preview statuses

- **Ready** — customer matched; checked for import.
- **Customer not found** — choose **Skip** (default) or **Create
  customer** (Retail, terms from the row or Net 30) per row.
- **Several customers match** — the name matches more than one
  customer record (duplicate companies, or the same contact name on
  two companies). Pick which customer the invoice belongs to, or
  Skip (default). The import never guesses — a wrong pick would put
  the receivable on the wrong customer.
- **Duplicate invoice number** — that number is already on an invoice
  here (or was, before a renumber); skipped. This is what makes
  re-importing the same file safe.
- **Bad row** — missing customer/number, unparseable date or amount,
  a blank Open Balance cell (the running "Balance" column in an aging
  export is never substituted), open balance over the invoice amount,
  or open balance $0. Fix it in QuickBooks or the spreadsheet and
  re-upload.

After import, the summary shows how many invoices and how much open
balance came in; the invoices appear in Invoices, Receivables, and
aging immediately.

---

## 3. Vendors

### Template

Download the template from the Payables tab (Import vendors), or use
these headers:

```
Company, Contact, Phone, Email, Address, City, State, ZIP, Terms, Tax ID, 1099
```

- `Company` — required, the vendor record name.
- `Terms` — e.g. `Net 30`. Blank defaults to Net 30.
- `1099` — `Yes` / `No` (also accepts Y, True, 1).

### QuickBooks Online — export vendors

1. QuickBooks Online → Expenses → Vendors.
2. Click the export icon → **Export to Excel** (or Export).
3. Save as **CSV** and upload in the app: Payables tab → Vendors →
   **Import vendors** → Choose CSV file.

QBO's columns are recognized as-is:

| QBO export column | Import field |
|---|---|
| Vendor / Display Name | Company |
| Primary Contact / Contact Name | Contact |
| Phone Number | Phone |
| Email Address | Email |
| Billing Address / Address | Address |
| Billing City / City | City |
| Billing State / State | State |
| Postal Code / ZIP | ZIP |
| Payment Terms / Terms | Terms |
| EIN / Tax ID | Tax ID |
| Track 1099 / 1099 | 1099 |

If the export packs the whole address into one cell
(`123 Main St, St. Ann, MO 63074`) with no separate City/State/ZIP
columns, the import splits it into street, city, state, and ZIP for you.

A vendor whose name already exists here (active or inactive) is flagged
in the preview and unchecked by default — importing the same file twice
adds nothing the second time. Vendor **bills** are not imported; enter
open bills on the Payables tab after the vendors are in.

---

## After importing

- Check a few records: Customers → open the record; Invoices → open an
  imported invoice and confirm the balance; Payables → Vendors.
- Add vehicles for each customer (Vehicles tab) — QuickBooks does not
  carry VIN / fleet-unit data, so vehicles are entered here.
- Flip fleet customers from Retail to Fleet on their profiles, and set
  real terms on any profile that came in as COD.
