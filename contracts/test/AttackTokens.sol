// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ICustodian} from "../ICustodian.sol";
import {IEscrowController} from "../ICustodian.sol";

/// @notice ERC-20 that withholds 1% on every transfer, for fee-on-transfer rejection tests.
contract FeeOnTransferToken is ERC20 {
    constructor() ERC20("Fee Token", "FEE") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0) && value > 0) {
            uint256 fee = value / 100;
            if (fee == 0) fee = 1;
            super._update(from, to, value - fee);
            super._update(from, address(0), fee);
            return;
        }
        super._update(from, to, value);
    }
}

/// @notice ERC-20 that reverts transfers to or from blocklisted addresses, mimicking USDC.
contract BlocklistToken is ERC20 {
    mapping(address => bool) public blocked;

    constructor() ERC20("Blocklist USD", "bUSDC") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setBlocked(address account, bool isBlocked) external {
        blocked[account] = isBlocked;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (to != address(0) && (blocked[from] || blocked[to])) revert("BLOCKED");
        super._update(from, to, value);
    }
}

/// @notice Wallet that can be set to revert on ETH received. Used to prove pull-payments
///         cannot be DoS'd by a malicious or incompatible recipient.
contract RevertingReceiver {
    ICustodian public custodian;
    bool public reject = true;

    constructor(ICustodian _custodian) {
        custodian = _custodian;
    }

    function setReject(bool v) external {
        reject = v;
    }

    /// @notice Accept ETH for setup (e.g. so this contract can fund an escrow).
    function seed() external payable {}

    function call(address target, bytes calldata data) external payable returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call{value: msg.value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }

    function withdraw(address token) external {
        custodian.withdraw(token);
    }

    receive() external payable {
        if (reject) revert("NO_ETH");
    }

    fallback() external payable {
        if (reject) revert("NO_ETH");
    }
}

/// @notice Attempts to reenter `withdraw` when credited ETH arrives.
contract ReentrantWithdrawer {
    ICustodian public immutable custodian;
    address public immutable token;
    uint256 public reenterCount;
    bool public attack;

    constructor(ICustodian _custodian, address _token) {
        custodian = _custodian;
        token = _token;
    }

    function setAttack(bool on) external {
        attack = on;
    }

    function call(address target, bytes calldata data) external payable returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call{value: msg.value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }

    function withdraw() external {
        custodian.withdraw(token);
    }

    receive() external payable {
        if (attack) {
            reenterCount += 1;
            attack = false; // prevent unbounded recursion even if the guard failed
            try custodian.withdraw(token) {
                // If this succeeded, the custodian is vulnerable to a double pull.
            } catch {
                // Expected: CEI has already zeroed the claimable balance.
            }
        }
    }
}

/// @notice Spoofed caller used to probe unauthorized `onFunded` calls.
contract RogueCustodian {
    function ping(IEscrowController target) external {
        target.onFunded();
    }
}
