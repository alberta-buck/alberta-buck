"""USD balance sheets and cumulative cash/activity reconciliation for one household."""


def _side(*, asset, cash, fund, mortgage, living_due, insurance_due, opening_cash, face, opening_mortgage,
          wages, pension, contributions, fund_draw, fund_return, distributions,
          living, insurance, interest, bank_paid, sale=0, refinance=0, closing=0, penalty=0,
          market_sales=0, market_buys=0, tokens=0, held=0, basket=0, premium=0, relief=0, buck_debt=0,
          buck_rounding=0):
    cash_explained = (opening_cash + wages + pension + fund_draw + sale + market_sales
                      - living - insurance - bank_paid - closing - penalty - market_buys)
    buck_value = held + basket + premium + (relief or 0) - buck_debt + buck_rounding
    return dict(
        asset=asset, cash=cash, fund=fund, tokens=tokens, held=held, basket=basket, premium=premium, relief=relief,
        mortgage=mortgage, buck_debt=buck_debt, living_due=living_due, insurance_due=insurance_due,
        buck_rounding=buck_rounding,
        net_worth=asset + cash + fund + tokens + buck_value - mortgage - living_due - insurance_due,
        opening_worth=face + opening_cash - opening_mortgage, opening_mortgage=opening_mortgage,
        wages=wages + contributions, pension=pension, fund_return=fund_return, distributions=distributions,
        living=living + living_due, insurance=insurance + insurance_due, interest=interest,
        closing=closing, penalty=penalty, net_market=market_sales - market_buys + tokens + buck_value,
        other_cash=cash - cash_explained,
        opening_cash=opening_cash, cash_wages=wages, fund_contributions=contributions, fund_draw=fund_draw,
        living_paid=living, insurance_paid=insurance, normal_bank_paid=bank_paid - refinance, refinance=refinance,
        sale=sale, market_sales=market_sales, market_buys=market_buys,
    )


def statement(agent, cash, tokens, buck, flags):
    cal, a = getattr(agent, "calendar_machine", None), agent
    if cal is None or not cal.bound:
        return None
    common = dict(face=a._face0, opening_mortgage=a._mortgage0, contributions=cal.fund_contributions)
    actual = _side(
        **common, asset=0 if a._sold else a._face0, cash=cash, fund=a.usd_fund, mortgage=a.mortgage,
        living_due=a.living_arrears, insurance_due=a.premium_arrears, opening_cash=cal.actual_opening,
        wages=cal.wages_paid, pension=cal.pension_paid, fund_draw=a.usd_fund_paid - cal.fund_distributed,
        fund_return=cal.fund_return, distributions=cal.fund_distributed, living=a.living_paid,
        insurance=a.ext_premium, interest=a.external_interest, bank_paid=a.external_paid,
        sale=a._face0 if a._sold else 0, refinance=cal.refinanced, closing=a.switch_paid, penalty=a.penalty_paid,
        market_sales=a.market_sales, market_buys=a.market_purchases, tokens=tokens, **buck,
    )
    baseline = _side(
        **common, asset=0 if cal.shadow_sold else a._face0, cash=a.hypo_cash, fund=a.hypo_fund,
        mortgage=a.hypo_mortgage, living_due=a.hypo_living_arrears, insurance_due=a.hypo_premium_arrears,
        opening_cash=cal.opening, wages=cal.wages_due, pension=cal.pension_due,
        fund_draw=cal.hypo_fund_paid - cal.hypo_fund_distributed, fund_return=cal.hypo_fund_return,
        distributions=cal.hypo_fund_distributed, living=a.hypo_living, insurance=a.hypo_premium,
        interest=a.hypo_interest, bank_paid=a.hypo_paid, sale=a._face0 if cal.shadow_sold else 0,
    )
    return dict(schema=1, day=cal.day, pending_income=str(cal.income_due),
                provisional=a._net_uncertain(), **flags,
                buck={k: str(v) if v is not None else None for k, v in actual.items()},
                mortgage={k: str(v) if v is not None else None for k, v in baseline.items()})
