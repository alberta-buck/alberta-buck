import { ownerLabour } from "../../../src/agents/owner-labour.js";
import { amount, fill, h, money, parseAmount } from "./dom.js";

// A frozen comparison. A running world must never overwrite an edited project.
export function ownerLabourPanel(readHousehold) {
  const result = h("dl", { class: "kv" });
  const note = h("p", { class: "hint", role: "status" });
  const source = h("p", { class: "hint" }, "Illustrative household. Edit any assumption.");
  const fields = {};
  function field(key, label, value, pct = false) {
    const input = h("input", { type: "number", required: true, value, min: key === "usd_per_buck" ? 0.000001 : 0,
      max: pct ? 100 : 1e12, step: pct ? "0.01" : "0.000001", oninput: update });
    fields[key] = { label, input, pct };
    return h("label", { class: "field" }, h("span", { class: "field-label" }, label), input);
  }
  function update() {
    const values = {};
    for (const [key, { label, input, pct }] of Object.entries(fields)) {
      if (!input.validity.valid) {
        fill(result);
        note.textContent = `Check the value for ${label}.`;
        return;
      }
      values[key] = pct ? Math.round(input.valueAsNumber * 100)
        : parseAmount(input.valueAsNumber.toFixed(6), label, { zero: true });
    }
    const out = ownerLabour(values);
    const line = (label, raw, unit) => [h("dt", {}, label), h("dd", {}, money(raw, unit))];
    fill(result, ...line("Cash after materials", out.remaining_cash_usdc, "USDC"),
      ...line("Wealth change vs paid work", out.net_worth_delta_usdc, "USDC"),
      ...line("Additional credit limit available", out.added_credit_buck, "BUCK"),
      ...line("Premium if financed", out.premium_buck, "BUCK"),
      ...line("Potential new spendable BUCK", out.spendable_buck, "BUCK"));
    note.textContent = !out.affordable ? "Savings cannot fund the work while preserving the cash reserve. The estimate assumes no advance against unfinished work."
      : out.spendable_buck === 0n ? "At these terms the improvement provides no additional spendable BUCK."
      : "Drawing credit adds an equal principal liability. The change in wealth above excludes financing and comes from the work itself.";
  }
  function copy() {
    const { books, rows } = readHousehold();
    const selected = books?.selected, book = selected?.statement?.buck;
    const close = rows.findLast((row) => row.day === books?.day);
    if (!book || !close?.bu || selected.principal == null || [book.cash, book.asset, book.mortgage].some(v => v == null)) {
      source.textContent = "Waiting for a matching household statement and market close.";
      return;
    }
    const eligible = BigInt(book.asset) - BigInt(book.mortgage);
    fields.eligible_before_usdc.input.value = amount(eligible > 0n ? eligible : 0n).replaceAll(",", "");
    fields.principal_buck.input.value = amount(BigInt(selected.principal)).replaceAll(",", "");
    fields.cash_usdc.input.value = amount(BigInt(book.cash)).replaceAll(",", "");
    fields.k_bp.input.value = (close.k * 100).toFixed(2);
    fields.usd_per_buck.input.value = close.bu.toFixed(6);
    const label = books.roster.find(m => m.member === selected.member)?.label ?? selected.member;
    source.textContent = `Copied ${label}, day ${close.day}. Property less mortgage estimates eligible value. Check the project, reserve and premium assumptions for the entire account.`;
    update();
  }
  const panel = h("details", {}, h("summary", {}, "What if I improve my own property?"),
    h("p", { class: "hint" }, "Compare doing the work yourself with taking paid work over the same period. Use zero forgone wages when no paid work is available. Reserve enough for bills through appraisal. Set insurer acceptance to zero to test a delay or refusal."),
    h("button", { type: "button", onclick: copy }, "Copy selected household and market"), source,
    h("div", { class: "row" },
      field("cash_usdc", "Cash before work (USDC)", 20000),
      field("reserve_usdc", "Cash needed for bills (USDC)", 10000),
      field("materials_usdc", "Materials and other costs (USDC)", 4000),
      field("forgone_wages_usdc", "Forgone net wages (USDC)", 5000)),
    h("div", { class: "row" },
      field("eligible_before_usdc", "Eligible value before work (USDC)", 200000),
      field("added_value_usdc", "Increase in market value (USDC)", 15000),
      field("accepted_bp", "Insurer acceptance of increase (%)", 100, true),
      field("principal_buck", "Existing principal (BUCK)", 50000)),
    h("div", { class: "row" },
      field("k_bp", "K at appraisal (%)", 50, true),
      field("usd_per_buck", "Appraisal rate (USDC per BUCK)", 1),
      field("premium_bp", "Upfront premium on accepted value (%)", 2.5, true)),
    result, note, h("p", { class: "hint" }, "This estimate leaves the simulation unchanged. Actual issuance requires approved coverage, funding and available credit at settlement."));
  update();
  return panel;
}
