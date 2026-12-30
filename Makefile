#
# Alberta Buck — Ethereum Smart Contracts
#
# Foundry/Anvil-based build, test, and local fork environment.
#

SHELL		= /bin/bash
.DEFAULT_GOAL	= help

# Start here. Targets run directly in a prepared shell; nix- adds the pinned
# toolchain, venv- adds this checkout's Python packages, and nix-venv- composes both.
# README-build.org, README-simulations.org and README-sandboxes.org explain each path.
.PHONY: help
help:
	@printf '%s\n' \
	  'Test everything after a change (doc/review/consolidation-plan.org):' \
	  '  make nix-venv-test-all             # every current test, tier by tier (-k: report every failing tier)' \
	  '  make nix-venv-test-worlds          # the five-year worlds (hours; WORLDS="life-A econ-F" picks some)' \
	  '  make nix-venv-compare COMPARE=leak # runs identical but for one setting (alberta_buck/sim/comparisons/)' \
	  'Build and test (README-build.org):' \
	  '  make nix-install nix-js-deps        # pinned Solidity and JavaScript dependencies' \
	  '  make nix-venv-setup                # create/repair .venv; install editable Python packages' \
	  '  make nix-venv-core-build-py        # compiled Python kernels' \
	  '  make nix-venv-core-net-math-test   # canonical uint256 math: Solidity, Rust, Python and JS' \
	  '  make nix-core-equilibrium-bootstrap-test  # canonical JS bootstrap, portfolios and guarded market' \
	  '  make nix-venv-savings-parity         # compare a small pyrevm / WebEVM Savings world' \
	  '  make nix-venv-sim-workbench         # launch dashboard recipes with SIM_WORKBENCH_ARGS' \
	  '  make nix-venv-economy-bootstrap-test  # canonical Python + JS deployment and pool bootstrap' \
	  '  make nix-venv-economy-accounting-test # bootstrap, household phases, portfolios and JSON/PDF' \
	  '  make nix-sim-build                 # simulation contracts and venue artifacts' \
	  '  make nix-test                      # Solidity tests' \
	  '  make nix-match-BuckCashTest        # unsigned cash and sponsor component tests' \
	  '  make nix-buck-accounting-test      # canonical Buck compound cash/NFT/Jubilee checks' \
	  '  make nix-basket-arb-test           # Carrying basket, funded net ROI and fee exchange' \
	  '  make nix-match-BuckCompoundBasketFlowTest  # real V3 credit issuance and rollback' \
	  '  make nix-match-BuckCompoundBasketRepaymentTest  # bounded principal settlement and locks' \
	  '  make nix-match-BuckCompoundDeskTest  # canonical desk issuance, net purchases and real repayment' \
	  '  make nix-match-BuckCompoundPriceUnitsTest  # nominal BVIB, net buybacks and pool turnover' \
	  '  make nix-match-JubileeWheelTest    # real fund reserve trades, maturity batches and block caps' \
	  '  make nix-match-BasketRetirementWheelTest  # cash-floor protected actual basket repayment' \
	  '  make nix-match-BasketCreditSetupTest  # production registry binding and public credit setup' \
	  '  make nix-match-BasketPublicLifecycleTest  # public issuance, retirement and real V3 exits' \
	  '  make nix-match-BasketMachineIdentityTest  # certified wheel, private keepers and nominal rewards' \
	  '  make nix-wallet-sandbox-test       # build and test canonical wallet UI, trades and restore' \
	  '  make nix-sandbox-local             # serve the sandbox locally; its Savings world runs in the tab' \
	  '  make nix-match-BuckNetMintMathTest # bounded issuance inversion and integer fuzzing' \
	  '  make nix-match-BuckNetMintCompatibilityTest  # the BuckNet facade (legacy): mint and batch quotes' \
	  '  make nix-match-BuckNetBurnMathTest # proposed retirement calculation and fuzzing' \
	  '  make nix-match-BuckNetBurnRoundingTest  # proposed calculation vs real settlements' \
	  '  make nix-match-BuckNetBurnCompatibilityTest  # ordinary-owner burn and block limits' \
	  '  make nix-match-JubileeBurnValuationTest  # wheel refresh under token guard' \
	  '  make nix-deploy-dry-run            # legacy stub-verifier bootstrap, no broadcast' \
	  '  make nix-venv-test-python           # Python tests (PYTEST_ARGS=...)' \
	  '  make nix-core-test-js               # JS tests (JS_TEST_ARGS=...)' \
	  '  make nix-venv-demurrage-reference  # 50-year holder, Jubilee and relief accounting' \
	  '  make nix-venv-demurrage-returns    # 50-year comparison of funded investment returns' \
	  '  make nix-venv-demurrage-test       # reference model regression tests' \
	  '  make nix-venv-net-demurrage-smoke  # canonical Buck accounting, Python + JS EVM' \
	  'Accounting port: doc/review/bucknet-economy-implementation.org (retains Buck.sol)' \
	  'Household economy (README-simulations.org):' \
	  '  make nix-venv-economy-plan          # inspect cells and exact parameter overrides' \
	  '  make nix-venv-economy-run CAMPAIGN=my-run CELLS=centre JOBS=2' \
	  '  make nix-venv-economy-report CAMPAIGN=my-run  # saved JSON -> PDFs and index' \
	  '  make nix-venv-sim-report SIM_REPORT_VECTORS="build/sim/run.json"  # standalone PDFs' \
	  '  make nix-venv-economy-test          # model, shared policy and runner regressions' \
	  'Basket research (README-simulations.org):' \
	  '  make basket-study-catalog           # stock and flow, signals, braking, anchors, archive' \
	  '  make nix-venv-basket-study-list     # discover saved campaigns, progress and failures' \
	  '  make nix-venv-basket-study-plan     # write the default stock matrix and price inputs' \
	  '  make nix-venv-basket-study-status BASKET_ID=NAME' \
	  'Interactive views (README-sandboxes.org):' \
	  '  make nix-sandbox SANDBOX_PORT=8980  # browser EVM, no Python economy' \
	  '  make nix-venv-sim-savings SIM_SAVINGS_PORT=8981  # server/page; household decisions still gated' \
	  '  make nix-core-demo-eqworld          # build JS economy page; household decisions still gated' \
	  'Contract packages (README-build.org; local build only):' \
	  '  make nix-contracts-dist            # emit npm and Python ABI/bytecode bundles' \
	  '  make nix-contracts-dist-check      # compiler and size checks on built artifacts' \
	  '  make nix-storage-layout-check      # the basket shell and its facets share one pinned layout' \
	  '  make nix-third-party-notices-check # package licences and generated notices' \
	  'Use make help without Nix or a venv; it starts no services or simulations.' \
	  'Every simulation and validation run -- start, re-run, steer, read the results: make help-runs'

# make help-runs prints the guide below, straight from this file.
.PHONY: help-runs
help-runs:
	@sed -n '/^# ── Runs: /,/^# ── End of the runs guide/p' $(firstword $(MAKEFILE_LIST)) | sed -e 's/^# \{0,1\}//'

# ── Runs: start, re-run and read every simulation and validation run ─────────────────────────────
#
# `make help-runs` prints this guide. Run everything from the repository root. The prefix picks the
# environment: nix- the pinned toolchain (forge, node, Chromium, emacs), venv- this checkout's Python
# packages, nix-venv- both (use it when in doubt). The values shown are the defaults.
#
# 0  Before the first run, and after pulling changes
#      make nix-install nix-js-deps        Solidity libraries (lib/) and npm packages; once per checkout
#      make nix-venv-setup                 .venv with the three Python packages, editable
#      make nix-venv-sim-build             the contracts and Uniswap artifacts every EVM run loads
#      make nix-venv-core-build-py         the Python kernels (buck_core)
#      make nix-venv-pyrevm-patched        our pyrevm (bounded journal): needed for runs of years;
#                                          pyrevm 0.3.7's memory grows ~11 MB a simulated day
#      make nix-core-js-artifacts          the JS contract bundle: rebuild it after ANY contract change,
#                                          or the JS worlds and the sandbox run the old contracts
#
# 1  Everything, as one group
#      make nix-venv-test-all              the seven validation tiers of section 2, in order; stops at
#                                          the first failing tier
#      make -k nix-venv-test-all           ... or runs every tier and names each one that failed
#      make nix-venv-test-worlds WORLD_JOBS=4    then the five-year worlds (3c; hours)
#
# 2  Validation, one tier at a time (each is make nix-venv-<tier>)
#      test-contracts    every forge suite (make nix-test). Narrower: make nix-match-<Contract>Test,
#                        make nix-unit-<test_function>, make nix-path-<File.t.sol> (its name, not its path)
#      test-kernels      the Rust kernels and the cross-language vectors
#      test-python-all   core/python, then alberta_buck/test (one process; about five minutes). Narrower:
#                        make nix-venv-test-python PYTEST_FILES=alberta_buck/test/test_x.py PYTEST_ARGS="-q -k y"
#      test-js           every current JS test on webevm, after rebuilding the contract bundle. Narrower:
#                        make nix-core-test-js JS_TEST_ARGS="test/x.webevm.test.js" (paths in core/js)
#      test-browsers     the net-math, wallet-sandbox and savings-sandbox pages in Chromium
#      test-packaging    the published contract packages, licence notices, Uniswap staging, formatting
#      test-smoke        30-day economy and lifecycle worlds, a 30-day JS world, the null comparison
#
# 3  Simulations, one at a time
#   a  One world from an experiment, alberta_buck/sim/experiments/<name>.toml (the working tree)
#      make nix-venv-sim-experiment-economy EQ_SETS="--days 365 --set scenario.seed=7"
#      EQ_SETS passes any argument of python -m alberta_buck.sim: --days N, --set KEY=VALUE (any key of
#      the TOML), --out FILE.json, --run-id ID. The same run directly, inside make nix-venv:
#        python -m alberta_buck.sim --experiment alberta_buck/sim/experiments/economy.toml --days 365
#   b  The household economy campaign: the acceptance grid, on a frozen commit (see 4)
#      make nix-venv-economy-plan   CAMPAIGN=NAME CELLS=centre          the runs and their exact settings
#      make nix-venv-economy-run    CAMPAIGN=NAME CELLS=centre JOBS=2   [ECONOMY_DAYS=N] [ECONOMY_SEED=N]
#      make nix-venv-economy-report CAMPAIGN=NAME
#      CELLS: centre (two runs, both price paths), probe, paydown, policies, stress, grid, rest, all.
#      make nix-venv-economy-smoke [ECONOMY_SMOKE_DAYS=30]   one short run of the working tree, and its PDF
#   c  The five-year worlds (scripts/world-suite.sh; the working tree)
#      make nix-venv-test-worlds [WORLDS="life-A econ-F"] [WORLD_DAYS=1825] [WORLD_JOBS=0] [WORLD_STAGGER=90]
#                                [WORLD_SEEDS="41404 7 11"]
#      Worlds: econ-F (the economy), life-A, life-A2 (another seed), life-B to life-E (population mixes).
#      WORLD_JOBS=0 starts every world at once (seven cores); WORLD_STAGGER is the seconds between starts.
#      WORLD_SEEDS runs each named world at each seed, as <world>-s<seed> (name the worlds without
#      life-A2): a mix's effect on K is about the size of a seed's, so compare mixes over seeds.
#      Each world: log build/logs/<id>.log with a .done or .failed marker beside it (the marker holds
#      the exit status; 137 is SIGKILL, on Linux usually out of memory), vector build/sim/<id>.json (and
#      its PDF at five years), run record build/runs/<id>. A suite's table, year by year:
#      python -m alberta_buck.sim.runrecord years build/runs/life-* build/runs/econ-F
#   d  Comparisons: runs identical but for the settings under study (alberta_buck/sim/comparisons/)
#      make nix-venv-compare-plan   COMPARE=book                    the runs and their settings
#      make nix-venv-compare        COMPARE=book COMPARE_JOBS=2     [COMPARE_ARGS=...]
#      make nix-venv-compare-report COMPARE=book
#      Specs: book, carry, flash, leak, null, shocks. COMPARE_ARGS: --here (the working tree, not frozen),
#      --only AXIS=VALUE (some of the runs), --days N (a shorter horizon, under a name of its own).
#   e  JavaScript worlds (core/js, on webevm in Node)
#      make nix-core-eqsim [JS_EQ_ARGS="--days 14 --policy adaptive"]   charts in build/sim/js-eqsim.svg
#      Directly, inside make nix-venv: cd core/js && node bin/eqsim.mjs --days 30 (or bin/farmsim.mjs)
#   f  Interactive worlds
#      make nix-sandbox-local [SANDBOX_LOCAL_HOST=0.0.0.0] [SANDBOX_LOCAL_PORT=8988]
#      make nix-venv-sim-savings SIM_SAVINGS_PORT=8981    the Savings world on a Python server (on this
#                                                         machine never 8000, 8797 or 8798: tunnel origins)
#      The dashboard (5) starts live sessions too: New live session, on its page.
#   g  Historical studies, kept for reference and not acceptance (each is documented where it is
#      defined below; README-simulations.org says which still matter): sim-run (routing),
#      sim-equilibrium, sim-rebalancing-eq[-<name>], sim-rebalancing-eq-matrix, sim-catalogue[-<name>],
#      sim-sweep[-<name>], sim-metrics, sim-debtors, sim-isolation, sim-policy, sim-flow,
#      sim-historical and the other sim-* targets.
#   h  Current basket research (see make basket-study-catalog and README-simulations.org)
#      make basket-study-links                       # open the saved comparisons at these URLs
#      make nix-venv-basket-study-list               # locate saved and running studies
#      make nix-venv-basket-study-plan BASKET_STUDY=stock BASKET_ID=stock-36d
#      make nix-venv-basket-study-run BASKET_STUDY=stock BASKET_ID=stock-36d BASKET_JOBS=2
#      make nix-venv-basket-study-status BASKET_ID=stock-36d
#      make nix-venv-basket-study-report BASKET_ID=stock-36d
#      make nix-venv-basket-study-dashboard   # loopback, read-only dashboard
#
# 4  Re-running
#    - Working-tree runs (3a, 3c, 3e, economy-smoke, COMPARE_ARGS=--here) run whatever is checked out,
#      as it is. The five-year worlds skip a world whose record is complete: remove build/runs/<id>.
#    - Campaigns and comparisons (3b, 3d) refuse uncommitted tracked changes, and on their first run
#      freeze the commit into build/sim/economy/<CAMPAIGN>/ or build/sim/compare/<COMPARE>/. Every later
#      run of that name uses the frozen sources whatever HEAD is (it prints "campaign frozen at ...")
#      and skips its completed runs. To run new code: a new CAMPAIGN name; for a comparison, move
#      build/sim/compare/<COMPARE> and build/runs/<COMPARE>.* aside first.
#
# 5  Results: where they land, how to view them, how to draw them again
#    Run records   every python -m alberta_buck.sim run records under build/runs/<run-id>/ as it goes
#                  (manifest, frames, events, agents); SIM_RUNS=DIR records elsewhere. A record whose
#                  process died unannounced (SIGKILL) reads "killed" on the machine that ran it.
#                  python -m alberta_buck.sim.runrecord list | years <run dirs>: status; yearly table.
#    Dashboard     make nix-venv-dashboard [DASHBOARD_PORT=8890] [SIM_RUNS=DIR], then open
#                  http://127.0.0.1:8890/: every run, finished or still growing, tab by tab; the Compare
#                  tab for comparisons; live sessions. Read-only on a trusted LAN: make nix-venv-dashboard-lan.
#                  Older JSON vectors into records: make nix-venv-run-import VECTORS="build/sim/x.json ..."
#    Run PDFs      a completed run of five years or more writes its JSON (--out, or build/sim/completed/)
#                  and a PDF beside it; shorter runs write JSON only when given --out. Draw saved JSON
#                  again, with no EVM: make nix-venv-sim-report SIM_REPORT_VECTORS="build/sim/econ-F.json ..."
#                  [JOBS=2] [SIM_REPORT_INDEX=build/sim/index.html]
#    Campaign      make nix-venv-economy-report CAMPAIGN=NAME -> build/sim/economy/NAME/index.html and
#                  summary.json (each run judged against the acceptance tests; PDFs beside the vectors)
#    Comparison    make nix-venv-compare-report COMPARE=NAME: its table on the terminal; the index
#                  build/runs/NAME.comparison.json is what the dashboard's Compare tab reads
#    Papers        make nix-doc-<org basename> -> images/<name>.txt and .pdf. The executable papers re-run
#                  their code first: make nix-venv-doc-flow (or -paper, -receipt, -proofs, -privacy,
#                  -identity-example); all six: make nix-venv-docs
#
# 6  What steers a run: make VAR=value on the command line (make print-VAR shows a value)
#    Cores         COMPARE_JOBS=4  JOBS=2 (economy-run, sim-report)  WORLD_JOBS=0 (0: every world at once)
#                  EQ_JOBS=3 (sim-sweep)  CAT_JOBS=10 (sim-catalogue)  FORGE_JOBS= (forge's threads;
#                  unset: every core)  JS_TEST_ARGS="--test-concurrency=4" (node's test workers; default
#                  cores - 1). pytest runs one process. On a shared machine keep the sum to the cores
#                  you can spare, e.g. FORGE_JOBS=4 COMPARE_JOBS=2 WORLD_JOBS=4.
#    Horizon, seed WORLD_DAYS  WORLD_SEEDS  ECONOMY_DAYS  ECONOMY_SEED  ECONOMY_SMOKE_DAYS
#                  EQ_SETS="--days N --set scenario.seed=N"  COMPARE_ARGS="--days N"
#    Settings      EQ_SETS="--set KEY=VALUE ..." (any experiment key)  CELLS  COMPARE  CAMPAIGN
#    The EVM       SIM_BACKEND=pyrevm (in-process; or anvil)
#                  SIM_BLOCK_SECONDS=12: seconds between blocks, Ethereum's slot; read by the Python
#                  backends and the Node worlds (the browser worlds always use 12)
#    Where         SIM_RUNS=build/runs (run records)
#
# ── End of the runs guide ────────────────────────────────────────────────────────────────────────

# ── Test everything (doc/review/consolidation-plan.org) ───────────────────────────────────────
# After any change to the BUCK ecosystem, one command runs every current test, tier by tier, stopping at
# the first failure (make -k goes on and reports every failing tier):
#   make nix-venv-test-all
# Each tier also runs alone as nix-venv-<tier>:
#   test-contracts   every forge suite (the same as `test`)
#   test-kernels     the Rust kernels and the cross-language vectors
#   test-python-all  core/python and every alberta_buck test (after the contracts and kernels are built)
#   test-js          every current JS test on webevm (core/js/test/*.test.js; test/legacy/ is retiring)
#   test-browsers    the net-math, wallet-sandbox and savings-sandbox pages in Chromium
#   test-packaging   the published contracts, licence notices, Uniswap staging and formatting
#   test-smoke       30-day economy and lifecycle worlds (Python) and the 30-day JS world
# The five-year worlds are their own command (hours; datasim.local runs them in parallel):
#   make nix-venv-test-worlds [WORLD_DAYS=1825] [WORLDS="life-A econ-F"] [WORLD_JOBS=4]
TEST_TIERS	= test-contracts test-kernels test-python-all test-js test-browsers test-packaging test-smoke
.PHONY: test-all test-contracts test-kernels test-python-all test-js test-browsers test-packaging test-smoke test-worlds
test-all: $(TEST_TIERS)
	@echo "test-all: every tier passed"
