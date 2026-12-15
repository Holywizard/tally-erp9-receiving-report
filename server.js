const path = require('path');
const express = require('express');
const { XMLParser } = require('fast-xml-parser');

const app = express();
const TALLY_URL = 'http://localhost:9000';
const PORT = 3002;

app.use(express.static(path.join(__dirname, 'public')));

const parser = new XMLParser({ ignoreAttributes: false });
const cleanXml = (str) => String(str || '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');

// Extract plain text from Tally XML objects like { "#text": "RELIABLE PACKAGING", "@_TYPE": "String" }
function readVal(field) {
  if (field === undefined || field === null) return '';
  if (typeof field === 'object') {
    return field['#text'] !== undefined ? String(field['#text']).trim() : '';
  }
  return String(field).trim();
}

// Allowed items mapped to their report section (case-insensitive lookup)
const ALLOWED_ITEMS = new Map([
  ['super bright chips', { section: 'raw', canonicalName: 'Super bright chips' }],
  ['silica chips', { section: 'raw', canonicalName: 'silica chips' }],
  ['pet wash flakes chips-inhouse', { section: 'raw', canonicalName: 'Pet Wash Flakes Chips-Inhouse' }],
  ['pet wash flakes white chips', { section: 'raw', canonicalName: 'Pet Wash Flakes White Chips' }],
  ['coal', { section: 'fuel', canonicalName: 'Coal' }],
  ['furnace oil', { section: 'fuel', canonicalName: 'Furnace Oil' }]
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
    num: parseFloat(match[1]) || 0,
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

    const supplierMap = new Map();
    const itemTotalsMap = new Map();

    for (const v of vouchers) {
      if (!v) continue;
      const vDate = readVal(v.DATE).replace(/-/g, '');
      const supplier = readVal(v.PARTYLEDGERNAME) || 'Unspecified Supplier';
      const vType = readVal(v.VOUCHERTYPENAME).toLowerCase();

      const entries = v['ALLINVENTORYENTRIES.LIST'] || v.ALLINVENTORYENTRIES || [];
      const entryList = Array.isArray(entries) ? entries : [entries];

      for (const entry of entryList) {
        if (!entry) continue;
        const rawItemName = readVal(entry.STOCKITEMNAME);
        const itemMeta = ALLOWED_ITEMS.get(rawItemName.toLowerCase());
        if (!itemMeta) continue;

        const isPositive = readVal(entry.ISDEEMEDPOSITIVE).toLowerCase() === 'yes';
        const isInwardVoucher =
          isPositive ||
          vType.includes('purchase') ||
          vType.includes('receipt') ||
          vType.includes('journal');
        if (!isInwardVoucher) continue;

        const rawQty = readVal(entry.ACTUALQTY) || readVal(entry.BILLEDQTY);
        const parsedQty = parseQty(rawQty);
        const norm = normalizeToKg(parsedQty.num, parsedQty.unit);
        const isToday = vDate === todayTally;

        const supKey = `${itemMeta.canonicalName.toLowerCase()}|||${supplier.toLowerCase()}`;
        if (!supplierMap.has(supKey)) {
          supplierMap.set(supKey, {
            section: itemMeta.section,
            item: itemMeta.canonicalName,
            supplier,
            todayKg: 0,
            monthKg: 0,
            preferTon: norm.isTon,
            fallbackUnit: norm.unit
          });
        }
        const supRow = supplierMap.get(supKey);
        supRow.monthKg += norm.value;
        if (isToday) supRow.todayKg += norm.value;
        if (norm.isTon) supRow.preferTon = true;

        const itemKey = itemMeta.canonicalName.toLowerCase();
        if (!itemTotalsMap.has(itemKey)) {
          itemTotalsMap.set(itemKey, {
            section: itemMeta.section,
            item: itemMeta.canonicalName,
            todayKg: 0,
            monthKg: 0,
            preferTon: norm.isTon,
            fallbackUnit: norm.unit
          });
        }
        const itemRow = itemTotalsMap.get(itemKey);
        itemRow.monthKg += norm.value;
        if (isToday) itemRow.todayKg += norm.value;
        if (norm.isTon) itemRow.preferTon = true;
      }
    }

    const supplierRows = Array.from(supplierMap.values()).map((r) => ({
      section: r.section,
      item: r.item,
      supplier: r.supplier,
      todayReceived: formatQty(r.todayKg, r.preferTon, r.fallbackUnit),
      monthReceived: formatQty(r.monthKg, r.preferTon, r.fallbackUnit)
    }));

    const itemSummaryRows = Array.from(itemTotalsMap.values()).map((r) => ({
      section: r.section,
      item: r.item,
      todayReceived: formatQty(r.todayKg, r.preferTon, r.fallbackUnit),
      monthReceived: formatQty(r.monthKg, r.preferTon, r.fallbackUnit)
    }));

    const dd = String(targetDate.getDate()).padStart(2, '0');
    const mm = String(targetDate.getMonth() + 1).padStart(2, '0');
    const yyyy = targetDate.getFullYear();

    res.json({
      dateDisplay: `${dd}.${mm}.${yyyy}`,
      rawSupplierRows: supplierRows.filter((r) => r.section === 'raw'),
      fuelSupplierRows: supplierRows.filter((r) => r.section === 'fuel'),
      rawItemSummary: itemSummaryRows.filter((r) => r.section === 'raw'),
      fuelItemSummary: itemSummaryRows.filter((r) => r.section === 'fuel')
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/debug-vouchers', async (req, res) => {
  try {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const fromTally = toTallyDate(monthStart);
    const toTally = toTallyDate(now);
    const vouchers = await fetchMonthVouchers(fromTally, toTally);

    const sample = vouchers.slice(0, 5).map((v) => {
      const entries = v['ALLINVENTORYENTRIES.LIST'] || v.ALLINVENTORYENTRIES || [];
      const list = Array.isArray(entries) ? entries : [entries];
      return {
        date: readVal(v.DATE),
        type: readVal(v.VOUCHERTYPENAME),
        party: readVal(v.PARTYLEDGERNAME),
        items: list.map((e) => ({
          item: e && readVal(e.STOCKITEMNAME),
          qty: e && (readVal(e.ACTUALQTY) || readVal(e.BILLEDQTY)),
          pos: e && readVal(e.ISDEEMEDPOSITIVE)
        }))
      };
    });

    res.json({
      fromTally,
      toTally,
      totalVouchers: vouchers.length,
      sample
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log('Filtered Receiving Report app running at http://localhost:' + PORT);
});