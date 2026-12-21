"""Run both conversion directions through the canonical Python EVM builder."""
from dataclasses import replace
from types import SimpleNamespace

from alberta_buck.sim import experiment, identity
from alberta_buck.sim.chain import Chain
from alberta_buck.sim.conversion_routes import best_conversion_route, setup_conversion_routes, size_conversion_route
from alberta_buck.sim.deploy import deploy
from alberta_buck.sim.direct_mint import BootstrapDMAgent
from alberta_buck.sim.loop import turn_wheel
from alberta_buck.sim.operating_economy import OperatingEconomy, OperatingSettings
from alberta_buck.sim.pyrevm_backend import PyrevmAnvil
from alberta_buck.sim.scenario import ROUTING
from buck_core import observe_net_market

RAW = 10**6


def test_route_sizes_apply_both_depth_limits_in_raw_units():
    usd, commodity, cap = 400_000 * RAW, 200_000 * 10**18, 100 * 10**18
    amount, intermediate = size_conversion_route(5000 * RAW, usd, commodity, 3000, cap)
    assert amount < usd // 400
    assert cap * 99 // 100 < intermediate <= cap
    quotes = [SimpleNamespace(expected=e, amount=a) for e, a in ((100, 100), (110, 95), (110, 80))]
    assert best_conversion_route(quotes) == quotes[-1]
    assert best_conversion_route(quotes, 110) is None


def test_holder_routes_consume_shared_depth_and_retain_confirmed_partial_proceeds(monkeypatch):
    monkeypatch.setenv("SIM_WHEEL_ARB", "0")
    monkeypatch.setattr(BootstrapDMAgent, "_counter", 0)
    scenario = replace(ROUTING, tokens=ROUTING.tokens[:2], csv_files=ROUTING.csv_files[:2], days=1, agents={})
    scenario.experiment = experiment.load(None, sets=["deploy.target_buck_m=1", "deploy.target_buck_lp_m=1"])
    rng = identity.seeded_rng(scenario.seed)
    with PyrevmAnvil(port=0) as evm:
        chain = Chain(evm.w3, evm.w3.eth.accounts[0])
        d = deploy(chain, evm, scenario, rng, verbose=False)
        for index in range(2):
            seeder = BootstrapDMAgent(index)
            seeder.setup(d, scenario, rng)
            seeder.bootstrap(d, scenario, {})
        for _ in range(8):
            evm.warp_to(d.w3.eth.get_block("latest")["timestamp"] + 1801)
            turn_wheel(d, rounds=1)
            if all(d.basket.functions.liquidityOf(i).call() for i in range(2)):
                break
        assert all(d.basket.functions.liquidityOf(i).call() for i in range(2))

        wallet = chain.deploy("SimLP")
        identity.bind_as_operator(chain, d.reg, wallet.address, True, False)
        for target, args in ((d.buck, [d.permit2.address, 2**256 - 1]),
                             (d.permit2, [d.buck.address, d.router.address, 2**160 - 1, 2**48 - 1])):
            chain.send(wallet.functions.exec(target.address, target.encode_abi("approve", args=args)))
        chain.send(d.usdc.functions.mint(wallet.address, 100_000 * RAW))
        routes = setup_conversion_routes(d, [wallet])

        def direct():
            return observe_net_market(chain, d.buck, d.usdc, d.pool_ub, d.fee_ub)

        def balance(token):
            return token.functions.balanceOf(wallet.address).call()

        before = direct()
        purchase = best_conversion_route(routes.quote("buy", 10 * RAW, before))
        assert purchase.block_number == before.block_number
        direct_pool = chain.at("UniswapV3Pool", d.pool_ub)
        pools = [direct_pool, purchase.route.pool_usdc, purchase.route.pool_buck]
        prices = [p.functions.slot0().call()[0] for p in pools]
        cash = balance(d.usdc)
        bought = routes.execute(wallet, purchase)
        assert bought.status == "filled"
        assert len(bought.hashes) == 2
        assert bought.paid == purchase.amount
        assert bought.received >= purchase.minimum
        assert balance(d.usdc) == cash - bought.paid
        assert balance(purchase.route.token) == 0
        after = [p.functions.slot0().call()[0] for p in pools]
        assert after[0] == prices[0] and after[1] != prices[1] and after[2] != prices[2]

        sale = best_conversion_route(routes.quote("sell", bought.received // 2, direct()))
        sold = routes.execute(wallet, sale)
        assert sold.status == "filled"
        assert len(sold.hashes) == 2
        assert sold.paid == sale.amount
        assert sold.received >= sale.minimum
        assert balance(d.usdc) == cash - bought.paid + sold.received

        next_quote = best_conversion_route(routes.quote("buy", 10 * RAW, direct()))
        failed = routes.execute(wallet, replace(next_quote, minimum=next_quote.expected * 2))
        assert failed.status == "partial" and failed.refusal
        assert len(failed.hashes) == 2
        assert failed.received == 0
        assert failed.residual == failed.intermediate == balance(next_quote.route.token)
        assert balance(d.usdc) == cash - bought.paid + sold.received - failed.paid

        approval_quote = best_conversion_route(routes.quote("buy", 10 * RAW, direct()))
        token = approval_quote.route.token
        guard = approval_quote.route.market.guard
        chain.send(wallet.functions.exec(token.address, token.encode_abi("approve", args=[guard.address, 0])))
        stalled_second = routes.execute(wallet, approval_quote)
        assert stalled_second.status == "partial" and stalled_second.approval_stalled == "second"
        assert len(stalled_second.hashes) == 1 and stalled_second.received == 0
        chain.send(wallet.functions.exec(d.usdc.address, d.usdc.encode_abi("approve", args=[d.permit2.address, 0])))
        stalled_first = routes.execute(wallet, approval_quote)
        assert stalled_first.status == "approval_stalled" and stalled_first.paid == 0
        assert not stalled_first.hashes

        economy = OperatingEconomy(OperatingSettings(1, 0, 1000 * RAW, 0,
                                                     conversion_route="routed", convert_bp=5000))
        economy.setup(d, scenario, rng)
        economy._reserve(d, economy.citizen, 10 * RAW)
        frame = economy.frame(d, 0)
        trade, = frame["conversion_trades"]
        assert frame["conversion_route"] == "routed"
        assert frame["route_buy_filled_orders"] == "1"
        assert frame["buy_quoted_usdc"] == frame["bought_usdc"] == trade["paid"]
        assert frame["buy_received_buck"] == trade["received"]
        assert trade["wallet"] == "operating:citizens"
        assert trade["status"] == "filled" and len(trade["hashes"]) == 2
        assert all(int(q["input"]) <= int(trade["direct_input"]) for q in trade["candidates"])
