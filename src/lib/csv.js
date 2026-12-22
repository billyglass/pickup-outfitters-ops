// Minimal CSV parser — handles quoted fields, commas, and doubled quotes.
// No extra dependency. Used for the QuickBooks customer import preview.

export function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += c
      }
    } else if (c === '"') {
      inQuotes = true
    } else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      field = ''
      if (row.length > 1 || row[0] !== '') rows.push(row)
      row = []
    } else {
      field += c
    }
  }
  if (field !== '' || row.length) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

export function rowsToObjects(rows) {
  if (!rows.length) return []
  const headers = rows[0].map((h) => (h || '').trim())
  return rows.slice(1).map((r) => {
    const obj = {}
    headers.forEach((h, i) => {
      obj[h] = (r[i] ?? '').trim()
    })
    return obj
  })
}

export function csvEscape(value) {
  let s = String(value ?? '')
  // Formula injection (bug hunt L-8): a cell starting with =, +, -, @,
  // tab, or CR is executed as a formula when the export opens in Excel
  // — a customer named "=2+2" or a memo crafted to run a command must
  // stay text. Prefix with an apostrophe (Excel shows the text, hides
  // the quote). Plain numbers are exempt: "-42.50" is a refund amount,
  // not a formula, and must stay numeric for summing.
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s.trim())) {
    s = `'${s}`
  }
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function downloadCsv(filename, headers, rows) {
  const lines = [
    headers.map(csvEscape).join(','),
    ...rows.map((r) => r.map(csvEscape).join(',')),
  ]
  // UTF-8 BOM (L-8): without it Excel reads the file as ANSI and
  // non-ASCII names (José, Müller) garble.
  const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = filename
  a.click()
  URL.revokeObjectURL(a.href)
}

// QuickBooks customer import template — columns match docs/QUICKBOOKS_IMPORT.md
export const QB_TEMPLATE_HEADERS = [
  'Company',
  'Contact',
  'Phone',
  'Email',
  'Billing Address',
  'Billing City',
  'Billing State',
  'Billing ZIP',
  'Terms',
  'Tax Exempt',
]

export function downloadQbTemplate() {
  downloadCsv('quickbooks-customers-template.csv', QB_TEMPLATE_HEADERS, [
    ['Example Company LLC', 'Jane Smith', '314-555-0100', 'jane@example.com', '123 Main St', 'St. Ann', 'MO', '63074', 'Net 30', 'No'],
  ])
}

export function normalizeVin(vin) {
  return String(vin || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
}

export function normalizePhone(phone) {
  const digits = String(phone || '').replace(/[^0-9]/g, '')
  // M-14: a leading US country code is not part of the subscriber number:
  // 1-314-892-0032 and (314) 892-0032 are the same phone for matching.
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits
}
