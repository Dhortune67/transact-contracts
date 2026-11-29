// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ICustodian} from "./ICustodian.sol";

/// @title PaymentHelper
/// @notice Moves a payment from the payer to a claimable credit for the payee in one
///         transaction, via the custodian. Nothing is kept in the agreement.
/// @dev Used by `RentalAgreement.payRent`. A reverting or blocklisted landlord can
///      only fail their own later `withdraw`; they cannot block the tenant from
///      recording a valid payment.
///
///      Native ETH is forwarded in the same call (`msg.value` → `collectAndCredit`)
///      and never sits in this contract. ERC-20s are pulled from the payer onto this
///      contract only for the remainder of the transaction, approved to the
///      custodian, then pulled by `collectAndCredit`. A revert unwinds the pull; a
///      successful call asserts a zero residual balance. Accidental ETH sent to
///      inheriting contracts MUST be rejected by `receive` / `fallback`.
abstract contract PaymentHelper {
    using SafeERC20 for IERC20;

    /// @notice Custodian (or production adapter) that holds claimable credits.
    ICustodian public immutable payouts;

    error ZeroAddress();
    error WrongAmount();
    error ResidualFunds();

    constructor(ICustodian _payouts) {
        if (address(_payouts) == address(0)) revert ZeroAddress();
        payouts = _payouts;
    }

    /// @dev Collect `amount` of `token` from `msg.sender` and credit `to` as claimable.
    /// @dev `payRent` is `nonReentrant`. The residual-balance assertion after `collectAndCredit`
    ///      is a safety check, not a stale-balance authorization. A malicious ERC-20 cannot
    ///      leave funds in the agreement: a failed check reverts the whole payment.
    // slither-disable-next-line reentrancy-balance
    function _collectTo(address token, uint256 amount, address to) internal {
        if (token == address(0)) {
            if (msg.value != amount) revert WrongAmount();
            payouts.collectAndCredit{value: amount}(token, amount, to);
            return;
        }
        if (msg.value != 0) revert WrongAmount();
        IERC20 erc = IERC20(token);
        uint256 before = erc.balanceOf(address(this));
        erc.safeTransferFrom(msg.sender, address(this), amount);
        if (erc.balanceOf(address(this)) - before != amount) revert WrongAmount();
        erc.forceApprove(address(payouts), amount);
        payouts.collectAndCredit(token, amount, to);
        erc.forceApprove(address(payouts), 0);
        if (erc.balanceOf(address(this)) != before) revert ResidualFunds();
    }
}
