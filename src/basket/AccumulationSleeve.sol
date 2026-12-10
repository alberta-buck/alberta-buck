// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ILendingSleeve} from "./ILendingSleeve.sol";

/// @title AccumulationSleeve -- TOKEN a basket buys with its own issue while it is cheap against
///        the others, and sells once its recovery slows.
///
/// @notice The sleeve holds the units. The basket counts them through the lending-sleeve
///         interface: they are valued with its gross and paid out pro rata on exit, and never
///         lent (no market id). Once a day the basket's sleeve module passes each constituent's
///         TWAP price in BUCK, the value of its book holding and the basket's credit headroom;
///         `plan` updates the signals and returns the units to hold.
///
///         Signals, per constituent, in natural-log units (1e18):
///           x      ln price less the weight-averaged ln price of all constituents
///           mean   x at the first observation (neutralDays 0), else its EMA over neutralDays
///           gap    x - mean
///           smooth, vel, acc: EMAs over spanDays of the gap, of smooth's daily change and of
///                  vel's daily change
///         A constituent is bought while gap < -entry (and, with `turn`, acc > 0): the sleeve
///         holds at least size x its book value x (e^-gap - 1), in units. It keeps them until
///         the release rule fires, then sells them all. The sleeve's value is held within
///         credit x the headroom the module reports; purchases are scaled down, holdings are
///         never forced out.
contract AccumulationSleeve is ILendingSleeve {
    using SafeERC20 for IERC20;

    uint8 public constant RELEASE_NEUTRAL = 0;    // gap >= 0
    uint8 public constant RELEASE_SLOWING = 1;    // gap >= 0 and acc < 0
    uint8 public constant RELEASE_OVERSHOOT = 2;  // gap >= band and acc < 0
    uint8 public constant RELEASE_TRAIL = 3;      // gap has reached 0 and fallen band from its peak
    uint8 public constant RELEASE_GRADUAL = 4;    // hold size x the current deficit
    uint8 public constant RELEASE_NEVER = 5;
    uint8 public constant FLAT = 0;
    uint8 public constant LONG = 1;
    uint8 public constant RELEASING = 2;
    int256 private constant ONE = 1e18;
    int256 private constant LN2 = 693147180559945309;

    struct Params {
        uint32 neutralDays;  // 0: the first observation; else the EMA span of the mean
        uint32 spanDays;     // EMA span of the smoothed gap, velocity and acceleration
        uint32 warmupDays;   // observations before the first trade
        uint8 release;
        bool turn;           // buy only while the decline is slowing
        uint64 entry;        // 1e18
        uint64 band;         // 1e18
        uint128 size;        // 1e18 multiple of the deficit
        uint64 credit;       // 1e18 share of the headroom
    }

    struct Signal {
        int256 mean;
        int256 smooth;
        int256 vel;
        int256 acc;
        int256 gap;
        int256 peak;
        uint8 state;
    }

    address public immutable basket;
    address public immutable governance;
    Params public params;
    address[] public tokens;
    uint256[] public scales;
    uint256[] public weights;
    Signal[] public signals;
    uint256[] public lastPrice;
    uint256[] private _planned;
    mapping(address => uint256) public units;
    mapping(address => uint256) private _slot;  // index + 1
    uint64 public lastDay;
    uint64 public observed;
    bool public seeded;

    event Planned(uint64 indexed day, int256[] gaps, int256[] accs, uint256[] targets);
    event ParamsSet(Params params);

    error NotBasket();
    error NotGovernance();
    error UnknownToken();
    error BadParams();

    modifier onlyBasket() {
        if (msg.sender != basket) revert NotBasket();
        _;
    }

    constructor(address basket_, address governance_, address[] memory tokens_, uint8[] memory decimals_,
                uint256[] memory weights_, Params memory params_) {
        if (tokens_.length == 0 || tokens_.length != decimals_.length || tokens_.length != weights_.length)
            revert BadParams();
        basket = basket_;
        governance = governance_;
        for (uint256 i; i < tokens_.length; ++i) {
            tokens.push(tokens_[i]);
            scales.push(10 ** decimals_[i]);
            weights.push(weights_[i]);
            signals.push();
            lastPrice.push(0);
            _slot[tokens_[i]] = i + 1;
        }
        _setParams(params_);
    }

    function setParams(Params calldata p) external {
        if (msg.sender != governance) revert NotGovernance();
        _setParams(p);
    }

    function _setParams(Params memory p) private {
        if (p.spanDays == 0 || p.release > RELEASE_NEVER || p.credit > uint256(ONE)) revert BadParams();
        params = p;
        emit ParamsSet(p);
    }

    /// @notice Start the means from history before the first observation, in the units of x
    ///         (natural log, relative to the weight-averaged log price), so the first gaps are
    ///         measured against them and trading need not wait for the means to form.
    function seed(int256[] calldata means) external {
        if (msg.sender != governance) revert NotGovernance();
        if (observed != 0 || means.length != tokens.length) revert BadParams();
        for (uint256 i; i < means.length; ++i) signals[i].mean = means[i];
        seeded = true;
    }

    function count() external view returns (uint256) { return tokens.length; }

    /// @notice Today's plan: the units to hold, which the basket works toward a swap at a time.
    function planned() external view returns (uint256[] memory) { return _planned; }

    /// @notice Whether today's plan is still to be made.
    function due() external view returns (bool) { return block.timestamp / 1 days > lastDay; }

    /// @notice The units held, valued at the last plan's prices.
    function value() public view returns (uint256 v) {
        for (uint256 i; i < tokens.length; ++i) v += units[tokens[i]] * lastPrice[i] / scales[i];
    }

    function valueAt(uint256[] calldata prices) external view returns (uint256 v) {
        for (uint256 i; i < tokens.length; ++i) v += units[tokens[i]] * prices[i] / scales[i];
    }

    /// @notice Update today's signals and return the units to hold.
    /// @param prices each constituent's TWAP price in BUCK per whole TOKEN
    /// @param book   the value of each constituent's holding in the basket's book, in BUCK
    /// @param budget the basket's credit headroom with this sleeve's value counted as unpledged
    /// @param grain the Work Wheel's minimum trade value in BUCK base units
    function plan(uint256[] calldata prices, uint256[] calldata book, uint256 budget, uint256 grain)
        external onlyBasket returns (uint256[] memory target)
    {
        uint256 n = tokens.length;
        if (prices.length != n || book.length != n) revert BadParams();
        target = new uint256[](n);
        for (uint256 i; i < n; ++i) target[i] = units[tokens[i]];
        uint64 day = uint64(block.timestamp / 1 days);
        if (day <= lastDay) return _planned.length == n ? _planned : target;
        lastDay = day;
        observed += 1;
        _observe(prices);
        Params memory p = params;
        if (observed <= p.warmupDays) {
            _planned = target;
            return target;
        }
        int256[] memory gaps = new int256[](n);
        int256[] memory accs = new int256[](n);
        for (uint256 i; i < n; ++i) {
            Signal storage g = signals[i];
            gaps[i] = g.gap;
            accs[i] = g.acc;
            uint256 held = target[i];
            bool economic = Math.mulDiv(held, prices[i], scales[i]) > grain;
            target[i] = _decide(g, p, held, _deficitUnits(p, g.gap, book[i], prices[i], scales[i]), economic);
        }
        _cap(target, prices, p.credit, budget);
        _planned = target;
        emit Planned(day, gaps, accs, target);
    }

    function _observe(uint256[] calldata prices) private {
        uint256 n = tokens.length;
        int256[] memory x = new int256[](n);
        int256 avg;
        uint256 total;
        for (uint256 i; i < n; ++i) {
            x[i] = _ln(prices[i]);
            avg += x[i] * int256(weights[i]);
            total += weights[i];
            lastPrice[i] = prices[i];
        }
        avg /= int256(total);
        Params memory p = params;
        int256 alpha = 2 * ONE / (int256(uint256(p.spanDays)) + 1);
        int256 beta = p.neutralDays == 0 ? int256(0) : 2 * ONE / (int256(uint256(p.neutralDays)) + 1);
        for (uint256 i; i < n; ++i) {
            Signal storage g = signals[i];
            int256 xi = x[i] - avg;
            if (observed == 1 && !seeded) g.mean = xi;
            else g.mean += beta * (xi - g.mean) / ONE;
            int256 gap = xi - g.mean;
            if (observed == 1) g.smooth = gap;  // a seeded gap starts its averages at rest
            int256 step = alpha * (gap - g.smooth) / ONE;
            g.smooth += step;
            int256 change = alpha * (step - g.vel) / ONE;
            g.vel += change;
            g.acc += alpha * (change - g.acc) / ONE;
            g.gap = gap;
        }
    }

    function _deficitUnits(Params memory p, int256 gap, uint256 book, uint256 price, uint256 scale)
        private pure returns (uint256)
    {
        if (gap >= 0 || price == 0) return 0;
        uint256 deficit = Math.mulDiv(book, uint256(_exp(-gap) - ONE), uint256(ONE));
        return Math.mulDiv(Math.mulDiv(deficit, p.size, uint256(ONE)), scale, price);
    }

    function _decide(Signal storage g, Params memory p, uint256 held, uint256 want, bool economic)
        private returns (uint256)
    {
        int256 gap = g.gap;
        bool enter = gap < -int256(uint256(p.entry)) && (!p.turn || g.acc > 0);
        if (p.release == RELEASE_GRADUAL) {
            if (enter || (g.state == LONG && gap < 0)) {
                g.state = LONG;
                return want;
            }
            g.state = FLAT;
            return 0;
        }
        if (g.state == RELEASING) {
            // A shallow pool can defer an economic sale. Only the entire position's TWAP
            // value determines whether the residue may be carried into a fresh entry.
            if (economic) return 0;
            if (held > 0 && !enter) return held;
            g.state = FLAT;
        }
        if (enter) {
            g.state = LONG;
            g.peak = type(int256).min;
            return held > want ? held : want;
        }
        if (g.state != LONG) return 0;
        if (gap >= 0 && gap > g.peak) g.peak = gap;
        bool fire;
        if (p.release == RELEASE_NEUTRAL) fire = gap >= 0;
        else if (p.release == RELEASE_SLOWING) fire = gap >= 0 && g.acc < 0;
        else if (p.release == RELEASE_OVERSHOOT) fire = gap >= int256(uint256(p.band)) && g.acc < 0;
        else if (p.release == RELEASE_TRAIL) fire = g.peak >= 0 && gap <= g.peak - int256(uint256(p.band));
        if (!fire) return held;
        g.state = RELEASING;
        return economic ? 0 : held;
    }

    /// @dev Hold the sleeve within credit x budget: scale every purchase by the room left.
    function _cap(uint256[] memory target, uint256[] calldata prices, uint256 credit, uint256 budget) private view {
        uint256 held;
        uint256 adds;
        uint256 frees;
        for (uint256 i; i < target.length; ++i) {
            uint256 have = units[tokens[i]];
            held += have * prices[i] / scales[i];
            if (target[i] > have) adds += (target[i] - have) * prices[i] / scales[i];
            else frees += (have - target[i]) * prices[i] / scales[i];
        }
        uint256 cap = Math.mulDiv(budget, credit, uint256(ONE)) + frees;
        uint256 room = cap > held ? cap - held : 0;
        if (adds <= room) return;
        for (uint256 i; i < target.length; ++i) {
            uint256 have = units[tokens[i]];
            if (target[i] > have) target[i] = have + Math.mulDiv(target[i] - have, room, adds);
        }
    }

    // --- ILendingSleeve: the basket's view of the units ------------------------------ //

    function supply(address token, uint256 amount) external onlyBasket returns (uint256) {
        if (_slot[token] == 0) revert UnknownToken();
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        units[token] += amount;
        return amount;
    }

    function withdraw(address token, uint256 amount, address to) public onlyBasket returns (uint256) {
        uint256 have = units[token];
        if (amount > have) amount = have;
        units[token] = have - amount;
        if (amount > 0) IERC20(token).safeTransfer(to, amount);
        return amount;
    }

    function withdrawShares(address token, uint256 shares, address to) external returns (uint256) {
        return withdraw(token, shares, to);
    }

    function accrue(address) external {}

    function totalAssets(address token) external view returns (uint256 total, uint256 liquid, uint256 recoverable) {
        total = units[token];
        return (total, total, total);
    }

    function sharesOf(address token) external view returns (uint256) { return units[token]; }

    /// @notice No lending market: the basket's lending adjustment leaves the sleeve alone.
    function marketIdOf(address) external pure returns (bytes32) { return bytes32(0); }

    // --- Fixed-point logarithm and exponential (1e18) ---------------------------------- //

    /// @dev ln of a positive integer, 1e18 fixed point: k ln 2 + 2 atanh((m - 1)/(m + 1)).
    function _ln(uint256 x) internal pure returns (int256) {
        if (x == 0) revert BadParams();
        uint256 k = Math.log2(x);
        uint256 m = Math.mulDiv(x, uint256(ONE), uint256(1) << k);
        int256 z = int256((m - uint256(ONE)) * uint256(ONE) / (m + uint256(ONE)));
        int256 z2 = z * z / ONE;
        int256 term = z;
        int256 sum;
        for (int256 j = 1; term != 0; j += 2) {
            sum += term / j;
            term = term * z2 / ONE;
        }
        return int256(k) * LN2 + 2 * sum;
    }

    /// @dev e^y for 0 <= y <= 20, 1e18 fixed point, by its series.
    function _exp(int256 y) internal pure returns (int256 sum) {
        if (y > 20 * ONE) y = 20 * ONE;
        int256 term = ONE;
        sum = ONE;
        for (int256 j = 1; term != 0; ++j) {
            term = term * y / (j * ONE);
            sum += term;
        }
    }
}