test-contracts:
	$(MAKE) test
test-kernels:
	$(MAKE) core-vectors-check poseidon-constants-check core-test-rust
test-python-all: sim-build core-build-py
	$(MAKE) core-test-py test-python
test-js: sim-build core-build-wasm core-build-wasm-web
	node core/js/bin/bundle-artifacts.mjs
	$(MAKE) core-test-js
test-browsers:
	$(MAKE) core-net-math-test wallet-sandbox-test sandbox-savings-test
test-packaging:
	$(MAKE) contracts-dist-check storage-layout-check third-party-notices-check stage-uniswap-check fmt-check
test-smoke: sim-build core-build-py
	rm -rf build/test/smoke-runs
	SIM_RUNS=build/test/smoke-runs python -m alberta_buck.sim --experiment alberta_buck/sim/experiments/economy.toml \
		--backend pyrevm --days 30 --out build/test/smoke-economy.json
	SIM_RUNS=build/test/smoke-runs python -m alberta_buck.sim --experiment alberta_buck/sim/experiments/economy-lifecycle.toml \
		--backend pyrevm --days 30 --out build/test/smoke-lifecycle.json
	cd core/js && node bin/eqsim.mjs --days 30
	$(MAKE) savings-parity SAVINGS_PARITY_ARGS="--days 1 --check-opening-wheel"
	$(MAKE) compare-null
WORLD_DAYS	?= 1825
WORLDS		?=
WORLD_JOBS	?= 0
WORLD_STAGGER	?= 90
WORLD_SEEDS	?=
# pyrevm 0.3.7 keeps every transaction's journal (about 20 GB by five years): build ours, with a bounded
# journal, into the venv (core/python/vendor/pyrevm/README.md). make nix-venv-pyrevm-patched
PYREVM_VERSION	= 0.3.7
PYREVM_SHA256	= 9fc770ec166a44a037da9a6dcdfa3e1757dbd3e0a2cdee97d7679ff5ce6a8f74
PYREVM_PATCH	= core/python/vendor/pyrevm/pyrevm-$(PYREVM_VERSION)-journal.patch
.PHONY: pyrevm-patched
pyrevm-patched:
	rm -rf build/pyrevm && mkdir -p build/pyrevm/dist
	echo "pyrevm==$(PYREVM_VERSION) --hash=sha256:$(PYREVM_SHA256)" > build/pyrevm/requirements.txt
	python -m pip download --no-deps --no-binary :all: --require-hashes -r build/pyrevm/requirements.txt -d build/pyrevm
	tar -xzf build/pyrevm/pyrevm-$(PYREVM_VERSION).tar.gz -C build/pyrevm
	patch -d build/pyrevm/pyrevm-$(PYREVM_VERSION) -p1 < $(PYREVM_PATCH)
	python -m pip wheel --no-deps build/pyrevm/pyrevm-$(PYREVM_VERSION) -w build/pyrevm/dist
	python -m pip install --force-reinstall --no-deps build/pyrevm/dist/pyrevm-$(PYREVM_VERSION)+alberta.*.whl
	python -c "import importlib.metadata as m; print('pyrevm', m.version('pyrevm'))"
test-worlds: sim-build core-build-py
	DAYS=$(WORLD_DAYS) JOBS=$(WORLD_JOBS) STAGGER=$(WORLD_STAGGER) SEEDS="$(WORLD_SEEDS)" scripts/world-suite.sh $(WORLDS)

# RPC endpoints for forking.  Override via environment or .env file.
# Free tier: https://dashboard.alchemy.com/ or https://infura.io/
# Local node: http://localhost:8545 (Reth, Geth, Erigon)
-include .env
ALCHEMY_API_TOKEN	?=
SEPOLIA_RPC_URL		?= https://eth-sepolia.g.alchemy.com/v2/$(ALCHEMY_API_TOKEN)
MAINNET_RPC_URL		?= https://eth-mainnet.g.alchemy.com/v2/$(ALCHEMY_API_TOKEN)

# Anvil defaults
ANVIL_PORT		?= 8545
ANVIL_BLOCK_TIME	?= 0
FORK_BLOCK		?=

# Forge options.  The solc pin (0.8.28, avoiding a 0.8.31 IR codegen bug)
# and the uniswap_v*_build skips now live in [profile.default] in
# foundry.toml -- on a command line they applied only where somebody
# remembered them, and the bare builds below are exactly where nobody did.
# FORGE_JOBS=N caps forge's threads (compile and test); unset, forge uses every core.
FORGE_JOBS		?=
FORGE_THREADS		= $(if $(FORGE_JOBS),--threads $(FORGE_JOBS))
FORGE_OPTS		?= --optimize --optimizer-runs 200 $(FORGE_THREADS) $(FORGE_SKIP_GENERATED)

# test/RegressionTest.sol imports a Groth16 verifier that the SNARK
# toolchain GENERATES into build/snark/ (gitignored).  foundry resolves the
# whole project graph before it applies any --skip name filter, so when that
# file is absent every `forge build` fails at parse time -- which is exactly
# what a fresh clone and CI see.  Skip that one path when the generated
# verifier is not present, and run it normally when it is.
FORGE_SKIP_GENERATED	= $(if $(wildcard build/snark/regression/RegressVerifier.sol),,--skip 'test/RegressionTest.sol')

# Fork block pinning (deterministic tests): set FORK_BLOCK=12345 to pin
ifdef FORK_BLOCK
  ANVIL_FORK_OPTS	= --fork-block-number $(FORK_BLOCK)
else
  ANVIL_FORK_OPTS	=
endif

# 
# Python alberta_buck venv; requires Nix environment
#
PYTHON			?= python3
PYTHON_V		= $(shell $(PYTHON) -c "import sys; print('-'.join((next(iter(filter(None,sys.executable.split('/')))),sys.platform,sys.implementation.cache_tag)))" 2>/dev/null )

