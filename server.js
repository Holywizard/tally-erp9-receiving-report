const path = require('path');
const express = require('express');
const { XMLParser } = require('fast-xml-parser');

const app = express();
const TALLY_URL = 'http://localhost:9000';
const PORT = 3002;

app.use(express.static(path.join(__dirname, 'public')));

const parser = new XMLParser({ ignoreAttributes: false });
const cleanXml = (str) => String(str || '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');

function readVal(field) {
  if (field === undefined || field === null) return '';
  if (typeof field === 'object') {
    return field['#text'] !== undefined ? String(field['#text']).trim() : '';
  }
  return String(field).trim();
}

// Fixed items in exact display order
const ALLOWED_ITEMS = new Map([
  ['super bright chips', { section: 'raw', canonicalName: 'Super bright chips', defaultUnit: 'Ton' }],
  ['silica chips', { section: 'raw', canonicalName: 'silica chips', defaultUnit: 'Ton' }],
  ['pet wash flakes chips-inhouse', { section: 'raw', canonicalName: 'Pet Wash Flakes Chips-Inhouse', defaultUnit: 'Kg' }],
  ['pet wash flakes white chips', { section: 'raw', canonicalName: 'Pet Wash Flakes White Chips', defaultUnit: 'Ton' }],
  ['coal', { section: 'fuel', canonicalName: 'Coal', defaultUnit: 'Kg' }],
  ['furnace oil', { section: 'fuel', canonicalName: 'Furnace Oil', defaultUnit: 'Kg' }]
]);

function toTallyDate(dateObj) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function parseQty(raw) {
  if (!raw) return { num: 0, unit: '' };
  const text = String(raw).trim();
  const match = text.match(/^(-?\d+(?:\.\d+)?)\s*(.*)$/);
  if (!match) return { num: 0, unit: text };
  return {
    num: Math.abs(parseFloat(match[1]) || 0),
    unit: (match[2] || '').trim()
  };
}

function normalizeToKg(num, unit) {
  const u = (unit || '').toLowerCase();
  if (u === 'ton' || u === 'tons' || u === 'mt') return { value: num * 1000, isTon: true, unit: 'Ton' };
  if (u === 'kg' || u === 'kgs') return { value: num, isTon: false, unit: 'Kg' };
  return { value: num, isTon: false, unit: unit || '' };
}

function formatQty(kgVal, preferTon, fallbackUnit) {
  const num = preferTon ? kgVal / 1000 : kgVal;
  const unit = preferTon ? 'Ton' : (fallbackUnit || 'Kg');
  const formattedNum = Number.isInteger(num) ? String(num) : String(Number(num.toFixed(4)));
  return `${formattedNum} ${unit}`;
}

async function fetchMonthVouchers(fromTally, toTally) {
  const xmlPayload = `
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>FilteredReceivingCollection</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        <SVFROMDATE>${fromTally}</SVFROMDATE>
        <SVTODATE>${toTally}</SVTODATE>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="FilteredReceivingCollection" ISMODIFY="No">
            <TYPE>Voucher</TYPE>
            <FETCH>Date, VoucherTypeName, PartyLedgerName, AllInventoryEntries.StockItemName, AllInventoryEntries.ActualQty, AllInventoryEntries.BilledQty, AllInventoryEntries.IsDeemedPositive</FETCH>
            <FILTERS>MonthDateRange</FILTERS>
          </COLLECTION>
          <SYSTEM TYPE="Formulae" NAME="MonthDateRange">
            $Date &gt;= $$Date:"${fromTally}" AND $Date &lt;= $$Date:"${toTally}"
          </SYSTEM>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>`;

  const response = await fetch(TALLY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml' },
    body: xmlPayload
  });

  if (!response.ok) throw new Error(`Tally HTTP Error: ${response.status}`);
  const xmlText = cleanXml(await response.text());
  const parsed = parser.parse(xmlText);
  const vouchers = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.VOUCHER || [];
  return Array.isArray(vouchers) ? vouchers : [vouchers];
}

