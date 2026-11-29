// Used by the run dashboard and the WebEVM Savings borrower card.
const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const money = (raw) => raw === null ? "Unavailable" : USD.format(Number(raw) / 1e6);
const value = (book, key, sign) => book[key] === null ? null : BigInt(book[key]) * sign;

const SECTIONS = [
  ["Balance sheet", [
    ["asset", "Home or land"], ["cash", "USDC cash"], ["fund", "USD savings fund"],
    ["tokens", "Commodity tokens"], ["held", "BUCK cash"], ["basket", "Basket holdings"],
    ["premium", "Refundable BUCK premium"], ["relief", "Marked Jubilee relief"],
    ["mortgage", "USD mortgage", -1n], ["buck_debt", "BUCK principal at USD mark", -1n],
    ["living_due", "Living expenses owed", -1n], ["insurance_due", "Insurance owed", -1n],
    ["net_worth", "Net worth including property"],
  ]],
  ["Change in net worth since arrival", [
    ["opening_worth", "Opening net worth"], ["wages", "Wages / saving income"], ["pension", "Pension"],
    ["fund_return", "USD fund investment return"], ["distributions", "Fund distributions spent", -1n],
    ["living", "Living expenses incurred", -1n], ["insurance", "External insurance incurred", -1n],
    ["interest", "USD mortgage interest accrued", -1n], ["closing", "Closing costs", -1n],
    ["penalty", "Mortgage prepayment penalties", -1n], ["net_market", "BUCK and TOKEN activity and marks"],
    ["other_cash", "Unreconciled cash movement"], ["net_worth", "Ending net worth"],
  ]],
  ["USD mortgage reconciliation", [
    ["opening_mortgage", "Opening mortgage balance"], ["interest", "Interest accrued"],
    ["normal_bank_paid", "Scheduled and sale mortgage payments", -1n], ["refinance", "Mortgage paid at refinance", -1n],
    ["mortgage", "Ending mortgage balance"],
  ]],
  ["Cash received and paid since arrival", [
    ["opening_cash", "Opening cash"], ["wages", "Wages / saving income"], ["pension", "Pension received"],
    ["fund_contributions", "Wages directed to the USD fund", -1n],
    ["fund_draw", "Withdrawn from USD fund into cash"], ["sale", "Property sale proceeds"],
    ["market_sales", "BUCK and TOKEN sale proceeds"], ["market_buys", "BUCK purchases", -1n],
    ["living_paid", "Living expenses paid", -1n], ["insurance_paid", "External insurance paid", -1n],
    ["normal_bank_paid", "Scheduled and sale mortgage payments", -1n], ["refinance", "Mortgage paid at refinance", -1n],
    ["closing", "Closing costs paid", -1n], ["penalty", "Prepayment penalties paid", -1n],
    ["other_cash", "Unreconciled cash movement"], ["cash", "Ending cash"],
  ]],
];

function el(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

export function householdStatementView() {
  const wrapper = el("div");
  wrapper.className = "financial-statement";
  const unavailable = el("p", "Financial statements are available for new canonical household records.");
  const reportBody = el("div"), summary = el("p");
  const pending = el("p"), relief = el("p");
  const provisional = el("p", "A transaction is awaiting reconciliation. Cash and debt can reflect different confirmation stages.");
  wrapper.append(unavailable, reportBody);
  reportBody.append(summary, provisional, pending, relief);
  const fields = [];
  for (const [title, rows] of SECTIONS) {
    const table = el("table"), caption = el("caption", title), head = el("thead"), headers = el("tr"), body = el("tbody");
    table.append(caption, head, body);
    head.append(headers);
    for (const label of ["USD", "BUCK household", "Conventional mortgage", "Difference"]) {
      const cell = el("th", label);
      cell.scope = "col";
      headers.append(cell);
    }
    for (const [key, label, sign = 1n] of rows) {
      const row = el("tr"), name = el("th", label);
      const actualCell = el("td"), baselineCell = el("td"), differenceCell = el("td");
      name.scope = "row";
      row.append(name, actualCell, baselineCell, differenceCell);
      body.append(row);
      fields.push({ key, sign, row, actualCell, baselineCell, differenceCell });
    }
    const scroll = el("div");
    scroll.className = "financial-statement-table";
    scroll.tabIndex = 0;
    scroll.setAttribute("role", "region");
    scroll.setAttribute("aria-label", title);
    scroll.append(table);
    reportBody.append(scroll);
  }
  reportBody.append(el("p", "BUCK amounts use the same bid or ask as the household’s net BUCK position. Market activity combines net cash from trades with current BUCK and commodity marks."));

  function update(report) {
    unavailable.hidden = report?.schema === 1;
    reportBody.hidden = !unavailable.hidden;
    if (reportBody.hidden) return;
    const { buck, mortgage } = report;
    const gap = BigInt(buck.net_worth) - BigInt(mortgage.net_worth);
    summary.textContent = `Bank books through day ${report.day} · BUCK minus conventional net worth ${money(gap)}`;
    provisional.hidden = !report.provisional;
    pending.hidden = BigInt(report.pending_income) === 0n;
    pending.textContent = pending.hidden ? "" : `${money(report.pending_income)} in scheduled cash credits awaiting confirmation.`;
    relief.hidden = !report.relief_unavailable && !report.relief_limited;
    relief.textContent = report.relief_unavailable ? "Jubilee relief is unmarked and excluded from net worth."
      : "Marked Jubilee relief exceeds currently available payout liquidity.";
    for (const { key, sign, row, actualCell, baselineCell, differenceCell } of fields) {
      const actual = value(buck, key, sign), baseline = value(mortgage, key, sign);
      row.hidden = key === "other_cash" && actual === 0n && baseline === 0n;
      actualCell.textContent = money(actual);
      baselineCell.textContent = money(baseline);
      differenceCell.textContent = actual === null || baseline === null ? "—" : money(actual - baseline);
    }
  }

  return { element: wrapper, update };
}
