"""Opt-in two-leg conversion using the existing shared commodity pools."""
from dataclasses import dataclass, field
from math import isqrt

from web3.logs import DISCARD

from buck_core.net_market_quote import POOL_ABI, PPM, Q96, observe_net_market
from buck_core.net_world import NetMarketOps
from buck_core.router import encode_path, ur_exec_args
from buck_core.session import Expect, TransactionReceiptPending, TransactionReverted, _txhex
from alberta_buck.sim.router import MAX_SQRT_RATIO, MIN_SQRT_RATIO


def _output(reserve_in, reserve_out, fee, amount):
    effective = amount * (PPM - fee) // PPM
    return reserve_out * effective // (reserve_in + effective)


def size_conversion_route(amount, reserve_in, reserve_out, fee, second_cap):
    """Apply the direct reserve participation limit separately to both legs."""
    amount = min(amount, reserve_in // 400)
    if second_cap < reserve_out:
        effective = reserve_in * second_cap // (reserve_out - second_cap)
        amount = min(amount, effective * PPM // (PPM - fee))
    return amount, _output(reserve_in, reserve_out, fee, amount)


def best_conversion_route(quotes, minimum_expected=0):
    """Favor greater output and use lower input to break ties."""
    return max((q for q in quotes if q.expected > minimum_expected),
               key=lambda q: (q.expected, -q.amount), default=None)


def _dispatch(d, wallet, target, method, args, tag, *, expect=Expect.EITHER):
    return d.chain.send(wallet.functions.exec(target.address, target.encode_abi(method, args=args)),
                        tag=f"operating:route:{tag}", expect=expect)


@dataclass(frozen=True)
class _Route:
    symbol: str
    token: object
    pool_usdc: object
    pool_buck: object
    market: NetMarketOps


@dataclass(frozen=True)
class ConversionRouteQuote:
    side: str
    symbol: str
    amount: int
    expected: int
    direct_expected: int
    minimum: int
    intermediate: int
    minimum_intermediate: int
    second_cap: int
    block_number: int
    route: _Route = field(repr=False)
    limit: int = 0


@dataclass
class ConversionRouteResult:
    symbol: str
    status: str = "refused"
    paid: int = 0
    nominal_paid: int = 0
    received: int = 0
    intermediate: int = 0
    residual: int = 0
    hashes: list[str] = field(default_factory=list)
    refusal: str | None = None
    approval_stalled: str | None = None


@dataclass(frozen=True)
class _CommodityFill:
    paid: int
    received: int
    receipt: object


def _observe_commodity(d, route, block):
    def read(fn):
        return fn.call(block_identifier=block)

    sqrt = read(route.pool_usdc.functions.slot0())[0]
    liquidity = read(route.pool_usdc.functions.liquidity())
    if not sqrt or not liquidity or not read(route.pool_buck.functions.liquidity()):
        return None
    r0, r1 = liquidity * Q96 // sqrt, liquidity * sqrt // Q96
    usd, commodity = (r0, r1) if d.usdc.address.lower() < route.token.address.lower() else (r1, r0)
    if not usd or not commodity:
        return None
    buck = observe_net_market(d.chain, d.buck, route.token, route.pool_buck, d.fee_buck, block_number=block)
    return usd, commodity, buck


def _price_limit(d, route, quote):
    # A 0.5% limit on sqrt price bounds marginal price movement to about 1%.
    zero_for_one = route.token.address.lower() < d.buck.address.lower()
    sqrt = isqrt(quote.price_den if zero_for_one else quote.price_num)
    if zero_for_one:
        return max(sqrt * 9950 // 10_000, MIN_SQRT_RATIO + 1)
    return min(sqrt * 10_050 // 10_000 + 1, MAX_SQRT_RATIO - 1)


def _approved(d, wallet, token, amount, guard=None):
    def allowance(spender):
        return token.functions.allowance(wallet.address, spender).call()

    if guard is not None:
        return allowance(guard.address) >= amount
    permit_allowance, expiration, _nonce = d.permit2.functions.allowance(
        wallet.address, token.address, d.router.address).call()
    return (allowance(d.permit2.address) >= amount and permit_allowance >= amount
            and expiration >= d.w3.eth.get_block("latest")["timestamp"])


def _exchange_commodity(d, wallet, route, amount, minimum, *, buy):
    token_in, token_out = (d.usdc, route.token) if buy else (route.token, d.usdc)
    path = encode_path([token_in.address, d.fee_usdc, token_out.address])
    args = ur_exec_args(wallet.address, amount, path, minimum_out=minimum, payer_is_user=True)
    action = "buy-commodity" if buy else "sell-commodity"
    receipt = _dispatch(d, wallet, d.router, "execute", args, f"{route.symbol}:{action}")
    tx_hash = receipt.get("transactionHash") if receipt else None
    if not tx_hash or receipt.get("status") not in (0, 1):
        raise TransactionReceiptPending(tx_hash)
    if receipt["status"] == 0:
        raise TransactionReverted("execute", "conversion commodity leg refused", receipt)

    def transfer(token, sender, recipient):
        events = token.events.Transfer().process_receipt(receipt, errors=DISCARD)
        matched = [event["args"]["value"] for event in events
                   if event["address"].lower() == token.address.lower()
                   and event["args"]["from"].lower() == sender.lower()
                   and event["args"]["to"].lower() == recipient.lower()]
        if len(matched) != 1:
            raise ValueError("conversion commodity transfer evidence missing or ambiguous")
        return matched[0]

    try:
        paid = transfer(token_in, wallet.address, route.pool_usdc.address)
        received = transfer(token_out, route.pool_usdc.address, wallet.address)
        if not 0 < paid <= amount or received < minimum:
            raise ValueError("conversion commodity fill exceeds its bounds")
        return _CommodityFill(paid, received, receipt)
    except Exception as exc:
        raise TransactionReceiptPending(tx_hash) from exc


class ConversionRoutes:
    def __init__(self, deployment, routes):
        self.deployment = deployment
        self.routes = routes

    def quote(self, side, amount, direct_quote):
        if side not in ("buy", "sell"):
            raise ValueError("invalid conversion side")
        if amount <= 0:
            return []
        d, buy = self.deployment, side == "buy"
        quotes = []
        for route in self.routes:
            observation = _observe_commodity(d, route, direct_quote.block_number)
            if observation is None:
                continue
            usd, commodity, buck = observation
            second_cap = (buck.reserve_usdc if buy else commodity) // 400
            first = (usd, commodity, d.fee_usdc) if buy else (buck.reserve_buck, buck.reserve_usdc, buck.fee_ppm)
            size, intermediate = size_conversion_route(amount, *first, second_cap)
            expected = buck.buy_expected(intermediate) if buy else _output(commodity, usd, d.fee_usdc, intermediate)
            minimum, minimum_intermediate = expected * 99 // 100, intermediate * 995 // 1000
            if minimum and minimum_intermediate:
                direct = (direct_quote.buy_expected if buy else direct_quote.sell_expected)(size)
                limit = _price_limit(d, route, buck) if buy else 0
                quotes.append(ConversionRouteQuote(side, route.symbol, size, expected, direct, minimum,
                                                   intermediate, minimum_intermediate, second_cap,
                                                   direct_quote.block_number, route, limit))
        return quotes

    def execute(self, wallet, quote):
        d, route = self.deployment, quote.route
        if route not in self.routes:
            raise ValueError("conversion route was not configured")
        result = ConversionRouteResult(quote.symbol)
        buy = quote.side == "buy"
        if not _approved(d, wallet, d.usdc if buy else d.buck, quote.amount):
            result.status = "approval_stalled"
            result.approval_stalled = "first"
            return result
        try:
            first = (_exchange_commodity(d, wallet, route, quote.amount, quote.minimum_intermediate, buy=True)
                     if buy else route.market.sell_exact_input(wallet, route.pool_buck.address, quote.amount,
                                                              quote.minimum_intermediate, wallet.address, d.fee_buck))
            result.status = "partial"
            result.paid, result.intermediate, result.residual = first.paid, first.received, first.received
            result.nominal_paid = getattr(first, "nominal_paid", first.paid)
            result.hashes.append(_txhex(first.receipt["transactionHash"]))
            second_input = min(first.received, quote.second_cap)
            if not _approved(d, wallet, route.token, second_input, route.market.guard if buy else None):
                result.approval_stalled = "second"
                return result
            second = (route.market.buy_exact_input(wallet, route.pool_buck.address, second_input, quote.minimum,
                                                   wallet.address, quote.limit) if buy else
                      _exchange_commodity(d, wallet, route, second_input, quote.minimum, buy=False))
            if not 0 < second.paid <= second_input or second.received < quote.minimum:
                raise TransactionReceiptPending(second.receipt.get("transactionHash"))
            result.received = second.received
            result.residual -= second.paid
            if not result.residual and result.nominal_paid == quote.amount:
                result.status = "filled"
            result.hashes.append(_txhex(second.receipt["transactionHash"]))
        except TransactionReverted as exc:
            result.hashes.append(exc.transaction_hash)
            result.refusal = str(exc)
        return result


def setup_conversion_routes(d, wallets):
    """Install the existing guard per commodity. Keep liquidity in the shared pools."""
    def approve(wallet, target, args):
        return _dispatch(d, wallet, target, "approve", args, "approve", expect=Expect.OK)

    def approve_router(wallet, token):
        approve(wallet, token, [d.permit2.address, 2**256 - 1])
        approve(wallet, d.permit2, [token.address, d.router.address, 2**160 - 1, 2**48 - 1])

    for wallet in wallets:
        approve_router(wallet, d.usdc)
    routes = []
    for token, usd_address, buck_address in zip(d.tokens, d.pool_usdc, d.pool_buck, strict=True):
        if d.v3_factory.functions.getPool(d.usdc.address, token.address, d.fee_usdc).call().lower() != usd_address.lower():
            raise ValueError("conversion commodity market is not canonical")
        symbol = token.functions.symbol().call()
        guard = d.chain.deploy("BuckNetSwapGuard", d.buck.address, token.address, d.v3_factory.address,
                               tag=f"operating:route:{symbol}:guard")

        def execute(wallet, target, method, args, *, symbol=symbol):
            action = "buy-buck" if method == "buyExactInput" else "sell-buck"
            return _dispatch(d, wallet, target, method, args, f"{symbol}:{action}")

        market = NetMarketOps(d.chain, d.buck, guard, execute, router=d.router, settlement=token)
        for wallet in wallets:
            approve_router(wallet, token)
            approve(wallet, token, [guard.address, 2**256 - 1])
        pool_usdc = d.w3.eth.contract(address=usd_address, abi=POOL_ABI)
        pool_buck = d.w3.eth.contract(address=buck_address, abi=POOL_ABI)
        routes.append(_Route(symbol, token, pool_usdc, pool_buck, market))
    return ConversionRoutes(d, routes)