app.get('/api/report', async (req, res) => {
  try {
    const now = new Date();
    const dateParam = req.query.date;
    let targetDate = now;
    if (dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      const [y, m, d] = dateParam.split('-').map(Number);
      targetDate = new Date(y, m - 1, d);
    }

    const monthStart = new Date(targetDate.getFullYear(), targetDate.getMonth(), 1);
    const fromTally = toTallyDate(monthStart);
    const toTally = toTallyDate(targetDate);
    const todayTally = toTallyDate(targetDate);

    const vouchers = await fetchMonthVouchers(fromTally, toTally);

    const itemStateMap = new Map();
    for (const [key, meta] of ALLOWED_ITEMS.entries()) {
      const isTonDefault = meta.defaultUnit.toLowerCase() === 'ton';
      itemStateMap.set(key, {
        section: meta.section,
        item: meta.canonicalName,
        todayKg: 0,
        monthKg: 0,
        todaySupplierQty: new Map(),
        preferTon: isTonDefault,
        fallbackUnit: meta.defaultUnit
      });
    }

    for (const v of vouchers) {
      if (!v) continue;

      const supplier = readVal(v.PARTYLEDGERNAME);
      const vType = readVal(v.VOUCHERTYPENAME).toLowerCase();

      // Exclude outward stock journals or entries without a supplier ledger
      if (!supplier || vType.includes('journal')) continue;

      const vDate = readVal(v.DATE).replace(/-/g, '');
      const entries = v['ALLINVENTORYENTRIES.LIST'] || v.ALLINVENTORYENTRIES || [];
      const entryList = Array.isArray(entries) ? entries : [entries];

      for (const entry of entryList) {
        if (!entry) continue;
        const rawItemName = readVal(entry.STOCKITEMNAME);
        const itemKey = rawItemName.toLowerCase();
        const itemMeta = ALLOWED_ITEMS.get(itemKey);
        if (!itemMeta) continue;

        const isPositive = readVal(entry.ISDEEMEDPOSITIVE).toLowerCase() === 'yes';
        const isInwardReceipt =
          isPositive || vType.includes('purchase') || vType.includes('receipt');
        if (!isInwardReceipt) continue;

        const rawQty = readVal(entry.ACTUALQTY) || readVal(entry.BILLEDQTY);
        const parsedQty = parseQty(rawQty);
        const norm = normalizeToKg(parsedQty.num, parsedQty.unit);
        const isToday = vDate === todayTally;

        const row = itemStateMap.get(itemKey);
        row.monthKg += norm.value;
        if (norm.isTon) row.preferTon = true;

        if (isToday && norm.value > 0) {
          row.todayKg += norm.value;
          const prevSupKg = row.todaySupplierQty.get(supplier) || 0;
          row.todaySupplierQty.set(supplier, prevSupKg + norm.value);
        }
      }
    }

    const fixedRows = Array.from(itemStateMap.values()).map((r) => {
      const hasTodayReceipt = r.todayKg > 0;
      const supplierText = hasTodayReceipt
        ? Array.from(r.todaySupplierQty.entries())
            .map(([supName, supKg]) => `${supName} - ${formatQty(supKg, r.preferTon, r.fallbackUnit)}`)
            .join('\n')
        : '';

      return {
        section: r.section,
        item: r.item,
        supplier: supplierText,
        todayReceived: formatQty(r.todayKg, r.preferTon, r.fallbackUnit),
        monthReceived: formatQty(r.monthKg, r.preferTon, r.fallbackUnit)
      };
    });

    const dd = String(targetDate.getDate()).padStart(2, '0');
    const mm = String(targetDate.getMonth() + 1).padStart(2, '0');
    const yyyy = targetDate.getFullYear();

    res.json({
      dateDisplay: `${dd}.${mm}.${yyyy}`,
      rawSupplierRows: fixedRows.filter((r) => r.section === 'raw'),
      fuelSupplierRows: fixedRows.filter((r) => r.section === 'fuel')
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log('Filtered Receiving Report app running at http://0.0.0.0:' + PORT);
});