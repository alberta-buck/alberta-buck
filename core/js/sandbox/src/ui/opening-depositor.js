import { h, amount, parseAmount } from "./dom.js";

const display = (raw) => amount(BigInt(raw));
const money = (raw, unit) => `${display(raw)} ${unit}`;
const safeText = (value) => String(value ?? "—");

export function openingDepositorPanel(submit) {
  let generation = 0, busy = false, current = null;
  const type = h("select", { "aria-label": "Opening action", "data-key": "opening-action" },
    h("option", { value: "buy" }, "Buy discounted BUCK"),
    h("option", { value: "withdraw" }, "Withdraw shares"));
  const amountInput = h("input", { type: "text", inputmode: "decimal", autocomplete: "off", value: "10000", "aria-label": "Daily amount", "data-key": "opening-amount" });
  const amountLabel = h("span", { class: "opening-depositor-label", id: "opening-amount-label" }, "USDC daily budget");
  amountInput.setAttribute("aria-labelledby", "opening-amount-label");
  const discountInput = h("input", { type: "number", min: "0", max: "99.99", step: ".01", required: true, value: "2", "aria-label": "Minimum discount percent", "data-key": "opening-discount" });
  const daysInput = h("input", { type: "number", min: "1", max: "3650", step: "1", required: true, value: "1", "aria-label": "Plan days", "data-key": "opening-days" });
  const discountField = h("label", { class: "opening-field" }, h("span", {}, "Minimum discount"), h("span", { class: "opening-input-unit" }, discountInput, h("span", {}, "%")));
  const actionButton = h("button", { type: "submit", class: "primary" }, "Queue next day");
  const cancelButton = h("button", { type: "button" }, "Cancel plan");
  const status = h("p", { class: "opening-message", role: "status", "aria-live": "polite", hidden: true });
  const planText = h("p", { class: "opening-plan" });
  const lastText = h("p", { class: "opening-last" });
  const balance = h("dl", { class: "opening-balances" });
  const receipts = h("div", { class: "opening-receipts" });
  const positionDetails = h("details", { class: "opening-position-list" }, h("summary", {}));
  const positionList = h("ul", {});
  positionDetails.append(positionList);
  const form = h("form", { class: "opening-controls" },
    h("label", { class: "opening-field" }, h("span", {}, "Action"), type),
    h("label", { class: "opening-field" }, amountLabel, amountInput),
    discountField,
    h("label", { class: "opening-field" }, h("span", {}, "Days"), daysInput),
    h("div", { class: "opening-buttons" }, actionButton, cancelButton));
  const el = h("section", { class: "card opening-depositor", hidden: true, "aria-labelledby": "opening-depositor-title" },
    h("div", { class: "card-head opening-head" }, h("h3", { id: "opening-depositor-title" }, "Opening depositor")),
    h("p", { class: "opening-explainer" }, "Net worth includes the external USDC reserve and the basket mark before exit costs. Each simulated day tries one purchase or draws from one receipt. BUCK stays in this wallet. Step or resume to execute. Receipt symbols identify the original deposits. Each owns a share of the entire basket."),
    h("div", { class: "opening-summary" }, balance),
    receipts,
    h("div", { class: "opening-schedule" }, h("h4", {}, "Daily plan"), planText, lastText),
    form, status);

  const rows = [
    ["Basket shares", "shares", "shares"], ["Basket value", "markBuck", "BUCK"],
    ["Reserve", "cashUsdc", "USDC"], ["Wallet", "cashBuck", "BUCK"],
    ["Net worth", "netWorthUsdc", "USDC"], ["Spent", "spentUsdc", "USDC"],
    ["Bought", "boughtBuck", "BUCK"], ["Withdrawn", "withdrawnBuck", "BUCK"],
    ["Shares redeemed", "retiredShares", "shares"],
  ];
  function makeBalance() {
    balance.replaceChildren(...rows.map(([label, key, unit]) => h("div", { class: "opening-balance" },
      h("dt", {}, label), h("dd", { "data-balance": key }, h("span", { class: "num" }, "0.000000"), h("span", { class: "unit" }, unit)))));
  }
  makeBalance();
  function showAction() {
    const buy = type.value === "buy";
    amountLabel.textContent = buy ? "USDC daily budget" : "Shares per day";
    discountInput.disabled = discountField.hidden = !buy;
    cancelButton.hidden = !current?.plan;
  }
  type.addEventListener("change", showAction);

  async function run(request) {
    if (busy) return;
    const ticket = generation;
    busy = true;
    status.hidden = true;
    actionButton.disabled = cancelButton.disabled = true;
    try {
      const next = await submit(request);
      if (ticket !== generation) return;
      if (next) update(next);
    } catch (error) {
      if (ticket === generation) {
        status.textContent = error?.reason ?? error?.message ?? "The plan could not be updated.";
        status.className = "opening-message error";
        status.hidden = false;
      }
    } finally {
      if (ticket === generation) {
        busy = false;
        actionButton.disabled = Boolean(current?.plan);
        cancelButton.disabled = false;
      }
    }
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const raw = amountInput.value.trim();
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,6})?$/.test(raw) || Number(raw.replace(/,/g, "")) <= 0) {
      status.textContent = "Enter a positive amount with up to six decimals.";
      status.className = "opening-message error";
      status.hidden = false;
      amountInput.focus();
      return;
    }
    const days = Number(daysInput.value), discount = Number(discountInput.value);
    if (!Number.isInteger(days) || days < 1 || days > 3650 || (type.value === "buy" && (!Number.isFinite(discount) || discount < 0 || discount > 99.99))) {
      status.textContent = "Check the discount and day range.";
      status.className = "opening-message error";
      status.hidden = false;
      return;
    }
    const discountBp = type.value === "buy" ? Math.round(discount * 100) : 0;
    run({ action: type.value, amount: String(parseAmount(raw)), discountBp, days });
  });
  cancelButton.addEventListener("click", () => run({ action: "cancel" }));

  function update(state) {
    if (!state) {
      generation++;
      busy = false;
      current = null;
      el.hidden = true;
      status.hidden = true;
      actionButton.disabled = cancelButton.disabled = false;
      return;
    }
    current = state;
    el.hidden = false;
    for (const [, key] of rows) {
      const node = balance.querySelector(`[data-balance="${key}"] .num`);
      if (node) node.textContent = display(state[key]);
    }
    positionList.replaceChildren();
    if (state.positions?.length) {
      positionDetails.hidden = false;
      positionDetails.querySelector("summary").textContent = `${state.positions.length} receipt position${state.positions.length === 1 ? "" : "s"}`;
      for (const position of state.positions) {
        positionList.append(h("li", {}, h("span", { class: "opening-symbol" }, `#${position.id} · ${safeText(position.symbol)}`),
          h("span", { class: "opening-position-values" }, `${display(position.shares)} shares · ${money(position.markBuck, "BUCK")} mark`)));
      }
      if (!receipts.contains(positionDetails)) receipts.replaceChildren(positionDetails);
    } else {
      positionDetails.hidden = true;
      receipts.replaceChildren(h("p", { class: "hint" }, "No receipt positions"));
    }
    planText.textContent = state.plan
      ? `${state.plan.action === "buy" ? "Buy discounted BUCK" : "Withdraw shares"} · ${display(state.plan.amount)} ${state.plan.action === "buy" ? "USDC per day" : "shares per day"} · ${state.plan.action === "buy" ? `${(state.plan.discountBp / 100).toFixed(2)}% minimum discount · ` : ""}${state.plan.days} day${state.plan.days === 1 ? "" : "s"}`
      : "No plan queued";
    const last = state.last;
    lastText.textContent = last ? [
      `Last attempt · day ${last.day}`, last.status,
      ...(last.paid == null ? [] : [`Paid ${money(last.paid, last.action === "buy" ? "USDC" : "shares")}`]),
      ...(last.received == null ? [] : [`Received ${money(last.received, "BUCK")}`]),
      ...(last.supplyDelta == null ? [] : [`Supply change from action ${money(last.supplyDelta, "BUCK")}`]),
    ].join(" · ") : "No attempt yet";
    showAction();
    if (!busy) { actionButton.disabled = Boolean(state.plan); cancelButton.disabled = false; }
  }
  return { el, update };
}