BUCK_PYTHON		= $(CURDIR)
BUCK_VERSION		= $(shell sed -n 's/^version[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$(BUCK_PYTHON)/pyproject.toml" | head -1)
VENV			?= $(BUCK_PYTHON)/.venv


.PHONY: all build test clean fmt snapshot build-uniswap-artifacts
.PHONY: fork-sepolia fork-mainnet fork-mainnet-cache anvil stop-anvil
.PHONY: deploy-local deploy-sepolia
.PHONY: snark-g1tie snark-g1tie-clean snark-g1tie-regen snark-spend snark-test-regression snark-update
.PHONY: install update
.PHONY: test-python venv-activate
.PHONY: golden-receipts
.PHONY: snark snark-setup snark-fixtures snark-ptau snark-clean snark-a2 snark-a2-setup snark-a2-fixtures
.PHONY: sim sim-build sim-run sim-test sim-plot
.PHONY: sim-run-policy sim-run-policy-sweep sim-plot-policy sim-policy sim-policy-sweep
.PHONY: sim-rebalancing sim-run-rebalancing sim-plot-rebalancing
.PHONY: sim-run-flow sim-plot-flow sim-flow
.PHONY: prices-routing plot-routing


# ── Build ────────────────────────────────────────────────────────────

all:			build test

build:
	forge build $(FORGE_OPTS)

# Run nix-emacs to start an emacs inside the Nix-supplied environment;
# nix-venv-emacs also activates the venv, which the executable documents'
# babel sessions need (their python must find buck_core).
emacs:
	emacs -nw

test: build-uniswap-artifacts
	forge test $(FORGE_OPTS) $(FORGE_SKIP_SNARK_TESTS) -vvv

# The SNARK suites read proof fixtures the circom/snarkjs toolchain
# GENERATES into build/snark/ (gitignored, and a trusted setup away).  With
# the fixtures present they run; without them they fail at vm.readFile, so a
# fresh clone or a CI runner that has not built the circuits skips them --
# deliberately and visibly, rather than by pretending the suite is green.
#
#   make snark-...      # generate the fixtures, then these run too
SNARK_TEST_SUITES	= MintVerifierTest|MintVerifierA2Test|NotesA2TieTest|SpendVerifierTest
FORGE_SKIP_SNARK_TESTS	= $(if $(wildcard build/snark/mint_batch_a2_n1/fixtures/basic.json),,\
			     --no-match-contract '$(SNARK_TEST_SUITES)')
# One test function, one test file, one contract's suite:
#   make nix-unit-test_some_function    make nix-path-WorkWheel.t.sol    make nix-match-WorkWheelTest
# path- takes the file's NAME (found in any directory): make cannot match a pattern target with a slash.
unit-%:
	forge test $(FORGE_OPTS) --match-test $* -vvv
path-%:
	forge test $(FORGE_OPTS) --match-path '**/$*' -vvv
match-%:
	forge test $(FORGE_OPTS) --match-contract '$*' -vvv

# Corrected Buck acceptance subset. Legacy BuckLinear fixtures and the
# experimental BuckNet facade are deliberately excluded from this evidence.
# Focus a basket step with nix-match-BuckCompoundBasketFlowTest (issuance),
# nix-match-BuckCompoundBasketRepaymentTest (bounded debt settlement), or
# nix-match-BuckCompoundBasketExitTest (cash/in-kind, fund receipts and low K).
# nix-match-BuckCompoundDeskTest covers the separate credit-holding desk.
# nix-match-BuckCompoundPriceUnitsTest compares nominal issuance references
# with actual net receipts and fresh-liquidity dilution of carried fees.
# nix-match-JubileeWheelTest exercises both existing wheels with canonical
# fund investment, cash/in-kind redemption, maturity and deferred debt.
# nix-match-BasketRetirementWheelTest covers optional basket repayment from
# cash above its target, including shared-budget sizing and dust cleanup.
# nix-match-BasketCreditSetupTest checks production identity authorization,
# model/credit binding and the shared setup in both existing upkeep facets.
# nix-match-BasketPublicLifecycleTest uses the unmodified shell's public API
# for actual issuance, real V3 LP placement, repayment and investor exit.
# nix-match-BasketMachineIdentityTest checks production Carrying binding,
# real private-keeper CP introductions and net delivery of nominal rewards.
# nix-match-BuckCompoundWheelArbTest qualifies the existing arb on canonical
# Buck/real V3: BUCK/USDC shocks, zero caller reward, actual LP fee ownership,
# net fee collection, inventory fee mixing and scoped callbacks. Funded
# Carrying-basket ROI and runtime activation are covered by basket-arb-test
# and the existing primary-builder shock fixtures below.
# See README-simulations.org for units, accounting gates and interpretation.
.PHONY: buck-accounting-test
buck-accounting-test: build-uniswap-artifacts
	forge test $(FORGE_OPTS) --match-contract '^(BuckCompound.*Test|BuckBurnModesTest|BuckSponsoredSwapTest|BuckCashTest|NetDemurrageMathTest|NetMathVectorsTest|BuckNetMintMathTest|BuckNetBurnMathTest|BuckNetBurnCompatibilityTest|BuckNetBurnRoundingTest|BasketJubileeMathTest|BasketRetirementWheelTest|BasketCreditSetupTest|BasketPublicLifecycleTest|BasketMachineIdentityTest|Jubilee(Fund|Renewal|BurnValuation|LiquidityRebalance|MarkedRelief|MaturedRelease|MaturityIntegration|EquityIntegration|Claims|ReserveMath|Obligations|Wheel)Test)$$' -vvv

# Focused Carrying basket + wheel ROI acceptance. All figures/guards are net
# except ERC-20/venue inputs, which remain nominal. Includes funded direct-
# cash-loss cycles, carried-fee exchange, four-pool routes, public identity,
# net payouts and runtime limits. No five-year household claim is implied.
#   make nix-basket-arb-test
.PHONY: basket-arb-test
basket-arb-test: build-uniswap-artifacts
	forge test $(FORGE_OPTS) --match-contract '^(BuckCompound.*ArbTest|BuckCompoundCarryingBasketTest|BasketCreditSetupTest|BasketPublicLifecycleTest|BasketMachineIdentityTest)$$' -vvv

# Run tests against a forked network (slow first run, cached after)
test-fork-sepolia:
	forge test $(FORGE_OPTS) -vvv --fork-url $(SEPOLIA_RPC_URL) $(ANVIL_FORK_OPTS)

test-fork-mainnet:
	forge test $(FORGE_OPTS) -vvv --fork-url $(MAINNET_RPC_URL) $(ANVIL_FORK_OPTS)

# Gas snapshots
snapshot:
	forge snapshot $(FORGE_OPTS)

# Formatting and linting
fmt:
	forge fmt

fmt-check:
	forge fmt --check

# Stage the Uniswap and WETH9 artifacts into the shared out/ directory and
# build.  Tests that use vm.deployCode("out/Uniswap*.json") (BuckBasket,
# BuckK*V3*, UniswapBindingAdapters) require them; the V2 factory and router
# serve only the legacy UniswapV2Integration suite, until its identity cases
# move to a V3 pool (doc/review/consolidation-plan.org, wave 3).
build-uniswap-artifacts: stage-uniswap
	forge build --skip test --skip script $(FORGE_SKIP_GENERATED)

# The third-party artifacts come from Uniswap's own published npm packages,
# pinned exactly in package.json.  We no longer compile them: their pragmas
# are =0.5.16 / =0.6.6 / =0.7.6, which foundry cannot resolve at all on
# arm64 macOS, and the copies that used to sit in out/ were stale leftovers
# from a toolchain that no longer exists -- reproducible on no fresh clone
# and in no CI runner.  See scripts/stage-uniswap.mjs.
.PHONY: stage-uniswap stage-uniswap-check
stage-uniswap:
	node scripts/stage-uniswap.mjs

stage-uniswap-check:
	node scripts/stage-uniswap.mjs --check

# Our webevm fork, packed as alberta-buck-webevm until upstream releases the
# node clock (wighawag/webevm#23; core/js/vendor/README.md).  pack rebuilds the
# vendored tarball from a clean checkout of the fork; publish is by hand, once,
# after npm login as the alberta-buck packages' maintainer.
WEBEVM_FORK		?= $(HOME)/src/webevm
WEBEVM_FORK_VERSION	?= 0.9.1-clock.1
.PHONY: webevm-fork-pack webevm-fork-publish
webevm-fork-pack:
	node scripts/webevm-fork.mjs --fork "$(WEBEVM_FORK)" --version "$(WEBEVM_FORK_VERSION)" --out core/js/vendor

webevm-fork-publish:
	npm publish core/js/vendor/alberta-buck-webevm-$(WEBEVM_FORK_VERSION).tgz --access public --tag latest

# ── Local Anvil Node ─────────────────────────────────────────────────

# Plain local chain (no fork)
anvil:
	anvil --port $(ANVIL_PORT) --block-time $(ANVIL_BLOCK_TIME)

# Fork Sepolia locally
fork-sepolia:
	anvil --port $(ANVIL_PORT) --fork-url $(SEPOLIA_RPC_URL) $(ANVIL_FORK_OPTS)

# Fork mainnet locally
fork-mainnet:
	anvil --port $(ANVIL_PORT) --fork-url $(MAINNET_RPC_URL) $(ANVIL_FORK_OPTS)

# Fork mainnet with persistent disk cache (for Python oracle history tests).
# First run fetches from remote; subsequent runs serve from cache.
ANVIL_CACHE		?= .anvil-cache
fork-mainnet-cache:
	anvil --port $(ANVIL_PORT) --fork-url $(MAINNET_RPC_URL) --cache-path $(ANVIL_CACHE) $(ANVIL_FORK_OPTS)

stop-anvil:
	-pkill -f "anvil --port $(ANVIL_PORT)" 2>/dev/null


# ── Deployment ───────────────────────────────────────────────────────

.PHONY: deploy-dry-run
# Local EVM simulation only: legacy Buck and stub Notes verifiers, not a release deployment.
deploy-dry-run:
	forge script scripts/deploy/Deploy.s.sol:Deploy $(FORGE_OPTS) -vv

deploy-local:
	forge script scripts/deploy/Deploy.s.sol --broadcast --rpc-url http://localhost:$(ANVIL_PORT) -vvv

deploy-sepolia:
	forge script scripts/deploy/Deploy.s.sol --broadcast --rpc-url $(SEPOLIA_RPC_URL) --verify -vvv


# ── Python Tests ────────────────────────────────────────────────────

PYTEST_ARGS		?= -q
PYTEST_FILES		?= alberta_buck/test/
test-python:
	python -m pytest $(PYTEST_FILES) $(PYTEST_ARGS)

# Event-driven monetary reference (no EVM, agents, market prices or services).
# Default: issue 100 BUCK into unspent credit, follow it for 50 years.
# Use --held for direct-to-held issuance, or --json for machine-readable output.
#   make nix-venv-demurrage-reference
#   make nix-venv-demurrage-reference DEMURRAGE_ARGS="--issued 1000000 --years 1"
#   make nix-venv-demurrage-reference DEMURRAGE_ARGS="--years 50 --acquire-all"
#   make nix-venv-demurrage-reference DEMURRAGE_ARGS="--retire 5"
#   make nix-venv-demurrage-reference DEMURRAGE_ARGS="--retire 50 --payout-policy reserve"
#   make nix-venv-demurrage-returns     # closed 50-year ROI comparison
#   make nix-venv-demurrage-test
DEMURRAGE_ARGS ?=
.PHONY: demurrage-reference demurrage-returns demurrage-test
demurrage-reference:
	python -m alberta_buck.sim.demurrage_reference $(DEMURRAGE_ARGS)
demurrage-returns:
	python -m alberta_buck.sim.jubilee_return_demo $(DEMURRAGE_ARGS)
demurrage-test:
	python -m pytest alberta_buck/test/test_demurrage_*.py -q

# The current plan ports the improved accounting into the existing Buck.sol;
# this target validates the canonical token deployment, not the household economy.
# Deploy canonical linked Buck + external Jubilee fund in fresh
# Python/Anvil and JavaScript/webevm fixtures, then exercise issuance, insurer
# deposits, the funding gate and a one-year cash-only reduction. The dynamic
# controller has a neutral reference. The market test uses one real V3 pool
# and a separate payment to a simulated bank; no household economy, leveraged
# basket or insurer strategy is modeled.
#   make nix-venv-net-demurrage-smoke
.PHONY: net-demurrage-smoke
net-demurrage-smoke: sim-build core-js-check-worktree
	@command -v anvil >/dev/null || { echo 'anvil missing; use make nix-venv-net-demurrage-smoke'; exit 1; }
	@for name in Buck BuckCash BuckTransfer BuckFacilities BuckRenewalOps BuckNetQuoter BuckNetSwapGuard JubileeFund IdentityRegistryHarness BuckCredit BuckKControllerStatic BuckKControllerDirect UniswapV3Factory UniswapV3Pool BuckBasketEquity BasketJubileeMath BasketMarketOps MockERC20 SimLP; do \
	  test -f "out/$$name.sol/$$name.json" || { echo "Missing artifact $$name; run make nix-sim-build"; exit 1; }; \
	done
	@test -d core/js/node_modules || { echo 'core/js dependencies missing; run make nix-core-js-deps'; exit 1; }
	@test -f core/js/kernel/node/buck_identity_bg.wasm || { echo 'identity kernel missing; run make nix-core-build-wasm'; exit 1; }
	node core/js/bin/bundle-artifacts.mjs sandbox
	python -m pytest core/python/tests/test_artifacts.py core/python/tests/test_router.py core/python/tests/test_session.py core/python/tests/test_net_purchase_outcome.py alberta_buck/test/test_settlement.py alberta_buck/test/test_net_repayment_target.py alberta_buck/test/test_net_basket_mark.py alberta_buck/test/test_net_demurrage_smoke.py alberta_buck/test/test_net_market.py -q
	cd core/js && node --test test/artifacts.test.js test/session.test.js test/session.webevm.test.js test/settlement.webevm.test.js test/net-repayment-target.test.js test/net-demurrage.webevm.test.js test/net-sandbox-bundle.webevm.test.js test/net-buckworld.webevm.test.js test/net-basket-mark.webevm.test.js test/net-market-record.test.js test/net-market.webevm.test.js


# ── Documentation rendering ─────────────────────────────────────────
#
# The org-mode masters live in the repo root and export into images/
# via each document's #+EXPORT_FILE_NAME.  Render one with batch emacs:
#
#   make nix-doc-alberta-buck-notes   # -> images/alberta-buck-notes.{txt,pdf}
#   make doc-alberta-buck-proofs      # (inside an emacs+LaTeX environment)
#
# Notes:
#   - org-ascii-charset utf-8 matches the committed .txt renders (the
#     batch default is plain ascii, which reflows every heading rule).
#   - emacs >= 30 refuses remote resources in batch mode; the logo host
#     must be allowed explicitly (org-safe-remote-resources).
#   - "PDF file produced with errors" is the usual LaTeX cross-reference
#     noise; check the page count if in doubt.
.PHONY: doc-identity-example doc-flow doc-paper doc-receipt doc-proofs doc-privacy doc-levers docs
DOC_RENDER_EVAL	= (progn							\
		    (require (quote ox-ascii)) (require (quote ox-latex))	\
		    (setq org-ascii-charset (quote utf-8))			\
		    (setq org-safe-remote-resources				\
			  (list "\\`https://perry\\.kundert\\.ca/"))		\
		    (org-ascii-export-to-ascii)					\
		    (org-latex-export-to-pdf))

doc-%:		%.org
	emacs --batch $< --eval '$(DOC_RENDER_EVAL)'

# alberta-buck-notes-flow.org, alberta-buck-paper.org,
# alberta-buck-receipt.org, alberta-buck-proofs.org,
# alberta-buck-identity-example.org and alberta-buck-privacy.org are EXECUTABLE: their
# python blocks form one org-babel session per document, whose RESULTS drawers are
# regenerated by re-running every block top to bottom -- which requires
# an emacs whose python resolves inside the venv, where alberta_buck and the
# buck_core kernel are installed (interactively: make nix-venv-emacs).  The
# venv-% wrapper provides that:
#
#   make nix-venv-doc-flow     # execute the transcript + render .txt/.pdf
#   make nix-venv-doc-paper
#   make nix-venv-doc-receipt  # spawns anvil; needs forge artifacts (nix-build)
#   make nix-venv-doc-proofs   # Part IV's check imports the protocol's own H and leaves
doc-identity-example:
	emacs --batch -l scripts/render-exec-doc.el alberta-buck-identity-example.org

doc-flow:
	emacs --batch -l scripts/render-exec-doc.el alberta-buck-notes-flow.org

doc-paper:
	emacs --batch -l scripts/render-exec-doc.el alberta-buck-paper.org

doc-receipt:
	emacs --batch -l scripts/render-exec-doc.el alberta-buck-receipt.org

doc-proofs:
	emacs --batch -l scripts/render-exec-doc.el alberta-buck-proofs.org

# Draws every figure from alberta_buck/sim/growth_economy.py; no contracts needed.
doc-levers:
	emacs --batch -l scripts/render-exec-doc.el alberta-buck-levers.org

# Spawns anvil; needs forge artifacts (nix-build) and the privacy fixture world.
doc-privacy:
	emacs --batch -l scripts/render-exec-doc.el alberta-buck-privacy.org

docs: doc-proofs doc-receipt doc-paper doc-flow doc-identity-example doc-privacy doc-levers

# The basket machine's results document as HTML.
.PHONY: basket-machine-results-html
basket-machine-results-html:
	emacs --batch -Q --eval '(progn (require (quote ox-html)) (setq org-export-use-babel nil org-html-htmlize-output-type nil org-html-link-org-files-as-html nil) (find-file "doc/BASKET-MACHINE-RESULTS.org") (org-html-export-to-html))'

# The pair observer's Python model (alberta_buck/sim/pair_observer.py).
.PHONY: pair-observer-test
pair-observer-test:
	python -m pytest alberta_buck/test/test_pair_observer.py -q


# ── AB-RCPT/2 receipt golden-text renders ────────────────────────────
#
# Regenerates alberta_buck/test/vectors/receipt-*.golden.txt (all eight
# kinds: the five recipient-side receipts plus the three issuer-side Note
# receipts) from the current renderer and the canonical identity.json
# vectors.  The goldens are consumed only by the Python tests, so they live
# in the Python tree; test/vectors/ holds the artifacts the forge tests
# read.  Run whenever the receipt layout changes intentionally; the
# golden-file tests in test_render.py will fail until these are
# re-generated.
#
# Prerequisite: identity.json must be up-to-date (emit-vectors runs first).
golden-receipts:  # requires nix-
	python -m alberta_buck.wallet.cli emit-vectors
	python -m alberta_buck.wallet.cli render-golden


# ── Forge vectors from the Python identity reference ─────────────────
#
# Three vector sets have generators of their own and are read only by Forge:
# the B1 depositor binding, the registry's accumulator vectors, and the insurer
# gate.  A leaf, tag or transcript change needs all three rerun:
#
#   make nix-venv-forge-identity-vectors
.PHONY: forge-identity-vectors
forge-identity-vectors:
	python scripts/gen_b1_binding_vectors.py
	python -m alberta_buck.registry.vectors --output test/vectors/registry/
	python scripts/gen_insurer_gate_vectors.py


# ── SNARK circuits + trusted setup ───────────────────────────────────
#
# The BUCK Notes mint/spend circuits (circuits/*.circom) compile to per-N
# Groth16 verifiers (src/MintBatchN*Groth16Verifier.sol, dispatched on-chain by
# cms.length).  A Groth16 setup has two phases:
#
#   1. Powers of Tau (build/snark/ptau/pot*.ptau) -- UNIVERSAL and circuit-
#      INDEPENDENT, and the slow part (the pot15..pot20 set is multi-GB and
#      takes ~hours).  It depends only on the FFT domain size, so a circuit edit
#      that does not cross a power-of-two boundary REUSES it untouched.
#   2. Per-circuit zkey + Solidity verifier -- embeds the R1CS / verification
#      key; regenerated on every circuit change (~minutes, reusing the ptau).
#
# So after editing a circuit you normally run `make snark` (phase 2 + the test
# fixtures); `make snark-ptau` (phase 1) is needed only to (re)build the ptau,
# or when a new larger pin crosses into a higher power of two.
#
#   make snark            # phase-2 verifiers + fixtures (usual circuit-change path)
#   make snark-setup      # phase-2 only: per-N zkeys + src/MintBatchN*Verifier.sol
#   make snark-fixtures   # regenerate build/snark/.../fixtures/*.json for the tests
#   make snark-ptau       # phase-1: rebuild the dev Powers of Tau from scratch (~hours)
#   make snark-clean      # drop per-N build dirs (forces a clean phase-2 rebuild)
#   make snark-a2         # private-issuer A2 mint family: per-N MintBatchA2N*Verifier
#                         #   + fixtures (reuses the mint_batch ptau; ~minutes)
#
# Override the pinned batch sizes (each gets its own circuit + verifier):
#   make snark SNARK_PINS="1 2 4 8 16"
#
# RUNBOOK: doc/snark-regeneration.org -- the dependency chain, timings, disk
# budget, and the --b-only trap.  Read it before regenerating anything; the
# artifacts here are a MATCHED SET and regenerating one member invalidates the
# committed proof vectors of the others.  Run `make nix-test` immediately
# after any snark-* target, BEFORE committing.
#
# !! DEV ENTROPY !!  scripts/snark/setup.sh contributes FIXED dev-only entropy
# ("alberta-buck-dev-*"), so every artifact here is a REPRODUCIBLE DEV setup --
# green in tests, but NOT a secure production setup (the toxic waste is known).
# Generating production assets requires a real multi-party ceremony; see
# README.org "SNARK Circuits and Trusted Setup".
SNARK_PINS ?= 1 2 4 8 16 32
SNARK_DIRS  = $(addprefix build/snark/mint_batch_n,$(SNARK_PINS))
SNARK_A2_DIRS = $(addprefix build/snark/mint_batch_a2_n,$(SNARK_PINS))
# snarkjs lives in node_modules/.bin; prepend it so setup.sh finds it under nix.
SNARK_PATH  = PATH="$(CURDIR)/node_modules/.bin:$$PATH"

snark:		snark-setup snark-fixtures
	@echo "snark: verifiers + fixtures regenerated -- run 'make nix-test' to check on-chain parity"

snark-setup:  # requires nix-
	rm -rf $(SNARK_DIRS)
	$(SNARK_PATH) MINT_BATCH_PINS="$(SNARK_PINS)" bash scripts/snark/setup.sh

snark-fixtures:
	$(SNARK_PATH) bash scripts/snark/gen_mint_fixtures.sh

# Full from-scratch regen (phase 1 + phase 2): removes the dev ptau and every
# circuit build dir so setup.sh rebuilds the Powers of Tau and all verifiers.
# Hours, dev entropy only.
# DESTRUCTIVE.  This is the ONLY target that deletes build/snark/ptau, and that
# directory is the expensive one: the powers of tau run to gigabytes
# (pot20_final.ptau alone is 1.1G) and take hours to regenerate.  Every other
# snark target leaves it alone -- ensure_ptau() reuses an existing
# potN_final.ptau and prints "[ptau] reusing".  If you only want fresh zkeys
# and verifiers, `make snark-setup` is the target you want: it rebuilds the
# circuits against the ptau you already have.
#
# Guarded because losing this directory once already cost a recovery from an
# old checkout.  Set CONFIRM=yes for non-interactive use (CI, make -j).
snark-ptau:
	@if [ "$(CONFIRM)" != "yes" ]; then \
	  echo; echo "  *** snark-ptau DELETES the powers of tau ***"; echo; \
	  if [ -d build/snark/ptau ]; then \
	    echo "  about to remove $$(du -sh build/snark/ptau 2>/dev/null | cut -f1) from build/snark/ptau:"; \
	    ls build/snark/ptau/*_final.ptau 2>/dev/null | sed 's|^|    |'; \
	  else \
	    echo "  (no build/snark/ptau present -- nothing to lose)"; \
	  fi; \
	  echo; echo "  Regenerating takes hours.  For zkeys/verifiers only: make snark-setup"; echo; \
	  printf "  Type 'delete-ptau' to proceed: "; read ans; \
	  if [ "$$ans" != "delete-ptau" ]; then echo "  aborted -- nothing removed"; exit 1; fi; \
	fi
	rm -rf build/snark/ptau build/snark/spend $(SNARK_DIRS)
	$(SNARK_PATH) MINT_BATCH_PINS="$(SNARK_PINS)" bash scripts/snark/setup.sh

snark-clean:
	rm -rf $(SNARK_DIRS) $(SNARK_A2_DIRS)

# Private-issuer A2 mint family (circuits/mint_batch_a2.circom).  Reuses the
# mint_batch ptau (DO_SPEND=0 DO_MINT_BATCH=0), so this only runs phase-2 for
# the A2 per-N circuits + their fixtures -- the existing public/bearer verifiers
# stay byte-for-byte as deployed.
snark-a2:	snark-a2-setup snark-a2-fixtures
	@echo "snark-a2: A2 verifiers + fixtures regenerated -- run 'make nix-test' to check parity"

snark-a2-setup:
	rm -rf $(SNARK_A2_DIRS)
	$(SNARK_PATH) DO_SPEND=0 DO_MINT_BATCH=0 MINT_BATCH_A2_PINS="$(SNARK_PINS)" bash scripts/snark/setup.sh

snark-a2-fixtures:
	$(SNARK_PATH) bash scripts/snark/gen_mint_fixtures_a2.sh

# G1-tie circuit (circuits/identity_membership_g1tie.circom).
#   make snark-g1tie       # FULL atomic rebuild (always cleans first)
#   make snark-g1tie-clean  # drop build dir
#
# IMPORTANT: snarkjs groth16 setup is non-deterministic (delta varies per run).
# The zkey, proof, verifier, and vectors are a MATCHED SET from a single run.
# Always use `make snark-g1tie` — never run individual steps manually.
# See doc/historical/alberta-buck-verifier-bug.org.
snark-g1tie:
	rm -rf build/snark/g1tie
	$(SNARK_PATH) bash scripts/snark/setup_g1tie.sh

# Spend circuit only (circuits/spend.circom).  Isolated compile + setup, then
# copy the matched set (r1cs/wasm/zkey/verifier + re-proved e2e spend vectors).
# Does not rebuild mint or the gate circuits.
snark-spend:
	$(SNARK_PATH) bash scripts/snark/setup_spend.sh

snark-g1tie-regen: snark-g1tie

# Regression test: regenerates verifier artifacts atomically and tests both
# freshly-generated AND pre-existing (known-working) verifiers on forge.
# Designed to isolate ARM vs x86_64 WASM execution differences.
# See doc/historical/alberta-buck-verifier-bug.org.
snark-test-regression:
	$(SNARK_PATH) bash scripts/snark/test_verifier_regression.sh

snark-g1tie-clean:
	rm -rf build/snark/g1tie

# rapidsnark: prebuilt Groth16 prover/verifier binaries (iden3).  Used by
# setup_deposit_fold.sh for fast proving of the multi-million-constraint gates
# (snarkjs is the fallback, but takes many minutes per proof).
RAPIDSNARK_ZIP	= lib/rapidsnark-macOS-arm64-v0.0.8.zip
RAPIDSNARK_BIN	= lib/rapidsnark-macOS-arm64-v0.0.8/bin

$(RAPIDSNARK_ZIP):
	wget -O $@ https://github.com/iden3/rapidsnark/releases/download/v0.0.8/rapidsnark-macOS-arm64-v0.0.8.zip

$(RAPIDSNARK_BIN)/prover:	$(RAPIDSNARK_ZIP)
	cd lib && unzip -o $(notdir $(RAPIDSNARK_ZIP))
	touch $@

.PHONY: rapidsnark
rapidsnark:	$(RAPIDSNARK_BIN)/prover

# The three deposit gates.  Each is a full Groth16 setup under DEV ENTROPY --
# not a ceremony -- and each bakes the aggregator depth into its r1cs, so a
# depth change means redoing them.  The folds need ~16 GB of node heap and
# rapidsnark for proving; the script handles both.
#
#   make snark-deposit-fold-a1    # the addressed gate, A1 layout (3.31M)
#   make snark-deposit-fold-a2    # the addressed gate, A2 layout (3.34M)
#   make snark-b1-membership      # the bearer membership circuit (492K)
snark-deposit-fold-a1:	rapidsnark
	$(SNARK_PATH) bash scripts/snark/setup_deposit_fold.sh a1

snark-deposit-fold-a2:	rapidsnark
	$(SNARK_PATH) bash scripts/snark/setup_deposit_fold.sh a2

snark-b1-membership:
	$(SNARK_PATH) bash scripts/snark/setup_b1_membership.sh

snark-deposit-fold-clean:
	rm -rf build/snark/deposit_fold_a1 build/snark/deposit_fold_a2

snark-b1-membership-clean:
	rm -rf build/snark/b1_membership

# End-to-end Notes fixtures: one mutually-consistent world per flavor (A1,
# A2, B1) with REAL proofs at every gate, consumed by test/NotesE2E.t.sol.
# Requires the mint, spend and deposit-gate setups to exist (see the
# prerequisites comment in scripts/snark/gen_e2e_fixtures.sh).
snark-e2e-fixtures:
	rm -rf build/snark/e2e
	$(SNARK_PATH) bash scripts/snark/gen_e2e_fixtures.sh

snark-e2e-clean:
	rm -rf build/snark/e2e alberta_buck/test/vectors/e2e

# The privacy paper's world: one chain, one identity tree, Aspen Mutual's B1
# and A1 batches and Bob's A2 cheque, REAL proofs at every gate, consumed by
# alberta-buck-privacy.org (see scripts/snark/gen_privacy_world.py).
snark-privacy-fixtures:
	rm -rf build/snark/privacy
	$(SNARK_PATH) bash scripts/snark/gen_privacy_fixtures.sh

snark-privacy-clean:
	rm -rf build/snark/privacy alberta_buck/test/vectors/privacy

# BN254 G-generator stride-8 powers table for the fixed-base multiplications.
# The circom-lib EC library lacks a precomputed power table for BN254's
# generator G=(1,2); without it the optimised scalar multiplication silently
# produces garbage.  This target regenerates circuits/ec/powers/bn254_g_pows.circom
# (8214 lines, 2.7 MB) from the Python wallet's EC primitives.
snark-g-pows:
	$(SNARK_PATH) python3 scripts/snark/gen_bn254_g_pows.py > circuits/ec/powers/bn254_g_pows.circom
	@echo "Generated circuits/ec/powers/bn254_g_pows.circom"

# Update npm dependencies (snarkjs, circomlib, etc.)
#   make snark-update       # npm install --save snarkjs@latest
snark-update:
	npm install snarkjs@latest --no-audit --no-fund --loglevel=error
	@echo "snarkjs: $$(node_modules/.bin/snarkjs --version 2>/dev/null)"


# ── Sim inputs: price CSVs + Universal Router artifact ────────────────
#
# Shared inputs for the web3-driven simulation (see "Externally-driven
# sim" below): generate the commodity price CSVs and build the Universal
# Router artifact.  The UR lives in a sub-project with its own
# foundry.toml (solc 0.8.26, via_ir), so we build it separately and stage
# the artifact under alberta_buck/sim/artifacts/.
#
#   make prices-routing       # (re)generate the commodity price CSVs
#   make plot-routing         # render images/routing-sim.png from the sim JSON

SIM_PRICES_DIR  = alberta_buck/sim/prices
SIM_PLOT_SCRIPT = alberta_buck/sim/plot_routing.py
SIM_GEN_PRICES  = alberta_buck/sim/gen_prices.py
SIM_ARTIFACTS   = alberta_buck/sim/artifacts

ROUTING_PRICES	= $(SIM_PRICES_DIR)/paxg.csv $(SIM_PRICES_DIR)/cbbtc.csv $(SIM_PRICES_DIR)/aoil.csv
ROUTING_ARTIFACT = $(SIM_ARTIFACTS)/UniversalRouter.json
PERMIT2_ARTIFACT = $(SIM_ARTIFACTS)/Permit2.json
ROUTING_VECTOR	= test/vectors/routing-sim.json
ROUTING_IMAGE	= images/routing-sim.png

prices-routing:	$(ROUTING_PRICES)

# Generate the commodity price CSVs in alberta_buck/sim/prices/.
$(ROUTING_PRICES): $(SIM_GEN_PRICES)
	python3 $(SIM_GEN_PRICES)

$(ROUTING_ARTIFACT):
	( cd lib/universal-router && FORK_URL=http://localhost forge build --skip test --skip script )
	mkdir -p $(SIM_ARTIFACTS)
	cp lib/universal-router/out/UniversalRouter.sol/UniversalRouter.json $@

# Permit2, as the Universal Router pins it (lib/universal-router/lib/permit2:
# solc 0.8.17, via_ir, its own foundry.toml).  BUCK moves through routers by
# Permit2 -- the pool pulls from the holder -- so a router never holds BUCK
# and needs no identity of its own.
$(PERMIT2_ARTIFACT):
	( cd lib/universal-router/lib/permit2 && forge build --skip test --skip script )
	mkdir -p $(SIM_ARTIFACTS)
	cp lib/universal-router/lib/permit2/out/Permit2.sol/Permit2.json $@

plot-routing:	$(ROUTING_VECTOR)
	python -m pytest $(SIM_PLOT_SCRIPT) -v -s

$(ROUTING_IMAGE): $(ROUTING_VECTOR)
	python -m pytest $(SIM_PLOT_SCRIPT) -v -s



# ── Externally-driven sim (anvil + web3.py) ──────────────────────────
#
# The faithful org-doc architecture: a Python driver owns the timeline
# and the agents; anvil hosts the real BuckKControllerDirect / Buck /
# BuckBasket / IdentityRegistry stack + real Uniswap V3 + Universal
# Router.  EOA agents get REAL cryptographic IdentityRegistry identities.
#
# Run these through Nix, e.g. `make nix-sim-run-rebalancing`, or from inside
# `nix develop`; the system shell may not have Foundry, Anvil, Web3, or the
# project Python dependencies.
#
#   make nix-sim                # full pipeline: build -> run -> plot
#   make nix-sim-build          # emit SimLP + stack artifacts (+ UR artifact)
#   make nix-sim-run            # run the routing scenario (SIM_DAYS=120)
#   make nix-sim-test           # the pytest smoke wrapper
#   make nix-sim-plot           # render images/routing-sim.png from the JSON
#
# Override horizon:  make nix-sim-run SIM_DAYS=365 SIM_TICKS=4

SIM_DAYS	?= 365
SIM_TICKS	?= 4
SIM_BASKET	?= equity-machine  # equity-machine (default) | equity-ops | equity
#
# Every Anvil-style sim below composes from a common matrix:
#
#   SIM_BACKEND  = anvil (subprocess, RPC-faithful)
#                | pyrevm (in-process revm: identical outputs, ~6.5x wall
#                  on short runs, far more on long ones -- see
#                  alberta_buck/sim/pyrevm_backend.py)
#   SIM_BASKET   = equity-machine (the equity basket on the basket machine,
#                  with the desk beside it; default) | equity-ops (the same)
#                | equity (the basket without the desk).  The pro-rata and
#                  ops baskets, the earlier upkeep, the pairs director and
#                  the shadow controller are retired (2026-11-20).
#
#   e.g.  make nix-sim-rebalancing SIM_BACKEND=pyrevm
#         SIM_BACKEND=pyrevm make nix-sim-historical SIM_YEARS=5
SIM_BACKEND	?= pyrevm        # pyrevm (default: in-process, fast) | anvil
SIM_SCENARIO	?= rebalancing   # routing | rebalancing (see scenario.py)
SIM_PKG		= alberta_buck.sim
SIM_TEST	= alberta_buck/test/legacy/test_routing_sim_web3.py

# ── Supported household economy ─────────────────────────────────────
# One baseline, parameterized policy comparisons and explicit stress arms. Long runs
# use committed, frozen sources; run economy-smoke to test working-tree edits.
# They deploy the canonical stack: Buck, BuckCredit, JubileeFund and the basket machine.
# Saved new vectors and PDFs name the accounting model; older vectors may not.
# See README-simulations.org for the axes, acceptance rules and output schema.
#   make nix-venv-economy-plan CELLS=grid    # also centre, policies, stress, probe, paydown
#   make nix-venv-economy-run CAMPAIGN=review CELLS=centre JOBS=2
#   make nix-venv-economy-report CAMPAIGN=review
#   make nix-venv-economy-run CAMPAIGN=policies CELLS=policies JOBS=4
# Reports read saved JSON: no EVM rerun. Every completed five-year run writes
# a PDF; unnamed batch, server and TUI runs use build/sim/completed/. The
# campaign index distinguishes short smoke runs from acceptance.
CAMPAIGN	?= household-economy
CELLS		?= centre
JOBS		?= 2
ECONOMY_DAYS	?=
ECONOMY_SEED	?=
ECONOMY_ARGS	= --campaign "$(CAMPAIGN)" --cells "$(CELLS)" --jobs $(JOBS) \
		  $(if $(ECONOMY_DAYS),--days $(ECONOMY_DAYS)) $(if $(ECONOMY_SEED),--seed $(ECONOMY_SEED))
ECONOMY_SMOKE_DAYS ?= 30
ECONOMY_SMOKE_OUT ?= build/sim/economy-smoke.json
.PHONY: economy-plan economy-run economy-report economy-smoke economy-test
economy-plan:
	python -m alberta_buck.sim.economy plan $(ECONOMY_ARGS)
economy-run: sim-build core-build-py
	python -m alberta_buck.sim.economy run $(ECONOMY_ARGS)
economy-report:
	python -m alberta_buck.sim.economy report --campaign "$(CAMPAIGN)"
economy-smoke: sim-build core-build-py
	mkdir -p "$(dir $(ECONOMY_SMOKE_OUT))"
	python -m alberta_buck.sim --experiment alberta_buck/sim/experiments/economy.toml \
		--backend pyrevm --days $(ECONOMY_SMOKE_DAYS) --out "$(ECONOMY_SMOKE_OUT)"
	python -m alberta_buck.sim.report "$(ECONOMY_SMOKE_OUT)"

# Comparisons (alberta_buck/sim/compare.py): runs identical in everything but the settings under
# study. A spec (alberta_buck/sim/comparisons/<name>.toml) names an experiment and its axes; every
# combination of the axes' values is one run, recorded under $(SIM_RUNS) as <name>.<axis>-<value>...;
# the report gives each pair that differs on one axis its differences and the day they first diverge,
# and the dashboard's Compare tab overlays them. The committed tree is frozen first (as for economy-run);
# COMPARE_ARGS="--here" runs the working tree, "--only AXIS=VALUE" some of the runs.
#   make nix-venv-compare-plan COMPARE=leak
#   make nix-venv-compare COMPARE=leak COMPARE_JOBS=6
#   make nix-venv-compare-report COMPARE=leak
#   make nix-venv-compare-null          # two runs with the same settings must be the same, frame for frame
COMPARE		?= null
COMPARE_JOBS	?= 4
COMPARE_ARGS	?=
.PHONY: compare-plan compare compare-report compare-null
compare-plan:
	python -m alberta_buck.sim.compare plan $(COMPARE) $(COMPARE_ARGS)
compare: sim-build core-build-py
	python -m alberta_buck.sim.compare run $(COMPARE) --jobs $(COMPARE_JOBS) $(COMPARE_ARGS)
compare-report:
	python -m alberta_buck.sim.compare report $(COMPARE)
compare-null: sim-build core-build-py
	rm -rf build/test/compare-runs
	python -m alberta_buck.sim.compare run null --here --jobs 2 --runs build/test/compare-runs --identical
# Run records and the dashboard (README-simulations.org, "Run records and the dashboard"). Every
# `python -m alberta_buck.sim` run records under $(SIM_RUNS) (default build/runs) as it goes; the
# dashboard reads them, finished or growing. Local only: it binds 127.0.0.1.
#   make nix-venv-dashboard [DASHBOARD_PORT=8890]
#   make nix-venv-dashboard-lan [DASHBOARD_PORT=8890]   # read-only on every interface (a trusted LAN)
#   make nix-venv-run-import VECTORS="build/sim/economy-smoke-365.json ..."   # earlier vectors
#   make nix-venv-dashboard-test
#   make nix-dashboard-live-check          # the page's live controls, against a running dashboard
#   make nix-dashboard-compare-check       # the Compare tab, against a running dashboard with a comparison
# Live sessions (New live session on the page) run inside the dashboard, one EVM each.
DASHBOARD_PORT ?= 8890
DASHBOARD_IFCE ?= 127.0.0.1

.PHONY: dashboard dashboard-lan run-import dashboard-test dashboard-live-check dashboard-compare-check
dashboard:
	python -m alberta_buck.sim.dashboard --port $(DASHBOARD_PORT)
# Every interface, read only: anyone who can reach the port reads the run records; nobody can start or
# steer a session (the server also refuses live sessions off loopback). No authentication or TLS:
# a trusted LAN only, never a forwarded port. For live control, tunnel to `dashboard` instead
# (ssh -L 8890:127.0.0.1:8890 host).
dashboard-lan: DASHBOARD_IFCE=0.0.0.0
dashboard-lan:
	python -m alberta_buck.sim.dashboard --host $(DASHBOARD_IFCE) --port $(DASHBOARD_PORT) --no-live
run-import:
	python -m alberta_buck.sim.runrecord import $(VECTORS)
dashboard-test:
	python -m pytest alberta_buck/test/test_runrecord.py alberta_buck/test/test_dashboard_live.py alberta_buck/test/test_compare.py -q
	cd core/js && node --test test/dashboard-series.test.js test/dashboard-compare.test.js
dashboard-live-check:
	mkdir -p build/test
	cd core/js && node dashboard/bin/live-check.mjs http://$(DASHBOARD_IFCE):$(DASHBOARD_PORT)/ ../../build/test/dashboard-live.png
# The Compare tab in Chromium, against a dashboard whose runs hold a comparison (make compare).
dashboard-compare-check:
	mkdir -p build/test
	cd core/js && node dashboard/bin/compare-check.mjs http://$(DASHBOARD_IFCE):$(DASHBOARD_PORT)/ ../../build/test/dashboard-compare.png

# Real-EVM basket research, separate from the household acceptance campaign.
# Prepare artifacts once with sim-build and core-build-py. Re-running a study
# reuses valid captures. Give changed settings or code a new BASKET_ID.
BASKET_STUDIES          = stock aged signals braking anchors archive
BASKET_STUDY           ?= stock
BASKET_ID              ?= $(BASKET_STUDY)
BASKET_OUT             ?= build/sim/basket-studies/$(BASKET_ID)
BASKET_RUNS            ?= $(if $(SIM_RUNS),$(SIM_RUNS),build/runs)
BASKET_JOBS            ?= $(JOBS)
BASKET_ARGS            ?=
BASKET_CONFIG          ?= alberta_buck/sim/studies/basket-stock-36d.toml
BASKET_SIGNAL_PRESET   ?= smoke
BASKET_ARCHIVE_ROOT    ?= $(if $(wildcard doc/control-lab/interactive/manifest.json),doc/control-lab,../../../doc/control-lab)
BASKET_ARCHIVE_PACK    ?= build/sim/basket-studies/archive-price-pack.json
BASKET_STATUS_ARGS     ?=
BASKET_REPORT_ARGS     ?=
BASKET_IMPORT_ARGS     ?= --filter arm=production
BASKET_REMOTE          ?= datasim.local
BASKET_REMOTE_ROOT     ?= src/alberta-buck-stock-flow-5bb86e77
BASKET_REMOTE_CAMPAIGN ?= stock-grid-36d
BASKET_SYNC_ARGS       ?=

BASKET_DRIVER_stock   = scripts/run-basket-stock-grid.py "$(BASKET_OUT)" --config "$(BASKET_CONFIG)" --runs "$(BASKET_RUNS)"
BASKET_DRIVER_aged    = scripts/run-basket-aged-study.py "$(BASKET_OUT)" --runs "$(BASKET_RUNS)"
BASKET_DRIVER_signals = scripts/run-basket-signal-grid.py --output "$(BASKET_OUT)" --preset "$(BASKET_SIGNAL_PRESET)"
BASKET_DRIVER_braking = scripts/run-basket-braking-grid.py --output "$(BASKET_OUT)" --preset "$(BASKET_SIGNAL_PRESET)"
BASKET_DRIVER_anchors = scripts/run-basket-anchor-grid.py --output "$(BASKET_OUT)"
BASKET_DRIVER_archive = scripts/run-basket-archive-grid.py --output "$(BASKET_OUT)" --price-pack "$(BASKET_ARCHIVE_PACK)"

.PHONY: basket-study-catalog basket-study-kind basket-study-plan basket-study-run basket-study-status
.PHONY: basket-study-report basket-study-dashboard basket-study-import basket-study-sync basket-archive-pack
basket-study-catalog:
	@printf '%s\n' \
	  'Basket research suites (set BASKET_STUDY):' \
	  '  stock    Jubilee opening allocation and household flows; 96 pairs by default, with two-year, five-year, stress and smoke TOMLs' \
	  '  aged     5-year historical pairs at 0/365 days of fee accrual and 0/2M contributed Jubilee capital' \
	  '  signals  velocity, excursion and product sizing against production and maintenance' \
	  '  braking  production outward braking scale and release rate' \
	  '  anchors  production and maintenance on three tapes from the same monthly anchors, 730 days' \
	  '  archive  production and maintenance on normalized daily closes from the archived control lab' \
	  'Targets (prefix with nix-venv- outside a prepared shell):' \
	  '  basket-study-links         show direct dashboard URLs for saved and running comparisons' \
	  '  basket-study-list          discover saved studies and progress across sessions' \
	  '  basket-study-multiyear     publish the saved two-year regime and common-anchor dashboards' \
	  '  basket-study-plan / run    set BASKET_ID to name a campaign, BASKET_JOBS to limit workers' \
	  '  basket-study-status        inspect the manifest and available dashboard records' \
	  '  basket-study-report        stock dashboard and summary, or offline signal viewer and decision-to-fill report' \
	  '  basket-study-exits         reconcile completed investor cash cycles and receipt redemptions' \
	  '  basket-study-pdf           regenerate a signal, anchor or archive comparison PDF' \
	  '  basket-study-marks         compare stock arms at the same close (BASKET_DAY=365)' \
	  '  basket-study-import        add selected trace captures to the dashboard as partial records' \
	  '  basket-study-dashboard     serve BASKET_RUNS on loopback, read-only (DASHBOARD_PORT=8890)' \
	  '  basket-study-wait          wait for the named local campaign and publish its final report' \
	  '  basket-study-refresh-long  update all November two-year and five-year datasim comparisons once' \
	  '  basket-study-sync          pull a datasim stock study into BASKET_OUT and BASKET_RUNS' \
	  '  basket-archive-pack        prepare the transferable archive price pack from BASKET_ARCHIVE_ROOT' \
	  'Campaigns use build/sim/basket-studies/<BASKET_ID> by default. Repeat the ID and settings to resume.' \
	  'See README-simulations.org for overrides, paths and the plan → run → report → dashboard workflow.'

basket-study-kind:
	@test "$(words $(BASKET_STUDY))" = 1 && test -n "$(filter $(BASKET_STUDIES),$(BASKET_STUDY))" || \
	  { echo 'Set BASKET_STUDY to one of: $(BASKET_STUDIES)' >&2; exit 2; }

basket-study-plan basket-study-run: basket-study-kind
	python $(BASKET_DRIVER_$(BASKET_STUDY)) --jobs $(BASKET_JOBS) $(BASKET_ARGS) $(if $(filter basket-study-plan,$@),--plan)

# Discover campaigns across sessions, including local mirrors of datasim.
.PHONY: basket-study-list
basket-study-list:
	python scripts/basket-study-status.py build/sim --list --runs "$(BASKET_RUNS)"

basket-study-status: basket-study-kind
	python scripts/basket-study-status.py "$(BASKET_OUT)" --runs "$(BASKET_RUNS)" $(BASKET_STATUS_ARGS)

.PHONY: basket-study-exits
basket-study-exits:
	python scripts/measure-basket-holder-exits.py "$(BASKET_OUT)" --runs "$(BASKET_RUNS)" --output "$(BASKET_OUT)/investor-exits.csv"

BASKET_DAY ?= 365
.PHONY: basket-study-marks
basket-study-marks:
	python scripts/basket-study-progress-returns.py "$(BASKET_OUT)" --runs "$(BASKET_RUNS)" --day $(BASKET_DAY) --output "$(BASKET_OUT)/returns-day-$(BASKET_DAY).md"

basket-study-report: basket-study-kind
ifneq ($(filter $(BASKET_STUDY),stock aged),)
	python scripts/summarize-basket-stock-grid.py "$(BASKET_OUT)" --runs "$(BASKET_RUNS)" \
	  --output "$(BASKET_OUT)/summary.md" $(BASKET_REPORT_ARGS)
else
	python scripts/render-basket-signal-grid.py "$(BASKET_OUT)" --output "$(BASKET_OUT)/index.html" $(BASKET_REPORT_ARGS)
	python scripts/attribute-basket-signals.py "$(BASKET_OUT)" --output "$(BASKET_OUT)/signal-attribution.md"
ifneq ($(filter $(BASKET_STUDY),signals braking),)
	python scripts/summarize-basket-signal-grid.py "$(BASKET_OUT)" --output "$(BASKET_OUT)/summary.md"
endif
endif

basket-study-import: basket-study-kind
	@test -z "$(filter $(BASKET_STUDY),stock aged)" || { echo 'Stock runs already write dashboard records' >&2; exit 2; }
	python scripts/import-basket-research.py --campaign "$(BASKET_OUT)" --runs "$(BASKET_RUNS)" $(BASKET_IMPORT_ARGS)

.PHONY: basket-study-multiyear basket-study-links
basket-study-multiyear:
	python scripts/publish-basket-multiyear.py --runs "$(BASKET_RUNS)" $(BASKET_REPORT_ARGS)

basket-study-links:
	@printf '%s\n' \
	  'http://127.0.0.1:$(DASHBOARD_PORT)/?tab=compare&comparison=multiyear-price-regimes' \
	  'http://127.0.0.1:$(DASHBOARD_PORT)/?tab=compare&comparison=multiyear-common-anchors' \
	  'http://127.0.0.1:$(DASHBOARD_PORT)/?tab=compare&comparison=multiyear-active-reference-seeds' \
	  'http://127.0.0.1:$(DASHBOARD_PORT)/?tab=compare&comparison=stock-grid-36d-datasim-stock' \
	  'http://127.0.0.1:$(DASHBOARD_PORT)/?tab=compare&comparison=stock-grid-730d-datasim-stock' \
	  'http://127.0.0.1:$(DASHBOARD_PORT)/?tab=compare&comparison=stock-stress-stock' \
	  'http://127.0.0.1:$(DASHBOARD_PORT)/?tab=compare&comparison=stock-grid-5y-datasim-stock' \
	  'http://127.0.0.1:$(DASHBOARD_PORT)/?tab=compare&comparison=aged-5y-datasim-stock' \
	  'http://127.0.0.1:$(DASHBOARD_PORT)/?tab=compare&comparison=stock-5y-balanced-datasim-stock' \
	  'http://127.0.0.1:$(DASHBOARD_PORT)/?tab=compare&comparison=stock-5y-working-cash-datasim-stock' \
	  'http://127.0.0.1:$(DASHBOARD_PORT)/?tab=compare&comparison=stock-5y-discount-datasim-stock' \
	  'http://127.0.0.1:$(DASHBOARD_PORT)/?tab=compare&comparison=stock-5y-combined-datasim-stock'


basket-study-dashboard:
	python -m alberta_buck.sim.dashboard --host $(DASHBOARD_IFCE) --port $(DASHBOARD_PORT) --runs "$(BASKET_RUNS)" --no-live

basket-study-sync: basket-study-kind
	@test -n "$(filter $(BASKET_STUDY),stock aged)" || { echo 'basket-study-sync pulls stock studies' >&2; exit 2; }
	python scripts/sync-basket-stock-study.py "$(BASKET_OUT)" --remote "$(BASKET_REMOTE)" \
	  --remote-root "$(BASKET_REMOTE_ROOT)" --campaign "$(BASKET_REMOTE_CAMPAIGN)" --runs "$(BASKET_RUNS)" $(BASKET_SYNC_ARGS)

BASKET_WAIT_SECONDS ?= 600
.PHONY: basket-study-wait
basket-study-wait:
	python scripts/wait-basket-study.py "$(BASKET_OUT)" --runs "$(BASKET_RUNS)" --interval $(BASKET_WAIT_SECONDS)

# One-shot refresh of the launched November campaigns, preserving the frozen origins.
BASKET_LONG_ROOT ?= src/alberta-buck-stock-multiyear-5bb86e77
BASKET_AGED_ROOT ?= src/alberta-buck-aged-3969952b
BASKET_LONG_CAMPAIGNS ?= stock-grid-730d stock-grid-5y stock-5y-balanced stock-5y-working-cash stock-5y-discount stock-5y-combined aged-5y
.PHONY: basket-study-refresh-long
basket-study-refresh-long:
	@set -e; for campaign in $(BASKET_LONG_CAMPAIGNS); do \
	  origin="$(BASKET_LONG_ROOT)"; if test "$$campaign" = aged-5y; then origin="$(BASKET_AGED_ROOT)"; fi; \
	  $(MAKE) basket-study-sync BASKET_REMOTE_ROOT="$$origin" BASKET_REMOTE_CAMPAIGN="$$campaign" \
	    BASKET_OUT="build/sim/$$campaign-datasim" BASKET_SYNC_ARGS=; \
	done

basket-archive-pack:
	python scripts/run-basket-archive-grid.py --archive-root "$(BASKET_ARCHIVE_ROOT)" --prepare-pack "$(BASKET_ARCHIVE_PACK)"

# Plot saved signal, anchor, or archive captures; no EVM execution.
# BASKET_PDF_ARGS may select --sigma and --seed.
BASKET_PDF ?= $(BASKET_OUT)/grid-comparison.pdf
BASKET_PDF_ARGS ?=
.PHONY: basket-study-pdf
basket-study-pdf: basket-study-kind
	@test -n "$(filter $(BASKET_STUDY),signals anchors archive)" || { echo 'basket-study-pdf expects a signal, anchor or archive capture grid' >&2; exit 2; }
	python scripts/plot-basket-signal-grid.py "$(BASKET_OUT)" --output "$(BASKET_PDF)" $(BASKET_PDF_ARGS)

# Full household lifecycle gate, including currently unported canonical
# action cases. Use economy-accounting-test for completed migration blocks;
# its passing component checks do not imply this full lifecycle is enabled.
economy-test: sim-build core-build-py core-build-wasm
	python -m pytest alberta_buck/test/test_carry.py alberta_buck/test/test_household_policy.py alberta_buck/test/legacy/test_credit_households.py \
		alberta_buck/test/test_economy.py alberta_buck/test/test_sim_report.py $(PYTEST_ARGS)
	cd core/js && node --test test/household-policy.test.js test/legacy/credit-household.webevm.test.js

# Render saved standalone vectors, including short diagnostics, without starting an EVM.
# SIM_REPORT_VECTORS accepts a space-separated list or shell glob; PDFs are adjacent to JSON.
# Use economy-report for a campaign's acceptance index and summary.
SIM_REPORT_VECTORS ?=
SIM_REPORT_INDEX ?=
.PHONY: sim-report
sim-report:
	@test -n "$(SIM_REPORT_VECTORS)" || { echo 'Set SIM_REPORT_VECTORS to saved JSON paths'; exit 2; }
	python -m alberta_buck.sim.report $(SIM_REPORT_VECTORS) --jobs $(JOBS) \
		$(if $(SIM_REPORT_INDEX),--index "$(SIM_REPORT_INDEX)")

# Stage the pinned official Uniswap artifacts, then compile our simulation
# contracts with foundry.toml's single pinned compiler and via_ir profile.
# No historical Uniswap compiler/profile is needed.
# The simulation loaders and Uniswap staging also expect out/; FOUNDRY_OUT
# alone does not redirect them. Use a separate worktree for isolated builds.
sim-build:	$(ROUTING_ARTIFACT) $(PERMIT2_ARTIFACT) $(ROUTING_PRICES) stage-uniswap
	forge build --skip test --skip script $(FORGE_THREADS) $(FORGE_SKIP_GENERATED)
	forge build test/harness/BasketUpkeepAccumulation.sol $(FORGE_OPTS)

sim-run:	sim-build
	python -m $(SIM_PKG) --scenario routing --days $(SIM_DAYS) --ticks-per-day $(SIM_TICKS) \
		--basket $(SIM_BASKET) --backend $(SIM_BACKEND)

sim-test:	sim-build
	python -m pytest $(SIM_TEST) -v -s

sim-plot:	$(ROUTING_VECTOR)
	python -m pytest $(SIM_PLOT_SCRIPT) -v -s

sim:		sim-run sim-plot

# ── Rebalancing simulation (Phase 1: staggered direct-mint agents) ──────
#
# DirectMintAgents enter/exit stochastically.  Current TOKEN deposits LP into
# the deposited token's own TOKEN/BUCK pool; redemption allocation is the
# basket-side "sell overweight" leg.  BUCK deposits route to the most
# underweight pool, but this scenario's agents do not currently enter with
# BUCK.  BuckBasket has been fixed so equal weightBp yields equal target
# weights (0 => default 1/N share).
#
#   make nix-sim-rebalancing         # build -> run -> plot (365 days)
#   make nix-sim-run-rebalancing     # run the rebalancing scenario
#   make nix-sim-plot-rebalancing    # render images/rebalancing-sim.png

REBALANCING_VECTOR   = test/vectors/rebalancing-sim.json
SIM_REB_PLOT         = alberta_buck/sim/plot_rebalancing.py

sim-run-rebalancing:	sim-build
	python -m $(SIM_PKG) --scenario rebalancing --days $(SIM_DAYS) --ticks-per-day $(SIM_TICKS) \
		--basket $(SIM_BASKET) --backend $(SIM_BACKEND)

sim-plot-rebalancing:	$(REBALANCING_VECTOR)
	python -m pytest $(SIM_REB_PLOT) -v -s

sim-rebalancing:	sim-run-rebalancing sim-plot-rebalancing


# -- The reverting regime: oscillation without drift -------------------
#
# The committed price CSVs are GBM with +8%/+15%/+2% annual drift baked in,
# which confounds every reversion measurement made against them.  A
# rebalancing premium is a claim about harvesting oscillation and a demand
# agent is judged on buying cheap; in a market that rises throughout,
# buy-and-hold beats both for reasons unrelated to either mechanism.
#
# The revert regime keeps the same volatility and removes the drift: an
# Ornstein-Uhlenbeck walk pinned by a Brownian bridge, so each series ends
# EXACTLY where it began.  Whatever is earned here came from the
# oscillation, because there is no trend left to earn from.
#
#   make nix-sim-gen-prices-revert       # write prices/*-rev.csv (committed)
#   make nix-sim-rebalancing-revert      # run + plot the reverting regime

REBALANCING_VECTOR_REVERT = test/vectors/rebalancing-sim-revert.json

.PHONY: sim-gen-prices-revert sim-run-rebalancing-revert
.PHONY: sim-plot-rebalancing-revert sim-rebalancing-revert

sim-gen-prices-revert:
	python -m $(SIM_PKG).gen_prices --regime revert

sim-run-rebalancing-revert:	sim-build
	python -m $(SIM_PKG) --scenario rebalancing-revert --days $(SIM_DAYS) \
		--ticks-per-day $(SIM_TICKS) --basket $(SIM_BASKET) \
		--backend $(SIM_BACKEND) \
		--out $(REBALANCING_VECTOR_REVERT)

sim-plot-rebalancing-revert:	$(REBALANCING_VECTOR_REVERT)
	REB_VECTOR=$(REBALANCING_VECTOR_REVERT) \
		REB_OUT=images/rebalancing-sim-revert.png \
		python -m pytest $(SIM_REB_PLOT) -v -s

sim-rebalancing-revert:	sim-run-rebalancing-revert sim-plot-rebalancing-revert

# ── Pure price-flow basket simulator (no Anvil) ───────────────────────
#
# Ad-hoc check of investor flow rebalancing against the generated
# PAXG/cbBTC/AOIL price CSVs.
#
#   make nix-sim-flow        # run -> plot
#   make nix-sim-run-flow    # write test/vectors/basket-flow-sim.json
#   make nix-sim-plot-flow   # render images/basket-flow-sim.png

FLOW_VECTOR	= test/vectors/basket-flow-sim.json
FLOW_IMAGE	= images/basket-flow-sim.png
SIM_FLOW_PLOT	= alberta_buck/sim/plot_basket_flow.py

$(FLOW_VECTOR):	$(ROUTING_PRICES) alberta_buck/sim/basket_flow.py
	python -m alberta_buck.sim.basket_flow

sim-run-flow:	$(ROUTING_PRICES)
	python -m alberta_buck.sim.basket_flow

sim-plot-flow:	$(FLOW_VECTOR) $(SIM_FLOW_PLOT)
	python -m alberta_buck.sim.plot_basket_flow

sim-flow:	sim-run-flow
	python -m alberta_buck.sim.plot_basket_flow


# ── Rebalance-policy model (no Anvil) ─────────────────────────────────
#
# Deviation x MA-acceleration rebalancing factor over the hist-*.csv
# constituents plus a synthetic M2-lag driver; compares hold / prop /
# band / factor policies.  --sweep adds the per-constituent MA-window
# coordinate sweep (slower).
#
#   make nix-sim-policy        # run -> plot
#   make nix-sim-run-policy    # write test/vectors/rebalance-policy.json
#   make nix-sim-plot-policy   # render images/rebalance-policy.png

POLICY_VECTOR	= test/vectors/rebalance-policy.json
POLICY_IMAGE	= images/rebalance-policy.png
POLICY_OPTS	?=

$(POLICY_VECTOR):	alberta_buck/sim/rebalance_policy.py
	python -m alberta_buck.sim.rebalance_policy $(POLICY_OPTS)

sim-run-policy:
	python -m alberta_buck.sim.rebalance_policy $(POLICY_OPTS)

sim-run-policy-sweep:
	python -m alberta_buck.sim.rebalance_policy --sweep $(POLICY_OPTS)

sim-plot-policy:	$(POLICY_VECTOR) alberta_buck/sim/plot_rebalance_policy.py
	python -m alberta_buck.sim.plot_rebalance_policy

sim-policy:	sim-run-policy
	python -m alberta_buck.sim.plot_rebalance_policy

sim-policy-sweep:	sim-run-policy-sweep
	python -m alberta_buck.sim.plot_rebalance_policy

# Figures for the gated rebalancing policies (mechanism, vs-hold, vs-prop,
# frontier; alberta-buck-ethereum-wheel.org shows the mechanism) from the same rebalance-policy vector.
sim-plot-article:	$(POLICY_VECTOR)
	python -m alberta_buck.sim.plot_rebalance_article

# ── Historical commodity & labour quote source ───────────────────────
#
# Builds NRGY/BULN/FOOD (from Bank of Canada BCPI sub-indices) and a
# synthesized LABR series as inflation-neutralized real-CAD quotes, then
# fills hourly samples between monthly anchors with seeded Brownian bridges.
# Data is vendored under alberta_buck/sim/quotes/data (self-contained).
#
#   make nix-sim-quotes-plot   # render images/commodity-quotes-sim.png
#   make nix-test-quotes       # run the quote-source property tests

QUOTES_IMAGE	= images/commodity-quotes-sim.png

.PHONY: sim-quotes-plot test-quotes

sim-quotes-plot:
	python -m alberta_buck.sim.quotes.plot_quotes

test-quotes:
	python -m pytest alberta_buck/test/test_quotes.py -v

# The equity BuckBasket's prototype (doc/BASKET-EQUITY.org): pure Python.
.PHONY: test-equity
test-equity:
	python -m pytest alberta_buck/test/test_equity_basket.py alberta_buck/test/test_reserve_basket.py -v

# Where the equity basket's reversion harvest goes, and what the BUCK basis
# changes (doc/BASKET-EQUITY.org sections 12-13): 3 worlds x 5 baskets, 8
# seeds over 4 years, then the flows and the K-cut stress (a few minutes).
.PHONY: sim-harvest
sim-harvest:
	python -m alberta_buck.sim.basket_harvest --days 1460 --seeds 8 --flows --stress


# ── Historical basket simulation (real macro data) ───────────────────
#
# Runs the full BUCK stack on Anvil against REAL historical prices --
#   PAXG (gold, USD), cbBTC (bitcoin, USD), NRGC (energy, CAD), LABR
#   (labour, CAD) -- initialized to equal weights by value on the start day.
# Window defaults to the last SIM_YEARS years of available data (~2025-09).
#
#   make nix-sim-gen-historical               # write the daily CSVs only
#   make nix-sim-historical                   # build -> run -> plot
#   make nix-sim-run-historical SIM_YEARS=1   # just the run (smaller window)
#   make nix-sim-historical SIM_YEARS=2 HIST_TICKS=1
#
# A 5-year daily run is large (1800+ days x agent population); start with
# SIM_YEARS=1 to smoke-test before committing to the full horizon.

HISTORICAL_VECTOR	= test/vectors/historical-sim.json
HISTORICAL_IMAGE	= images/historical-sim.png
SIM_YEARS		?= 5
HIST_TICKS		?= 1

.PHONY: sim-gen-historical sim-run-historical sim-plot-historical sim-historical

sim-gen-historical:
	python -m alberta_buck.sim.gen_historical --years $(SIM_YEARS)

sim-run-historical:	sim-build
	python -m $(SIM_PKG) --scenario historical --years $(SIM_YEARS) \
		--ticks-per-day $(HIST_TICKS) --basket $(SIM_BASKET) \
		--backend $(SIM_BACKEND) \
		--out $(HISTORICAL_VECTOR)

sim-plot-historical:	$(HISTORICAL_VECTOR)
	REB_VECTOR=$(HISTORICAL_VECTOR) REB_OUT=$(HISTORICAL_IMAGE) \
		python -m pytest $(SIM_REB_PLOT) -v -s

sim-historical:	sim-run-historical sim-plot-historical


# ── Equilibrium basket simulation (BUCK-K feedback loop) ─────────────
#
# Same real macro price feeds as the historical scenario, plus the MONETARY
# feedback the BuckKControllerDirect PID defends: FatCreditBorrower agents
# issue/retire BUCK against K-scaled credit limits, pushing basketValueInBuck
# around 1.0 while the controller trims buckK to hold parity.  A PidKeeper
# advances the PID on the 30-min (ticks_per_day=48) money cadence.
#
#   make nix-sim-equilibrium                 # build -> run (short) -> plot
#   make nix-sim-run-equilibrium             # just the run
#   make nix-sim-plot-equilibrium            # render images/equilibrium-sim.png
#   make nix-sim-equilibrium EQ_DAYS=60 EQ_YEARS=1.5
#
# Start short (EQ_DAYS=30) to smoke-test the loop before a long horizon.

EQUILIBRIUM_VECTOR	= test/vectors/equilibrium-sim.json
EQUILIBRIUM_IMAGE	= images/equilibrium-sim.png
SIM_EQ_PLOT		= alberta_buck/sim/plot_equilibrium.py
EQ_YEARS		?= 1.5
EQ_TICKS		?= 48
EQ_DAYS			?= 20

.PHONY: sim-run-equilibrium sim-plot-equilibrium sim-equilibrium

sim-run-equilibrium:	sim-build
	python -m $(SIM_PKG) --scenario equilibrium --years $(EQ_YEARS) \
		--backend $(SIM_BACKEND) \
		--days $(EQ_DAYS) --ticks-per-day $(EQ_TICKS) --basket $(SIM_BASKET) \
		--out $(EQUILIBRIUM_VECTOR)

sim-plot-equilibrium:	$(EQUILIBRIUM_VECTOR)
	EQ_VECTOR=$(EQUILIBRIUM_VECTOR) EQ_OUT=$(EQUILIBRIUM_IMAGE) \
		python -m pytest $(SIM_EQ_PLOT) -v -s

sim-equilibrium:	sim-run-equilibrium sim-plot-equilibrium

# -- Experiment harness over the equilibrium scenario ------------------
#
# Declarative initial conditions + day-indexed scripted interventions
# (controller retunes, agent knobs, price/uptake shocks, population
# changes) from a TOML file; see alberta_buck/sim/experiments/template.toml.
#
#   make nix-sim-experiment                                    # baseline
#   make nix-sim-experiment EQ_EXPERIMENT=path/to/exp.toml EQ_SETS="--set deploy.k0=0.8"
#   make nix-sim-experiment-shock-price                        # by TOML name
#   make nix-sim-plot-eq-shock-price                           # its 7-pane plot
#   make nix-sim-sweep EQ_EXPERIMENTS="a.toml b.toml" EQ_SEEDS=1,2,3 EQ_JOBS=3
#   make nix-sim-metrics EQ_VECTORS="test/vectors/eq-*.json"

EQ_EXPERIMENT	?= alberta_buck/sim/experiments/baseline-5yr.toml
EQ_EXPERIMENTS	?= $(EQ_EXPERIMENT)
EQ_SETS		?=
EQ_SEEDS	?=
EQ_JOBS		?= 3
EQ_SWEEP_DIR	?= test/vectors/sweep
EQ_VECTORS	?= test/vectors/eq-*.json

.PHONY: sim-experiment sim-sweep sim-metrics

sim-experiment:	sim-build
	python -m $(SIM_PKG) --experiment $(EQ_EXPERIMENT) --backend $(SIM_BACKEND) $(EQ_SETS)

# Run any experiment by TOML basename: make sim-experiment-<name> runs
# alberta_buck/sim/experiments/<name>.toml -> test/vectors/eq-<name>.json.
sim-experiment-%:	sim-build
	python -m $(SIM_PKG) --backend $(SIM_BACKEND) \
		--experiment alberta_buck/sim/experiments/$*.toml $(EQ_SETS)

# -- Rebalancing under the equilibrium financial structure -------------
#
# The eq-baseline-5yr world (same window, basket recomposition, deploy
# knobs, borrower/saver loop and seed) plus a DirectorKeeperAgent, so the
# rebalance director's contribution to the closed loop is the only delta
# against eq-baseline-5yr-prorata.  Own vector/image names; neither the
# synthetic rebalancing scenarios nor the eq-baseline vectors are touched.
#
#   make nix-sim-rebalancing-eq          # run -> plot
#   make nix-sim-run-rebalancing-eq      # just the run (~35min+ full 5y)
#   make nix-sim-plot-rebalancing-eq     # just the plot
#
# Smoke first with a short horizon:  ... REBALANCING_EQ_DAYS=120
# (the full 5y window is still generated; only the run is truncated).

REBALANCING_EQ_TOML	= alberta_buck/sim/experiments/rebalancing-eq-5yr.toml
REBALANCING_EQ_VECTOR	= test/vectors/rebalancing-sim-eq.json
REBALANCING_EQ_IMAGE	= images/rebalancing-sim-eq.png
REBALANCING_EQ_DAYS	?=

.PHONY: sim-run-rebalancing-eq sim-plot-rebalancing-eq sim-rebalancing-eq

sim-run-rebalancing-eq:	sim-build
	python -m $(SIM_PKG) --experiment $(REBALANCING_EQ_TOML) \
		$(if $(REBALANCING_EQ_DAYS),--days $(REBALANCING_EQ_DAYS)) \
		--backend $(SIM_BACKEND) \
		--out $(REBALANCING_EQ_VECTOR)

sim-plot-rebalancing-eq:	$(REBALANCING_EQ_VECTOR)
	REB_VECTOR=$(REBALANCING_EQ_VECTOR) REB_OUT=$(REBALANCING_EQ_IMAGE) \
		python -m pytest $(SIM_REB_PLOT) -v -s

sim-rebalancing-eq:	sim-run-rebalancing-eq sim-plot-rebalancing-eq

# Variants by extension name (knobs / trend / disruption axes -- see the
# naming strategy in experiments/rebalancing-eq-5yr.toml):
#
#   make sim-rebalancing-eq-<ext>    # experiments/rebalancing-eq-5yr-<ext>.toml
#                                    # -> test/vectors/rebalancing-sim-eq-<ext>.json
#                                    # -> images/rebalancing-sim-eq-<ext>.png
#   make sim-compare-rebalancing-eq  # eqmetrics over all arms + the banked
#                                    # equilibrium baseline

sim-run-rebalancing-eq-%:	sim-build
	python -m $(SIM_PKG) \
		--experiment alberta_buck/sim/experiments/rebalancing-eq-5yr-$*.toml \
		$(if $(REBALANCING_EQ_DAYS),--days $(REBALANCING_EQ_DAYS)) \
		--backend $(SIM_BACKEND) \
		--out test/vectors/rebalancing-sim-eq-$*.json

sim-plot-rebalancing-eq-%:
	REB_VECTOR=test/vectors/rebalancing-sim-eq-$*.json \
		REB_OUT=images/rebalancing-sim-eq-$*.png \
		python -m pytest $(SIM_REB_PLOT) -v -s

sim-rebalancing-eq-%:	sim-run-rebalancing-eq-% sim-plot-rebalancing-eq-%

.PHONY: sim-compare-rebalancing-eq
sim-compare-rebalancing-eq:
	python -m alberta_buck.sim.eqmetrics \
		test/vectors/eq-baseline-5yr-prorata.json \
		test/vectors/rebalancing-sim-eq*.json

# LEGACY MATRIX: retained for distinct stress coverage awaiting conversion.
# Routine validation uses economy-*; see README-simulations.org.
# Re-run every rebalancing-eq-5yr*.toml arm against the
# CURRENT contracts (sim-build recompiles first, so contract changes --
# BuckBasket, Buck, the controller -- propagate to every arm), then print
# the eqmetrics table.  Each arm is hours at full cadence; MATRIX_JOBS
# arms run concurrently (pyrevm is in-process, one core each).
# The shared simulation loop now writes a PDF beside each completed five-year
# vector, including programmatic runs. Re-render saved data without an EVM:
#   python -m alberta_buck.sim.report test/vectors/rebalancing-sim-eq*.json --jobs 4 --index build/sim/index.html
#
#   make nix-venv-sim-rebalancing-eq-matrix
#   make nix-venv-sim-rebalancing-eq-matrix MATRIX_JOBS=8

MATRIX_JOBS	?= 4

# WAVE3.org decision 21: GENERATE EVERY ARM'S INPUTS BEFORE FANNING OUT.
# The window-stamped historical CSVs are produced by the first run that
# needs them; fourteen arms starting together produced them concurrently
# and three read half-written files (2026-09-10).  `--prepare` builds a
# scenario (generating its inputs under gen_historical's lock) and exits,
# so the fan-out below starts from complete files.  The lock alone makes
# the fan-out safe; the prepare step makes it explicit and fast.
comma		:= ,
MATRIX_TOMLS	= $(wildcard alberta_buck/sim/experiments/rebalancing-eq-5yr*.toml)
CAT_ARM_TOMLS	= $(foreach a,$(subst $(comma), ,$(CAT_ARMS)),alberta_buck/sim/experiments/catalogue-$(a).toml)

.PHONY: sim-prepare-matrix sim-prepare-catalogue
sim-prepare-matrix:	sim-build
	@for t in $(MATRIX_TOMLS); do \
		python -m $(SIM_PKG) --experiment $$t --backend $(SIM_BACKEND) --prepare || exit 1; \
	done
sim-prepare-catalogue:	sim-build
	@for t in $(CAT_ARM_TOMLS); do \
		python -m $(SIM_PKG) --experiment $$t --backend $(SIM_BACKEND) --prepare || exit 1; \
	done

.PHONY: sim-rebalancing-eq-matrix
sim-rebalancing-eq-matrix:	sim-prepare-matrix
	ls alberta_buck/sim/experiments/rebalancing-eq-5yr*.toml \
	| xargs -P $(MATRIX_JOBS) -I{} sh -c '\
		ext=$$(basename {} .toml); ext=$${ext#rebalancing-eq-5yr}; \
		echo "=== arm $${ext:-base}: {}"; \
		python -m $(SIM_PKG) --experiment {} \
			--backend $(SIM_BACKEND) \
			--out test/vectors/rebalancing-sim-eq$$ext.json \
			> test/vectors/rebalancing-sim-eq$$ext.log 2>&1'
	$(MAKE) sim-compare-rebalancing-eq

# THE SIM VIEWER (alberta_buck/sim/viewer; ORGANIC-SCALE.org T13 / T14): a
# static page over uPlot (declared in package.json) that reads any sim
# vector.  viewer-vendor copies uPlot's dist into the (gitignored) vendor
# dir; viewer serves the page and the repo's vectors on VIEWER_PORT.
#
#   make nix-viewer-vendor
#   make nix-venv-viewer VIEWER_PORT=8787      # then open http://<host>:8787/
VIEWER_PORT	?= 8787
VIEWER_DIR	= alberta_buck/sim/viewer

.PHONY: viewer-vendor viewer
viewer-vendor:
	@[ -d node_modules/uplot/dist ] || npm install --no-audit --no-fund --loglevel=error
	mkdir -p $(VIEWER_DIR)/vendor
	cp node_modules/uplot/dist/uPlot.iife.min.js node_modules/uplot/dist/uPlot.min.css $(VIEWER_DIR)/vendor/
viewer:		viewer-vendor
	python -m alberta_buck.sim.viewer --port $(VIEWER_PORT)

# THE EXCURSION CATALOGUE: injected excursions x defender mixes x intensity
# on the portcast cast (2-year window, injection at day 365).  Arms are
# experiments/catalogue-<arm>.toml; mixes/scales are applied as --set
# overrides by alberta_buck.sim.catalogue (see its docstring).  Cells
# whose vector exists are reused (a killed grid resumes); the report is
# build/sim/catalogue/summary.md.  Design: doc/REBALANCING-EQ.org.
#
#   make nix-venv-sim-catalogue                      # full grid (7 x 6)
#   make nix-venv-sim-catalogue CAT_ARMS=dump,squeeze CAT_MIXES=none,basket
#   make nix-venv-sim-catalogue CAT_SCALE=0.5,2       # intensity sweep
#   make nix-venv-sim-catalogue-report               # tables from vectors
#   make nix-venv-sim-catalogue-dump CAT_MIXES=all    # one arm

CAT_ARMS	?= none,dump,squeeze,grind-down,grind-up,spike,step
CAT_MIXES	?= none,usdc,buck,credit,basket,all
CAT_SCALE	?= 1
CAT_JOBS	?= 10
CAT_DIR		?= build/sim/catalogue

.PHONY: sim-catalogue sim-catalogue-report
sim-catalogue:	sim-prepare-catalogue
	python -m alberta_buck.sim.catalogue --arms $(CAT_ARMS) \
		--mixes $(CAT_MIXES) --scale $(CAT_SCALE) \
		--jobs $(CAT_JOBS) --outdir $(CAT_DIR)

sim-catalogue-report:
	python -m alberta_buck.sim.catalogue --report-only \
		--arms $(CAT_ARMS) --mixes $(CAT_MIXES) --scale $(CAT_SCALE) \
		--outdir $(CAT_DIR)

sim-catalogue-%:	sim-build
	python -m $(SIM_PKG) --experiment alberta_buck/sim/experiments/catalogue-$*.toml --backend $(SIM_BACKEND) --prepare
	python -m alberta_buck.sim.catalogue --arms $* \
		--mixes $(CAT_MIXES) --scale $(CAT_SCALE) \
		--jobs $(CAT_JOBS) --outdir $(CAT_DIR)

# The realistic observation world: honest BuckCreditDebtorAgents (real
# premium credit + real funding gate) as the issuance channel, with
# savers/investors/arbs/whale/PID; growth regimes via arrive_mode knobs
# (see experiments/growth-*.toml).  pyrevm recommended.
#
#   make sim-debtors                 # run + plot the realistic world
sim-run-debtors:	sim-build
	python -m $(SIM_PKG) --backend $(SIM_BACKEND) \
		--experiment alberta_buck/sim/experiments/realistic.toml
sim-plot-debtors:
	python -m alberta_buck.sim.plot_octl \
		--data test/vectors/eq-eq-realistic.json \
		--out images/equilibrium-realistic.png
sim-debtors:	sim-run-debtors sim-plot-debtors

# The debtor-ledger AUDIT: one pinned-knob honest debtor in isolation, then
# assert the BUCK-vs-counterfactual accounting against a pure-Python ledger
# replica (amortization exactness, the conservation identity
# adv = interest_saved - premium - trade_loss, uniform superiority net of
# costs, and the xfail'd Jubilee-melt doctrine gap).
#
#   make nix-venv-sim-isolation      # pyrevm lives in the repo venv
sim-isolation:	sim-build
	python -m $(SIM_PKG) --backend $(SIM_BACKEND) \
		--experiment alberta_buck/sim/experiments/isolation.toml
	python -m pytest alberta_buck/test/legacy/test_debtor_ledger.py -v -s

# The LIVE simulation server: pyrevm worlds (one per client session) with
# WS /s/<sid>/{frames,control,rpc} on SIM_SERVER_PORT and a viem-ready
# HTTP JSON-RPC on SIM_SERVER_PORT+1.  Provision + start:
#
#   make nix-venv-sim-server              # the ~/.screenrc BuckSim screen
#   SIM_SERVER_EXPERIMENT=alberta_buck/sim/experiments/backdrop-ab.toml \
#       make nix-venv-sim-server          # serve a different world
#
# NB: 8797/8798 -- bucky.kundert.ca's MLX bot owns 8787.
SIM_SERVER_PORT       ?= 8797
SIM_SERVER_EXPERIMENT ?= alberta_buck/sim/experiments/backdrop.toml
SIM_SERVER_PACE       ?= 0

.PHONY: sim-server
sim-server:	sim-build
	python -m alberta_buck.sim.server \
		--experiment $(SIM_SERVER_EXPERIMENT) \
		--port $(SIM_SERVER_PORT) --pace $(SIM_SERVER_PACE)

# The SAVINGS WORLD (doc/CONVERGENCE.org 7a): the sandbox page and the
# server-hosted worlds on ONE port -- the page's Savings tab watches, steers
# and saves in a household economy of its own (one per visitor session).
# --public answers reads and signed transactions only; SIM_SAVINGS_SESSIONS
# caps the live worlds (each takes a core while it runs).  Behind a tunnel,
# point its origin at http://127.0.0.1:$(SIM_SAVINGS_PORT).  SIM_SAVINGS_RUNS=DIR
# records each session's world there, for the dashboard to inspect with every
# tab (make nix-venv-dashboard SIM_RUNS=DIR, or dashboard-lan); unset, nothing
# is recorded (a public server would otherwise keep every visitor's world).
#
#   make nix-venv-sim-savings             # then open http://127.0.0.1:8797/
#   make nix-venv-sim-savings SIM_SAVINGS_PORT=8981 SIM_SAVINGS_RUNS=build/savings-runs
# The page/server starts, but corrected-accounting household decisions are
# still explicitly gated. Use wallet-sandbox-test for the runnable browser
# wallet; economy-accounting-test checks the migrated economy components.
SIM_SAVINGS_HOST     ?= 127.0.0.1
SIM_SAVINGS_PORT     ?= 8797
SIM_SAVINGS_SESSIONS ?= 4
SIM_SAVINGS_RUNS     ?=

.PHONY: sim-savings sim-savings-serve
sim-savings:	sim-build sandbox-build
	$(MAKE) sim-savings-serve

# The server alone, building nothing (the hosted unit's command: its builds
# happen at deploy, in a shell whose toolchain is the flake's).
sim-savings-serve:
	python -m alberta_buck.sim.server \
		--experiment alberta_buck/sim/experiments/economy.toml \
		--set scenario.agents.ShockAgent=1 \
		--host $(SIM_SAVINGS_HOST) --port $(SIM_SAVINGS_PORT) --public \
		--max-sessions $(SIM_SAVINGS_SESSIONS) --static $(SANDBOX_DIST) \
		$(if $(SIM_SAVINGS_RUNS),--runs $(SIM_SAVINGS_RUNS))

sim-sweep:	sim-build
	python -m alberta_buck.sim.sweep $(EQ_EXPERIMENTS) \
		$(if $(EQ_SEEDS),--seeds $(EQ_SEEDS)) --jobs $(EQ_JOBS) \
		--outdir $(EQ_SWEEP_DIR) $(EQ_SETS)

sim-metrics:
	python -m alberta_buck.sim.eqmetrics $(EQ_VECTORS)

# -- Legacy sweeps: retained until stress coverage is ported -----------
# Routine economic validation uses economy-* above. These are historical
# casts, not additional acceptance baselines; see README-simulations.org.
#
# Each reproduces one campaign from EQUILIBRIUM.md: experiment file(s) x
# seeds run in parallel (each with its own anvil), the eqmetrics table is
# printed, and vectors + summary.json land in test/vectors/sweep-<name>/.
# Override seeds per-run with EQ_SEEDS=..., parallelism with EQ_JOBS=N.
#
#   make nix-sim-sweep-baseline   # baseline-5yr x 5 seeds (parity campaign)
#   make nix-sim-sweep-shocks     # intervention suite, canonical seed each
#   make nix-sim-sweep-savers2x   # saver-demand probe on the failing seeds
#   make nix-sim-sweep-capacity   # capacity+demand probe on the worst seed

EQ_EXP_DIR		 = alberta_buck/sim/experiments
SWEEP_baseline_EXPS	 = $(EQ_EXP_DIR)/baseline-5yr.toml
SWEEP_baseline_SEEDS	 = 41404,1337,2025,7,99
SWEEP_shocks_EXPS	 = $(EQ_EXP_DIR)/retune-mid.toml \
			   $(EQ_EXP_DIR)/shock-price.toml \
			   $(EQ_EXP_DIR)/shock-uptake.toml \
			   $(EQ_EXP_DIR)/shock-demand.toml \
			   $(EQ_EXP_DIR)/population-churn.toml
SWEEP_shocks_SEEDS	 =
SWEEP_savers2x_EXPS	 = $(EQ_EXP_DIR)/baseline-savers2x.toml
SWEEP_savers2x_SEEDS	 = 1337,2025,99
SWEEP_capacity_EXPS	 = $(EQ_EXP_DIR)/baseline-capacity.toml
SWEEP_capacity_SEEDS	 = 99

sim-sweep-%:	sim-build
	$(if $(SWEEP_$*_EXPS),,$(error unknown sweep '$*'; defined: baseline shocks savers2x capacity))
	python -m alberta_buck.sim.sweep $(SWEEP_$*_EXPS) \
		$(if $(or $(EQ_SEEDS),$(SWEEP_$*_SEEDS)),--seeds $(or $(EQ_SEEDS),$(SWEEP_$*_SEEDS))) \
		--jobs $(EQ_JOBS) --outdir test/vectors/sweep-$*

# -- Named plots: 7-pane equilibrium render for any vector -------------
#
# make sim-plot-eq-<name> renders EQ_VECTOR (default test/vectors/
# eq-<name>.json, i.e. what sim-experiment-<name> wrote) to
# images/equilibrium-<name>.png.  The milestone images map to campaign
# vectors explicitly:
#
#   make nix-sim-plot-eq-baseline-5yr       # canonical-seed baseline
#   make nix-sim-plot-eq-population-churn   # worst shock run

PLOT_baseline-5yr_VECTOR	= test/vectors/sweep-baseline/eq-baseline-5yr-s41404.json
PLOT_population-churn_VECTOR	= test/vectors/sweep-shocks/eq-population-churn.json

sim-plot-eq-%:
	EQ_VECTOR=$(or $(EQ_VECTOR),$(PLOT_$*_VECTOR),test/vectors/eq-$*.json) \
	EQ_OUT=images/equilibrium-$*.png \
		python -m pytest $(SIM_EQ_PLOT) -v -s


# ── Core platform (core/: kernel + sessions; alberta-buck-platform.org) ──
#
#   make nix-core-build         # kernel bindings: Python .so + JS wasm pkg
#   make nix-core-test          # all three suites (Python, JS, Rust)
#   make nix-venv-core-test-py  # the Python suite inside the repo venv
#                               # (which installs alberta_buck AND -e
#                               #  core/python; see the venv recipe)
#
# Tests are minimal in Rust (kernel is vector-driven), primary in Python
# and JS.  The golden math vectors (test/vectors/math-vectors.json, from
# make nix-match-MathVectors) are asserted bit-identically by all three;
# the journal fixture (core/vectors/) by Python and JS -- change either
# only with every consuming suite in hand.
#
# Identity kernel vectors: core/vectors/identity-kernel-vectors.json is
# emitted by the pure-Python py_ecc REFERENCE path (the executable spec)
# and replayed nonce-for-nonce by all three suites.  Regenerating it is an
# ABI-break-level event -- do so only with the cargo/pytest/node suites in
# hand:
#
#   make nix-venv-core-identity-vectors

.PHONY: core-test core-test-py core-test-js core-test-rust core-js-deps core-js-check-worktree
.PHONY: core-build core-build-py core-build-wasm core-identity-vectors
.PHONY: core-net-math-test core-net-math-vectors core-net-math-vectors-check
.PHONY: core-equilibrium-bootstrap-test core-equilibrium-policy-test
.PHONY: economy-bootstrap-test economy-accounting-test
.PHONY: core-wallet-vectors core-registry-vectors
.PHONY: core-vectors-sync core-vectors-check
.PHONY: poseidon-constants poseidon-constants-check

# Emit from the py_ecc reference (kernel_vectors.py forces
# BUCK_IDENTITY_BACKEND=py itself; the binding need not be built).
core-identity-vectors:
	python -m alberta_buck.wallet.kernel_vectors core/vectors/identity-kernel-vectors.json

# Wallet + registry kernel vectors (same doctrine: py reference emits,
# cargo/pytest/node replay; regenerating is an ABI-break-level event).
core-wallet-vectors:
	python -m alberta_buck.wallet.wallet_kernel_vectors core/vectors/wallet-kernel-vectors.json

core-registry-vectors:
	python -m alberta_buck.registry.kernel_vectors core/vectors/registry-kernel-vectors.json

# Canonical compounded cash uses uint256 values and uint512 products. The
# independent Python-integer oracle is checked by the actual Solidity math
# and by Rust plus both built bindings. Legacy linear vectors stay separate.
#   make nix-venv-core-net-math-test
# Review changes before regenerating; the second copy ships in the Rust crate.
core-net-math-vectors:
	python3 scripts/net-math-vectors.py --write
	cp test/vectors/net-math-vectors.json core/rust/buck-math/tests/vectors/

core-net-math-vectors-check:
	python3 scripts/net-math-vectors.py
	@cmp test/vectors/net-math-vectors.json core/rust/buck-math/tests/vectors/net-math-vectors.json

core-net-math-test: build-uniswap-artifacts core-net-math-vectors-check core-vectors-check core-build-py core-build-wasm core-build-wasm-web
	forge test $(FORGE_OPTS) --match-contract '^NetMathVectorsTest$$' -vvv
	cd core/rust && cargo test -p alberta-buck-math
	python -m pytest core/python/tests/test_net_math.py core/python/tests/test_math_vectors.py -q
	cd core/js && BUCK_REQUIRE_NET_MATH_BROWSER=1 node --test test/net-math.test.js test/net-math.browser.test.js test/math.vectors.test.js

# Bootstrap the EXISTING machine world on canonical Buck; this is not the
# household lifecycle or a completed economy. Includes actual portfolio and
# guarded proxy market operations, optional reserve acquisition and
# receipt-backed refinancing. Shared policy cases include proportional
# external insurance, absolute calendar clocks and dated receipt recovery.
# The automatic debtor component is included; complete saving/saver/working-
# money/exit decisions remain gated. The active-arb fixture uses
# the same builder and keeper with a real USDC withdrawal shock. To run it
# alone (the household fault suite is slower):
#   make nix-core-equilibrium-bootstrap-test CORE_EQUILIBRIUM_TEST_FILES=test/net-equilibrium-arb.webevm.test.js
# Automatic debtor cadence, staged closing, timed cash cushion and recovery:
#   make nix-core-equilibrium-bootstrap-test CORE_EQUILIBRIUM_TEST_FILES=test/net-household-programme.webevm.test.js
# Known export/bank refusals, changed debt, waits and receipt-safe completion:
#   make nix-core-equilibrium-bootstrap-test CORE_EQUILIBRIUM_TEST_FILES=test/net-household-resume.webevm.test.js
# Reserve-safe saving/top-ups, basket redemption, discounted retirement and
# their lost/unknown/refused outcomes (shared test/fixtures/household-surplus.json):
#   make nix-core-equilibrium-bootstrap-test CORE_EQUILIBRIUM_TEST_FILES=test/net-household-surplus.webevm.test.js
# The BUCK working balance in its own custody, tended after each payday
# (shared test/fixtures/household-wallet.json):
#   make nix-core-equilibrium-bootstrap-test CORE_EQUILIBRIUM_TEST_FILES=test/net-household-wallet.webevm.test.js
CORE_EQUILIBRIUM_TEST_ARGS ?=
CORE_EQUILIBRIUM_TEST_FILES ?= test/net-equilibrium-bootstrap.webevm.test.js test/net-equilibrium-arb.webevm.test.js test/net-household-programme.webevm.test.js test/net-household-resume.webevm.test.js test/net-household-surplus.webevm.test.js test/net-household-wallet.webevm.test.js test/net-household-invest.webevm.test.js test/net-household-exit.webevm.test.js
# Fast policy/quote/calendar boundary checks; no EVM or contract compilation.
#   make nix-core-equilibrium-policy-test
core-equilibrium-policy-test: core-build-wasm
	cd core/js && node --test test/net-market-quote.test.js test/household-policy.test.js test/household-calendar.test.js \
		test/household-opening-members.test.js test/operating-economy.test.js test/dashboard-series.test.js

core-equilibrium-bootstrap-test: sim-build core-equilibrium-policy-test
	node core/js/bin/bundle-artifacts.mjs
	cd core/js && node --test $(CORE_EQUILIBRIUM_TEST_ARGS) $(CORE_EQUILIBRIUM_TEST_FILES)

# Both EXISTING builders, not the household loop or a five-year campaign.
# The Python path also configures the separate canonical desk.
economy-bootstrap-test: sim-build core-build-py core-equilibrium-bootstrap-test
	python -m pytest alberta_buck/test/test_net_economy_bootstrap.py -q

# Reuse those builders and the EXISTING loop/report writer. The integration
# test shortens only its local PDF threshold: no five-year policy evidence.
# Exact receipt marks run in Python/Anvil and JS/webevm, including one-unit
# double-rounding counterexamples. Household portfolios use actual cash,
# principal, insurer pools and all custody assets at one block. Full normal
# household actions remain gated; the interactive driver cannot mark an
# unimplemented decision loop complete just because its books are readable.
# Primary proxy markets use real Permit2, net-output guards, positive sale
# bounds and authenticated separate USDC payments, not implicit debt burns.
# Funded household refinancing uses shared interruption vectors and exact
# transition histories and dated recurring cash flows (README-households.org).
# Automatic economic scheduling, savings/paydown, exits and restoration
# remain migration gates; reserve acquisition already has actual coverage.
# Pytest owns build/test/economy-accounting: each run replaces that scratch
# directory and leaves the latest canonical.json/PDF there for inspection.
#   make nix-venv-economy-accounting-test
economy-accounting-test: economy-bootstrap-test
	mkdir -p build/test
	python -m pytest alberta_buck/test/test_community_parity.py alberta_buck/test/test_business_settlements.py \
		alberta_buck/test/test_operating_economy.py core/python/tests/test_net_market_quote.py alberta_buck/test/test_household_policy.py alberta_buck/test/test_household_calendar.py alberta_buck/test/test_net_basket_mark.py alberta_buck/test/test_net_household_setup.py alberta_buck/test/test_net_household_invest.py alberta_buck/test/test_net_household_exit.py alberta_buck/test/test_net_economy_report.py alberta_buck/test/test_sim_report.py alberta_buck/test/test_runrecord.py alberta_buck/test/test_dashboard_live.py --basetemp=build/test/economy-accounting -q
	cd core/js && node --test test/net-basket-mark.webevm.test.js

# Each published crate carries its OWN copy of the vectors it replays:
# `cargo package` includes only files under the crate directory, so a crate
# whose tests reached ../../../test/vectors would ship a suite that cannot
# run for anyone downstream (alberta-buck-deployment.org, P0/4).  -sync
# refreshes the copies after regenerating the canonical files; -check fails
# on drift and gates core-test-rust, so a stale copy cannot ship.
core-vectors-sync:
	cp test/vectors/math-vectors.json            core/rust/buck-math/tests/vectors/
	cp test/vectors/net-math-vectors.json        core/rust/buck-math/tests/vectors/
	cp test/vectors/identity.json                core/rust/buck-identity/tests/vectors/
	cp core/vectors/identity-kernel-vectors.json core/rust/buck-identity/tests/vectors/
	cp core/vectors/registry-kernel-vectors.json core/rust/buck-registry/tests/vectors/
	cp core/vectors/wallet-kernel-vectors.json   core/rust/buck-wallet/tests/vectors/

core-vectors-check:
	@cmp test/vectors/math-vectors.json            core/rust/buck-math/tests/vectors/math-vectors.json
	@cmp test/vectors/net-math-vectors.json        core/rust/buck-math/tests/vectors/net-math-vectors.json
	@cmp test/vectors/identity.json                core/rust/buck-identity/tests/vectors/identity.json
	@cmp core/vectors/identity-kernel-vectors.json core/rust/buck-identity/tests/vectors/identity-kernel-vectors.json
	@cmp core/vectors/registry-kernel-vectors.json core/rust/buck-registry/tests/vectors/registry-kernel-vectors.json
	@cmp core/vectors/wallet-kernel-vectors.json   core/rust/buck-wallet/tests/vectors/wallet-kernel-vectors.json
	@echo "vendored crate vectors match the canonical files"

# Poseidon round constants and MDS matrices, DERIVED from the Poseidon
# specification's Grain LFSR rather than copied from circomlib -- see NOTICE
# and the generator's docstring.  The output is byte-identical to circomlib's
# file, which -check proves whenever node_modules/circomlibjs is installed.
POSEIDON_GEN	= core/rust/buck-identity/constants/generate.py
CIRCOMLIB_JSON	= node_modules/circomlibjs/src/poseidon_constants.json

poseidon-constants:
	python3 $(POSEIDON_GEN) --write

poseidon-constants-check:
	python3 $(POSEIDON_GEN) --check $(if $(wildcard $(CIRCOMLIB_JSON)),--check-against $(CIRCOMLIB_JSON))

# ── Published contract artifacts (alberta-buck-contracts) ────────────
#
# The reproducible build behind the published package.  [profile.default]
# in foundry.toml pins the compiler; builds use out/. scripts/contracts-dist.py
# emits an explicit allowlist to core/contracts/ and its Python package copy.
# --check validates the built artifacts' compiler and code sizes; it does not
# yet compare existing emitted package files against the build. Re-emit after
# contract changes. See README-build.org and the current release review.
#
#   make contracts-dist          # build + emit both package bundles
#   make contracts-dist-check    # validate the built artifact set
#
# The Uniswap implementations are deliberately absent: they are BUSL-1.1 /
# GPL-2.0 / GPL-3.0 and consumers take them from Uniswap's own packages.
.PHONY: contracts-dist contracts-dist-build contracts-dist-check

contracts-dist-build:
	forge build --skip test --skip script $(FORGE_SKIP_GENERATED)

contracts-dist:		contracts-dist-build
	python3 scripts/contracts-dist.py --emit
	@echo "  npm:  core/contracts   pypi: core/contracts/python"

contracts-dist-check:	contracts-dist-build
	python3 scripts/contracts-dist.py --check

# One storage layout for the basket shell and every facet it delegatecalls, and the shells' layouts
# pinned in scripts/storage-layout.json (a change to them must be deliberate: storage-layout-update).
.PHONY: storage-layout-check storage-layout-update
storage-layout-check:	contracts-dist-build
	python3 scripts/storage-layout.py --check
storage-layout-update:	contracts-dist-build
	python3 scripts/storage-layout.py --update

core-js-deps:
	@test ! -L core/js/node_modules || { echo 'core/js/node_modules is a symlink; remove the symlink itself before installing dependencies'; exit 1; }
	cd core/js && npm ci

# npm workspaces link the kernel to ../kernel.  Sharing an entire
# node_modules directory with another worktree silently redirects that link
# to the other worktree, so its wasm may be missing or stale for this build.
core-js-check-worktree:
	@node -e 'const fs = require("fs"); try { if (fs.realpathSync("core/js/node_modules/alberta-buck-kernel") !== fs.realpathSync("core/js/kernel")) process.exit(1); } catch (_) { process.exit(1); }' || { \
	  echo 'core/js kernel is missing or belongs to another worktree; install core/js dependencies in this worktree (see README-build.org)'; exit 1; }

# Bundle the forge artifacts the JS platform needs into one importable
# module (core/js/artifacts/bundle.mjs) -- the browser cannot read out/.
core-js-artifacts: sim-build
	node core/js/bin/bundle-artifacts.mjs

# The Python kernel bindings: PyO3 cdylibs built with plain cargo (the
# .cargo/config.toml link flags stand in for maturin) and placed inside
# the buck_core package -- import buck_core.buck_math /
# buck_core.buck_identity / buck_core.buck_wallet / buck_core.buck_registry.
# The identity dylib defines THREE #[pymodule] entry points; copying the
# one artifact under each module filename gives three imports from one
# compiled kernel (Python calls the PyInit_<basename> matching the file).
# rm before cp: overwriting a .so in place keeps its inode, and macOS
# caches code signatures by inode -- a stale cache SIGKILLs (Killed: 9)
# the next import.  A fresh inode per copy sidesteps it.
core-build-py:
	python3 scripts/stage-kernel.py --dev

# The JS kernel bindings: wasm-pack (npm devDependency of core/js) emits
# nodejs-target packages into core/js/kernel/node/ (flat: buck_math.* and
# buck_identity.* coexist).  buck_math: BigInt ABI.  buck_identity: 0x-hex
# ABI wrapped by core/js/src/identity.js into the BigInt-native API.
#
# core/js/kernel IS the published npm package alberta-buck-kernel: node/ is
# its CommonJS half, web/ (core-build-wasm-web) its ES-module half, selected
# by the exports map in core/js/kernel/package.json.  wasm-pack drops its own
# package.json into each out-dir naming whichever crate built last; we
# overwrite both with the one field that must be right -- the module type
# governing how Node parses the .js files in that directory.
core-build-wasm: core-js-check-worktree
	@test -x core/js/node_modules/.bin/wasm-pack || { echo "wasm-pack missing; run: make nix-core-js-deps"; exit 1; }
	cd core/rust/bindings/js && ../../../js/node_modules/.bin/wasm-pack \
		build --release --target nodejs \
		--out-dir ../../../js/kernel/node --out-name buck_math
	cd core/rust/bindings/js-identity && ../../../js/node_modules/.bin/wasm-pack \
		build --release --target nodejs \
		--out-dir ../../../js/kernel/node --out-name buck_identity
	@# wasm-pack writes a .gitignore of "*" into its out-dir; npm honours
	@# it even against the files allowlist, which would publish a package
	@# with no wasm in it at all.  Drop it.
	rm -f core/js/kernel/node/.gitignore
	echo '{ "type": "commonjs" }' > core/js/kernel/node/package.json

# Browser (web-target) builds of BOTH kernels + the demo pages.  Serve
# the demos (ES modules need http, not file://):
#   make nix-core-demo-identity     # Phase 3: in-browser proof ceremony
#   make nix-core-demo-buckworld    # Phase 4: the interactive buckworld
#   python3 -m http.server -d core/js/demo 8000
#   open http://localhost:8000/identity-proofs.html   (or buckworld.html)
core-build-wasm-web: core-js-check-worktree
	@test -x core/js/node_modules/.bin/wasm-pack || { echo "wasm-pack missing; run: make nix-core-js-deps"; exit 1; }
	cd core/rust/bindings/js-identity && ../../../js/node_modules/.bin/wasm-pack \
		build --release --target web \
		--out-dir ../../../js/kernel/web --out-name buck_identity
	cd core/rust/bindings/js && ../../../js/node_modules/.bin/wasm-pack \
		build --release --target web \
		--out-dir ../../../js/kernel/web --out-name buck_math
	rm -f core/js/kernel/web/.gitignore
	echo '{ "type": "module" }' > core/js/kernel/web/package.json
	@# The demo pages fetch the web build from their own directory over
	@# http; they are static HTML with no bundler to resolve a package
	@# name, so they get a copy rather than a resolution.
	mkdir -p core/js/demo/wasm-web
	cp core/js/kernel/web/buck_*.js core/js/kernel/web/buck_*.wasm \
	   core/js/kernel/web/buck_*.d.ts core/js/demo/wasm-web/

core-demo-identity:	core-build-wasm-web
	@echo "demo ready: python3 -m http.server -d core/js/demo 8000"
	@echo "       then open http://localhost:8000/identity-proofs.html"

# The interactive buckworld page: bundle the controller + platform +
# viem/webevm into demo/app.js (the wasm binaries, revm's engine among them,
# stay separate files the page fetches from wasm-web/).  Browser shims: the
# npm `buffer` polyfill, and an empty `fs` for any node-only path the
# browser never takes.
core-demo-buckworld:	core-build-wasm-web core-js-artifacts
	cd core/js && npx esbuild demo/src/main.js --bundle --format=esm \
		--platform=browser --outfile=demo/app.js \
		--alias:buffer=buffer \
		--alias:fs=./demo/src/shims/fs-empty.js \
		--log-limit=8
	cp core/js/node_modules/revm-wasm/wasm/revm.wasm core/js/demo/wasm-web/
	@echo "demo ready: python3 -m http.server -d core/js/demo 8000"
	@echo "       then open http://localhost:8000/buckworld.html"

# The equilibrium page: the two-agent BUCK-K loop with live charts and
# dynamic add-saver/add-debtor controls (demo/eqapp.js).
core-demo-eqworld:	core-build-wasm-web core-js-artifacts
	cd core/js && npx esbuild demo/src/eqmain.js --bundle --format=esm \
		--platform=browser --outfile=demo/eqapp.js \
		--alias:buffer=buffer \
		--alias:fs=./demo/src/shims/fs-empty.js \
		--log-limit=8
	cp core/js/node_modules/revm-wasm/wasm/revm.wasm core/js/demo/wasm-web/
	@echo "demo ready: make nix-core-demo-eqworld-serve EQWORLD_PORT=8983"

EQWORLD_PORT ?= 8983
.PHONY: core-demo-eqworld-serve core-eqsim
core-demo-eqworld-serve: core-demo-eqworld
	python3 -m http.server --bind 127.0.0.1 --directory core/js/demo $(EQWORLD_PORT)

# Small JS contract/household demonstration, not a five-year acceptance campaign.
# SVG charts and operation journal are under build/sim/. The shared household
# supplies its own income; --payment is monthly net income, --policy selects surplus use.
JS_EQ_ARGS ?= --days 14 --policy adaptive
core-eqsim: sim-build core-build-wasm
	mkdir -p build/sim
	cd core/js && node bin/eqsim.mjs $(JS_EQ_ARGS) \
		--plot ../../build/sim/js-eqsim.svg --journal ../../build/sim/js-eqsim.jsonl

# The sandbox (core/js/sandbox): one static page running a whole simulated
# BUCK world in the visitor's tab -- issuer, wallets, credit, market,
# observer (doc/review/sandbox-plan.org).  The build bundles the page with
# viem and webevm (the demos' browser shims) beside the web wasm, revm's
# among them, and the contract bundle; dist/ is plain static files, served over http:
#
#   make nix-sandbox          # build, then serve http://localhost:8000/
#
# The Savings tab watches worlds on a sim server: SANDBOX_SIM_SERVER=wss://...
# names one for a static deployment (written to dist/sim-server.json); the
# sim server itself serves the page with its own (make nix-venv-sim-savings).
#
# The sandbox bundles the experimental linked BuckNet stack as well as the
# legacy stack. Until a compatible artifact package is published, sim-build
# builds the checkout's contracts first. Uniswap's artifacts come from npm;
# the Universal Router and Permit2 use the checked-in vendored builds. The
# first build also installs npm dependencies and builds the identity wasm.
SANDBOX_DIST = core/js/sandbox/dist
SANDBOX_ADAPTER = out/UniswapV3BindingAdapter.sol/UniswapV3BindingAdapter.json
.PHONY: sandbox sandbox-build sandbox-deps sandbox-artifacts sandbox-screenshots
sandbox-deps:
	@test -d core/js/node_modules || $(MAKE) core-js-deps
	@$(MAKE) --no-print-directory core-js-check-worktree
	@test -d node_modules/@uniswap/v3-core || npm ci --no-audit --no-fund --loglevel=error

$(SANDBOX_ADAPTER):
	forge build src/adapters/UniswapV3BindingAdapter.sol $(FORGE_OPTS)

sandbox-artifacts:	sandbox-deps sim-build $(SANDBOX_ADAPTER)
	@test -f out/UniswapV3Factory.sol/UniswapV3Factory.json || node scripts/stage-uniswap.mjs
	node core/js/bin/bundle-artifacts.mjs sandbox
	node core/js/bin/bundle-artifacts.mjs
	@# The economy's TOKENs and price paths for the Savings tab's world (standard library only).
	PYTHONPATH=$(CURDIR) python3 -m alberta_buck.sim.savings_prices --out core/js/artifacts/savings-prices.json

sandbox-build:	sandbox-artifacts core-build-wasm-web
	cd core/js && npx esbuild sandbox/src/main.js --bundle --format=esm --minify \
		--platform=browser --outfile=sandbox/dist/app.js \
		--metafile=artifacts/sandbox-meta.json \
		--alias:buffer=buffer \
		--alias:fs=./demo/src/shims/fs-empty.js \
		--log-limit=8
	@# The Savings tab's world, in a Web Worker beside the page (sandbox/src/savings/world-worker.js).
	cd core/js && npx esbuild sandbox/src/savings/world-worker.js --bundle --format=esm --minify \
		--platform=browser --outfile=sandbox/dist/savings-world.js \
		--metafile=artifacts/savings-world-meta.json \
		--alias:buffer=buffer \
		--alias:fs=./demo/src/shims/fs-empty.js \
		--log-limit=8
	@# The farm page: plain arithmetic, no chain (sandbox/src/farm/).
	cd core/js && npx esbuild sandbox/src/farm/main.js --bundle --format=esm --minify \
		--platform=browser --outfile=sandbox/dist/farm.js --log-limit=8
	mkdir -p $(SANDBOX_DIST)/wasm
	cp core/js/sandbox/index.html core/js/sandbox/farm.html core/js/sandbox/styles.css $(SANDBOX_DIST)/
	cp core/js/kernel/web/buck_identity_bg.wasm $(SANDBOX_DIST)/wasm/
	cp core/js/node_modules/revm-wasm/wasm/revm.wasm $(SANDBOX_DIST)/wasm/
	printf '{"server": %s}\n' '$(if $(SANDBOX_SIM_SERVER),"$(SANDBOX_SIM_SERVER)",null)' \
		> $(SANDBOX_DIST)/sim-server.json
	python3 scripts/third_party_notices.py sandbox core/js/artifacts/sandbox-meta.json \
		> $(SANDBOX_DIST)/THIRD-PARTY-NOTICES.txt

SAVINGS_PARITY_ARGS ?=
.PHONY: savings-parity
savings-parity: sim-build core-build-py core-build-wasm
	$(MAKE) core-js-check-worktree
	python -m alberta_buck.sim.savings_parity $(SAVINGS_PARITY_ARGS)

SIM_WORKBENCH_ARGS ?= --list
.PHONY: sim-workbench
sim-workbench: sim-build core-build-py core-build-wasm
	$(MAKE) core-js-check-worktree
	python -m alberta_buck.sim.workbench $(SIM_WORKBENCH_ARGS)

# Browser-only canonical Buck acceptance. The browser check owns its temporary
# static server; the Python savings backend and five-year economy are separate.
.PHONY: wallet-sandbox-test
wallet-sandbox-test: sandbox-build
	cd core/js && node --test test/sandbox.app.webevm.test.js test/sandbox.browser.test.js \
		test/savings-world.webevm.test.js test/savings-local.browser.test.js

# ── Licences and third-party notices in what we publish ───────────────
#
# Every published package carries its own licence text, a copy of LICENSE
# (GPL-3.0) or core/LICENSE (CAL-1.0) beside its manifest, where npm, cargo
# and setuptools each pick it up.  The packages that build third-party code
# into themselves -- the kernels (Rust crates) and the contracts bundle (what
# solc compiles in) -- also carry a THIRD-PARTY-NOTICES.txt, generated from
# Cargo.lock, lib/ and node_modules by scripts/third_party_notices.py; the
# sandbox's is generated into its dist/ at every build (sandbox-build).  All
# of these are committed; regenerate after a dependency changes, and the
# check fails while any is stale.
#
#   make nix-third-party-notices
#   make nix-third-party-notices-check
GPL_PACKAGES = core/contracts core/contracts/python
CAL_PACKAGES = core/js core/js/kernel core/python core/python-kernel \
	       core/rust/buck-math core/rust/buck-identity core/rust/buck-registry core/rust/buck-wallet
NOTICES = core/js/kernel:kernel-wasm core/python-kernel:kernel-native \
	  core/contracts:contracts core/contracts/python:contracts

.PHONY: third-party-notices third-party-notices-check
third-party-notices:
	for d in $(GPL_PACKAGES); do cp LICENSE $$d/LICENSE; done
	for d in $(CAL_PACKAGES); do cp core/LICENSE $$d/LICENSE; done
	for n in $(NOTICES); do \
	  python3 scripts/third_party_notices.py $${n#*:} > $${n%%:*}/THIRD-PARTY-NOTICES.txt || exit 1; \
	done

third-party-notices-check:
	@for d in $(GPL_PACKAGES); do cmp -s LICENSE $$d/LICENSE || { echo "$$d/LICENSE is stale"; exit 1; }; done
	@for d in $(CAL_PACKAGES); do cmp -s core/LICENSE $$d/LICENSE || { echo "$$d/LICENSE is stale"; exit 1; }; done
	@for n in $(NOTICES); do \
	  python3 scripts/third_party_notices.py $${n#*:} | cmp -s - $${n%%:*}/THIRD-PARTY-NOTICES.txt \
	    || { echo "$${n%%:*}/THIRD-PARTY-NOTICES.txt is stale: make nix-third-party-notices"; exit 1; }; \
	done
	@echo "licence texts and third-party notices are current"

SANDBOX_HOST ?= 127.0.0.1
SANDBOX_PORT ?= 8000
sandbox:	sandbox-build
	@echo "sandbox: listening on $(SANDBOX_HOST), port $(SANDBOX_PORT) (Ctrl-C stops it)"
	python3 -m http.server -d $(SANDBOX_DIST) --bind "$(SANDBOX_HOST)" $(SANDBOX_PORT)

# The sandbox with the Savings tab's world in the tab (no sim server: a Web Worker on webevm), built
# and served on all IPv4 interfaces by default. Use loopback for a private preview.
#   make nix-sandbox-local
#   make nix-sandbox-local SANDBOX_LOCAL_HOST=127.0.0.1 SANDBOX_LOCAL_PORT=9000
SANDBOX_LOCAL_HOST ?= 0.0.0.0
SANDBOX_LOCAL_PORT ?= 8988
.PHONY: sandbox-local
sandbox-local:	sandbox-build
	@echo "Savings sandbox: listening on $(SANDBOX_LOCAL_HOST), port $(SANDBOX_LOCAL_PORT) (Ctrl-C stops it)"
	@echo 'Open /?tab=savings&sim=local on the serving host.'
	python3 -m http.server -d $(SANDBOX_DIST) --bind "$(SANDBOX_LOCAL_HOST)" $(SANDBOX_LOCAL_PORT)

# The HOSTED savings sandbox (https://savings-sandbox.albertabuck.ca/), served
# from its OWN worktree on the savings-sandbox branch, so work in any other
# checkout never changes the live site: a systemd USER unit
# (scripts/savings-sandbox.service) runs make nix-venv-sim-savings-serve there,
# on 127.0.0.1:8797, the tunnel's origin; it builds nothing (a service's bare
# environment can put another toolchain first) -- the deploy builds.  The worktree builds its own venv; the
# untracked inputs a fresh checkout lacks -- lib/, the generated price
# windows, the identity cache -- are copied in from this one (lib/ only
# when absent: rm -rf it there to refresh).  Run these from this checkout,
# as plain make (they call nix themselves):
#
#   git worktree add -b savings-sandbox $(SAVINGS_WT) HEAD      # once
#   sudo loginctl enable-linger $USER     # once: the unit runs with nobody logged in
#   make savings-sandbox-install          # once: the unit, enabled
#   make savings-sandbox-deploy SAVINGS_REF=master   # each release: ff, build, restart
#
# NB: `git worktree remove --force` deletes the worktree's untracked builds.
SAVINGS_WT   ?= $(abspath $(CURDIR)/../alberta-buck-savings-sandbox)
SAVINGS_REF  ?= master
SAVINGS_UNIT  = $(HOME)/.config/systemd/user/savings-sandbox.service

.PHONY: savings-sandbox-seed savings-sandbox-install savings-sandbox-deploy savings-sandbox-status
savings-sandbox-seed:
	@test -d $(SAVINGS_WT)/.git -o -f $(SAVINGS_WT)/.git \
		|| { echo "no worktree at $(SAVINGS_WT): git worktree add -b savings-sandbox $(SAVINGS_WT) HEAD"; exit 1; }
	test -d $(SAVINGS_WT)/lib/forge-std || { cp -a lib/. $(SAVINGS_WT)/lib/ && rm -f $(SAVINGS_WT)/lib/circom-lib/.git; }
	cp -p alberta_buck/sim/prices/hist-*-*d.csv alberta_buck/sim/prices/hist-manifest-*.json \
		$(SAVINGS_WT)/alberta_buck/sim/prices/
	-cp -p alberta_buck/sim/prices/rev-*-*d.csv $(SAVINGS_WT)/alberta_buck/sim/prices/ 2>/dev/null
	mkdir -p $(SAVINGS_WT)/test/vectors
	cp -p test/vectors/identity-cache.json $(SAVINGS_WT)/test/vectors/

savings-sandbox-install:
	mkdir -p $(dir $(SAVINGS_UNIT))
	sed 's|@WORKTREE@|$(SAVINGS_WT)|g' scripts/savings-sandbox.service > $(SAVINGS_UNIT)
	systemctl --user daemon-reload
	systemctl --user enable savings-sandbox
	@loginctl show-user $$USER -p Linger | grep -q yes \
		|| echo "NB: lingering is off -- sudo loginctl enable-linger $$USER, or the unit stops at logout"

savings-sandbox-deploy:	savings-sandbox-seed
	git -C $(SAVINGS_WT) merge --ff-only $(SAVINGS_REF)
	$(MAKE) -C $(SAVINGS_WT) nix-venv-sim-build nix-sandbox-build
	systemctl --user restart savings-sandbox
	@echo "deployed $$(git -C $(SAVINGS_WT) log --oneline -1); journalctl --user -u savings-sandbox -f"

savings-sandbox-status:
	@git -C $(SAVINGS_WT) log --oneline -1
	@systemctl --user --no-pager status savings-sandbox | head -5
	@curl -s -m 10 http://127.0.0.1:8797/sim-server.json; echo

# The Savings tab against a real sim server (core/js/test/savings.browser.test.js):
# the page built, a server on a spare port serving it and the savings world,
# the browser test, the server stopped.  Minutes: a world builds in about a
# minute and runs a simulated day in 10-60 s.
#
#   make nix-venv-sandbox-savings-test
#   make nix-venv-sandbox-savings-test SAVINGS_TEST_BASKET=equity-machine   # on the basket machine
SAVINGS_TEST_PORT ?= 8987
SAVINGS_TEST_BASKET ?=
.PHONY: sandbox-savings-test
sandbox-savings-test:	sim-build sandbox-build
	@set -e; python -m alberta_buck.sim.server --experiment alberta_buck/sim/experiments/economy.toml \
		--set scenario.agents.ShockAgent=1 \
		$(if $(SAVINGS_TEST_BASKET),--basket $(SAVINGS_TEST_BASKET)) \
		--port $(SAVINGS_TEST_PORT) --public --max-sessions 2 --static $(SANDBOX_DIST) & pid=$$!; \
	trap 'kill $$pid 2>/dev/null || true' EXIT; ready=; \
	for i in $$(seq 60); do \
	  kill -0 $$pid 2>/dev/null || { wait $$pid; exit 1; }; \
	  if curl -sf http://127.0.0.1:$(SAVINGS_TEST_PORT)/sim-server.json >/dev/null; then ready=1; break; fi; sleep 1; \
	done; test "$$ready" = 1; \
	cd core/js && SAVINGS_PAGE=http://127.0.0.1:$(SAVINGS_TEST_PORT)/ node --test test/savings.browser.test.js

# The screenshots in doc/SANDBOX.org: a scripted story in headless Chromium
# (the flake's), each tool captured into images/sandbox/.
sandbox-screenshots:	sandbox-build
	node core/js/sandbox/bin/screenshots.mjs images/sandbox

# Stage the compiled kernels into the alberta-buck-kernel package.  The
# identity, wallet and registry kernels are ONE cdylib with three
# #[pymodule] entry points -- byte-identical files today -- so it ships once
# as _kernel.abi3.so and each module loads it under its own name.  4.9 MB of
# wheel becomes 1.9 MB.
.PHONY: core-kernel-dist
core-kernel-dist:
	python3 scripts/stage-kernel.py

core-build:	core-build-py core-build-wasm

core-test-py:
	python -m pytest core/python/tests -q

# The current JS tests; JS_TEST_ARGS='test/legacy/*.test.js' runs the retiring ones.
JS_TEST_ARGS	?= 'test/*.test.js'
core-test-js: core-js-check-worktree
	@test -d core/js/node_modules || { echo "core/js deps missing; run: make nix-core-js-deps"; exit 1; }
	cd core/js && node --test $(JS_TEST_ARGS)

.PHONY: js-deps
js-deps:
	npm ci --no-audit --no-fund
	$(MAKE) core-js-deps

core-test-rust:	core-vectors-check poseidon-constants-check
	cd core/rust && cargo test --quiet

core-test:	core-test-py core-test-js core-test-rust


# ── Dependencies ─────────────────────────────────────────────────────

# Dependencies are PINNED to exact tags.  An unpinned `forge install`
# fetches whatever HEAD is that day, and these libraries are compiled INTO
# our contracts -- so the published bytecode would change underneath us with
# no commit to show for it (alberta-buck-deployment.org, P2.5).  Bumping a
# pin is deliberate: rebuild, re-run contracts-dist-check, new version.
# These four are the only Solidity dependencies src/ and test/ actually
# import -- v3-core for its interfaces, chainlink for AggregatorV3Interface,
# OpenZeppelin for the token bases, forge-std for the harness.  The Uniswap
# IMPLEMENTATIONS are no longer dependencies at all: their compiled
# artifacts come from Uniswap's npm packages (scripts/stage-uniswap.mjs).
#
# Tags are exact and are the GIT tag, which for these repositories is NOT
# the npm version -- Uniswap v3-core publishes npm 1.0.1 from a repository
# whose latest tag is v1.0.0, and chainlink tags without a leading "v".
# Guessing from package.json is how CI first failed here.
install:
	forge install OpenZeppelin/openzeppelin-contracts@v5.6.1 --no-git
	forge install smartcontractkit/chainlink-brownie-contracts@1.3.0 --no-git
	forge install Uniswap/v3-core@v1.0.0 --no-git
	forge install foundry-rs/forge-std@v1.16.1 --no-git

# Additionally required by the Python routing sim, which builds the
# Universal Router as its own sub-project for its artifact.
install-sim:	install
	forge install Uniswap/universal-router@v1.6.0 --no-git

update:
	forge update


# ── Cleanup ──────────────────────────────────────────────────────────

clean:
	forge clean
	rm -rf cache out broadcast


#
# venv:		Create a Virtual Env containing the repo, installed editable
#
# The venv is updated in place when Python, this checkout or its package
# metadata changes. Broken Nix interpreter links are repaired before use.
# Wrappers are non-interactive: no .bashrc side effects, and make arguments
# and jobserver settings survive through $(MAKE). VENV=... selects another path.
#
.PHONY: venv venv-setup
venv-setup:
	$(PYTHON) scripts/ensure-venv.py "$(VENV)"

venv:			venv-setup
	@echo; echo "*** Activating $(VENV) VirtualEnv for Interactive $(SHELL)"
	@bash --init-file "$(VENV)/bin/activate" -i

venv-%:			venv-setup
	+@set -e; source "$(VENV)/bin/activate"; \
	  export PYTHONPATH="$(CURDIR):$(CURDIR)/core/python:$(CURDIR)/core/contracts/python$${PYTHONPATH:+:$$PYTHONPATH}"; \
	  export ALBERTA_BUCK_REPO="$(CURDIR)"; $(MAKE) $*

# The three local distributions install editable in ONE resolver pass: at a
# version not yet on PyPI (a minor bump in flight), the root's pin on core and
# core's pin on contracts can only be met by the checkout's own copies.
venv-activate: venv-setup
	@printf 'To activate in the current shell: source "%s/bin/activate"\n' "$(VENV)"



#
# nix-...:
#
# Use a Nix flake environment to execute the make target, eg.
#
#     nix-venv-activate
#
nix-%:
	@if [ -n "$(TARGET)" ]; then \
		nix develop .#$(TARGET) $(NIX_OPTS) --command $(MAKE) "$*"; \
	else \
		nix develop $(NIX_OPTS) --command $(MAKE) "$*"; \
	fi

#
# Target to allow the printing of 'make' variables, eg:
#
#     make print-PY3
#
print-%:
	@echo $* = "'$($*)'"
	@echo $*\'s origin is $(origin $*)

FORCE:
