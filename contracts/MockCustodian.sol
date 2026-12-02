// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ERC165} from "@openzeppelin/contracts/utils/introspection/ERC165.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {ICustodian, IEscrowController} from "./ICustodian.sol";

/// @title MockCustodian
/// @notice DEMO STAND-IN for a licensed custodian or EMI. Not a licensed provider and
///         not for real money.
/// @dev Safety properties (covered by tests):
///  - no owner, no admin, no upgrade, no sweep or rescue of any kind;
///  - only an escrow's own controller can instruct `payOut`;
///  - payouts can only be credited to that escrow's payer, payee, or the fee recipient
///    fixed when the escrow was opened (the protocol treasury);
///  - only the named payer can fund, with the exact agreed amount, once;
///  - `payOut` / `collectAndCredit` never push tokens; recipients pull via `withdraw`;
///  - fee-on-transfer and rebasing tokens are rejected by a balance-delta check;
///  - accidental ETH sent outside `deposit` / `collectAndCredit` is rejected.
///
/// Replacing this mock with a production adapter does not require rewriting agreements.
contract MockCustodian is ICustodian, ReentrancyGuard, ERC165 {
    using SafeERC20 for IERC20;

    struct Escrow {
        address payer;
        address payee;
        address feeRecipient;
        address token;
        uint256 amount;
        uint256 held;
        bool opened;
    }

    mapping(address controller => Escrow) private _escrows;
    mapping(address token => mapping(address account => uint256)) private _claimable;

    event EscrowOpened(address indexed controller, address indexed payer, address indexed payee, address token, uint256 amount);
    event FeeRecipientSet(address indexed controller, address indexed feeRecipient);
    event Deposited(address indexed controller, address indexed payer, uint256 amount);
    event Credited(address indexed controller, address indexed to, address indexed token, uint256 amount);
    event Collected(address indexed from, address indexed to, address indexed token, uint256 amount);
    event Withdrawn(address indexed account, address indexed token, uint256 amount);

    error AlreadyOpen();
    error NotOpen();
    error NotPayer();
    error WrongAmount();
    error NotController();
    error BadRecipient();
    error InsufficientHeld();
    error TransferFailed();
    error FeeOnTransferToken();
    error ZeroAddress();
    error SameParty();
    error ZeroAmount();
    error NothingToWithdraw();
    error FundsNotAccepted();

    /// @inheritdoc IERC165
    function supportsInterface(bytes4 interfaceId) public view override returns (bool) {
        return interfaceId == type(ICustodian).interfaceId || super.supportsInterface(interfaceId);
    }

    /// @inheritdoc ICustodian
    function name() external pure returns (string memory) {
        return "Demo custodian (stand-in for a licensed provider)";
    }

    /// @inheritdoc ICustodian
    function isLicensedProvider() external pure returns (bool) {
        return false;
    }

    /// @inheritdoc ICustodian
    function openEscrow(address payer, address payee, address feeRecipient, address token, uint256 amount) external {
        if (payer == address(0) || payee == address(0)) revert ZeroAddress();
        if (payer == payee) revert SameParty();
        if (feeRecipient == payer || feeRecipient == payee) revert SameParty();
        if (amount == 0) revert ZeroAmount();
        Escrow storage e = _escrows[msg.sender];
        if (e.opened) revert AlreadyOpen();
        e.payer = payer;
        e.payee = payee;
        // slither-disable-next-line missing-zero-check
        e.feeRecipient = feeRecipient; // address(0) = no fee recipient
        e.token = token;
        e.amount = amount;
        e.opened = true;
        emit EscrowOpened(msg.sender, payer, payee, token, amount);
        if (feeRecipient != address(0)) emit FeeRecipientSet(msg.sender, feeRecipient);
    }

    /// @inheritdoc ICustodian
    function deposit(address controller) external payable nonReentrant {
        Escrow storage e = _escrows[controller];
        if (!e.opened) revert NotOpen();
        if (msg.sender != e.payer) revert NotPayer();
        if (e.held != 0) revert WrongAmount();
        _take(e.token, e.amount);
        e.held = e.amount;
        emit Deposited(controller, msg.sender, e.amount);
        IEscrowController(controller).onFunded();
    }

    /// @inheritdoc ICustodian
    function held(address controller) external view returns (uint256) {
        return _escrows[controller].held;
    }

    /// @notice Full escrow record for tests and integrators.
    function escrowOf(address controller) external view returns (Escrow memory) {
        return _escrows[controller];
    }

    /// @inheritdoc ICustodian
    function payOut(address to, uint256 amount) external nonReentrant {
        Escrow storage e = _escrows[msg.sender];
        if (!e.opened) revert NotController();
        if (to != e.payer && to != e.payee && (to != e.feeRecipient || to == address(0))) revert BadRecipient();
        if (amount == 0) return;
        if (amount > e.held) revert InsufficientHeld();
        e.held -= amount;
        _claimable[e.token][to] += amount;
        emit Credited(msg.sender, to, e.token, amount);
    }

    /// @inheritdoc ICustodian
    function collectAndCredit(address token, uint256 amount, address to) external payable nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        _take(token, amount);
        _claimable[token][to] += amount;
        emit Collected(msg.sender, to, token, amount);
    }

    /// @inheritdoc ICustodian
    function claimable(address account, address token) external view returns (uint256) {
        return _claimable[token][account];
    }

    /// @inheritdoc ICustodian
    function withdraw(address token) external nonReentrant {
        uint256 amount = _claimable[token][msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        _claimable[token][msg.sender] = 0;
        if (token == address(0)) {
            (bool ok, ) = payable(msg.sender).call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            IERC20(token).safeTransfer(msg.sender, amount);
        }
        emit Withdrawn(msg.sender, token, amount);
    }

    /// @dev Pull `amount` of `token` from `msg.sender`. Rejects fee-on-transfer / rebasing.
    function _take(address token, uint256 amount) private {
        if (token == address(0)) {
            if (msg.value != amount) revert WrongAmount();
        } else {
            if (msg.value != 0) revert WrongAmount();
            uint256 before = IERC20(token).balanceOf(address(this));
            IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
            if (IERC20(token).balanceOf(address(this)) - before != amount) revert FeeOnTransferToken();
        }
    }

    receive() external payable {
        revert FundsNotAccepted();
    }

    fallback() external payable {
        revert FundsNotAccepted();
    }
}
