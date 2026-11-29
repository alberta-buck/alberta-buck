// USD balance sheets and cumulative cash/activity reconciliation, as in household_statement.py.
function side({
  asset, cash, fund, mortgage, living_due, insurance_due, opening_cash, face, opening_mortgage,
  wages, pension, contributions, fund_draw, fund_return, distributions,
  living, insurance, interest, bank_paid, sale = 0n, refinance = 0n, closing = 0n, penalty = 0n,
  market_sales = 0n, market_buys = 0n, tokens = 0n, held = 0n, basket = 0n, premium = 0n,
  relief = 0n, buck_debt = 0n, buck_rounding = 0n,
}) {
  const cashExplained = opening_cash + wages + pension + fund_draw + sale + market_sales
    - living - insurance - bank_paid - closing - penalty - market_buys;
  const buckValue = held + basket + premium + (relief ?? 0n) - buck_debt + buck_rounding;
  return {
    asset, cash, fund, tokens, held, basket, premium, relief, mortgage, buck_debt, living_due, insurance_due, buck_rounding,
    net_worth: asset + cash + fund + tokens + buckValue - mortgage - living_due - insurance_due,
    opening_worth: face + opening_cash - opening_mortgage, opening_mortgage,
    wages: wages + contributions, pension, fund_return, distributions,
    living: living + living_due, insurance: insurance + insurance_due, interest, closing, penalty,
    net_market: market_sales - market_buys + tokens + buckValue,
    other_cash: cash - cashExplained,
    opening_cash, cash_wages: wages, fund_contributions: contributions, fund_draw, living_paid: living,
    insurance_paid: insurance, normal_bank_paid: bank_paid - refinance, refinance, sale, market_sales, market_buys,
  };
}

export function householdStatement(a, cash, tokens, buck, flags) {
  const cal = a.calendarMachine;
  if (!cal?.bound) return null;
  const common = { face: a.face, opening_mortgage: a.mortgage0, contributions: cal.fundContributions };
  const actual = side({
    ...common, asset: a.sold ? 0n : a.face, cash, fund: a.usdFund, mortgage: a.mortgage,
    living_due: a.livingArrears, insurance_due: a.premiumArrears, opening_cash: cal.actualOpening,
    wages: cal.wagesPaid, pension: cal.pensionPaid, fund_draw: a.usdFundPaid - cal.fundDistributed,
    fund_return: cal.fundReturn, distributions: cal.fundDistributed, living: a.livingPaid, insurance: a.extPremium,
    interest: a.externalInterest, bank_paid: a.externalPaid, sale: a.sold ? a.face : 0n,
    refinance: cal.refinanced, closing: a.switchPaid, penalty: a.penaltyPaid,
    market_sales: a.marketSales, market_buys: a.marketPurchases, tokens, ...buck,
  });
  const baseline = side({
    ...common, asset: cal.shadowSold ? 0n : a.face, cash: a.hypoCash, fund: a.hypoFund,
    mortgage: a.hypoMortgage, living_due: a.hypoLivingArrears, insurance_due: a.hypoPremiumArrears,
    opening_cash: cal.opening, wages: cal.wagesDue, pension: cal.pensionDue,
    fund_draw: cal.hypoFundPaid - cal.hypoFundDistributed, fund_return: cal.hypoFundReturn,
    distributions: cal.hypoFundDistributed, living: a.hypoLiving, insurance: a.hypoPremium,
    interest: a.hypoInterest, bank_paid: a.hypoPaid, sale: cal.shadowSold ? a.face : 0n,
  });
  const wire = (book) => Object.fromEntries(Object.entries(book).map(([k, value]) => [k, value === null ? null : String(value)]));
  return { schema: 1, day: cal.day, pending_income: String(cal.incomeDue), provisional: a.netUncertain(), ...flags,
    buck: wire(actual), mortgage: wire(baseline) };
}
