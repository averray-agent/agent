// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title AverrayDelegator
/// @notice NOT FOR DEPLOY. Prototype for docs/design/eip7702-delegation.md.
///         Do not include this contract in any deployment ceremony, manifest,
///         or worker EIP-7702 authorization. External security review is
///         required before any successor ships.
///
/// Intended 7702 behaviour, approximated in tests by etching this runtime
/// onto an EOA: `address(this)` is the worker, owner == address(this), and
/// calls into AgentAccountCore / EscrowCore see the worker as `msg.sender`.
contract AverrayDelegator {
    uint256 internal constant SECP256K1N_HALF =
        0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    bytes32 internal constant EXECUTE_TYPEHASH = keccak256(
        "Execute(address account,bytes32 callsHash,address feeToken,address feeRecipient,uint256 feeAmount,uint256 nonce,uint256 deadline)"
    );
    bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant EIP712_NAME_HASH = keccak256("Averray Delegator");
    bytes32 internal constant EIP712_VERSION_HASH = keccak256("prototype-not-for-deploy");

    bytes4 internal constant SELECTOR_WITHDRAW = bytes4(keccak256("withdraw(address,uint256)"));
    bytes4 internal constant SELECTOR_TRANSFER = bytes4(keccak256("transfer(address,uint256)"));
    bytes4 internal constant SELECTOR_APPROVE = bytes4(keccak256("approve(address,uint256)"));

    /// @dev ERC-7201 slot for `averray.delegator.prototype.v1`.
    ///      keccak256(abi.encode(uint256(keccak256(id)) - 1)) & ~bytes32(uint256(0xff))
    bytes32 internal constant STORAGE_SLOT =
        0x808da2a3b3665a44377fa3d73b297af8a672726a9fc5a9e5f771c963d9428c00;

    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    struct Fee {
        address token;
        address recipient;
        uint256 amount;
    }

    struct Session {
        uint64 expiry;
        bool active;
    }

    struct Layout {
        uint256 nonce;
        uint256 entered;
        mapping(address => Session) sessions;
        mapping(address => mapping(address => uint256)) remainingCap;
        mapping(address => mapping(bytes32 => bool)) allowed;
    }

    error NotForDeployPrototype();
    error Unauthorized();
    error Expired();
    error BadNonce();
    error BadSignature();
    error SessionExpired();
    error TargetNotAllowed();
    error CapExceeded();
    error NativeValueDisabled();
    error CallFailed();
    error FeeTransferFailed();
    error Reentrant();
    error ZeroAddress();

    event Executed(address indexed signer, uint256 indexed nonce, uint256 callCount, uint256 feeAmount);
    event SessionSet(address indexed key, uint64 expiry);
    event SessionRevoked(address indexed key);

    /// @notice Owner-only. When this code is running on a 7702 EOA, owner is the EOA.
    function setSession(
        address key,
        uint64 expiry,
        address[] calldata tokens,
        uint256[] calldata caps,
        address[] calldata targets,
        bytes4[] calldata selectors
    ) external {
        _onlyOwner();
        if (key == address(0) || key == address(this)) revert ZeroAddress();
        if (expiry <= block.timestamp) revert SessionExpired();
        if (tokens.length != caps.length || targets.length != selectors.length) revert Unauthorized();

        Layout storage layout = _layout();
        layout.sessions[key] = Session({expiry: expiry, active: true});
        for (uint256 i = 0; i < tokens.length; i++) {
            layout.remainingCap[key][tokens[i]] = caps[i];
        }
        for (uint256 i = 0; i < targets.length; i++) {
            layout.allowed[key][_permit(targets[i], selectors[i])] = true;
        }
        emit SessionSet(key, expiry);
    }

    function revokeSession(address key) external {
        _onlyOwner();
        Layout storage layout = _layout();
        layout.sessions[key].active = false;
        emit SessionRevoked(key);
    }

    function executionNonce() external view returns (uint256) {
        return _layout().nonce;
    }

    function sessionOf(address key) external view returns (uint64 expiry, bool active) {
        Session storage session = _layout().sessions[key];
        return (session.expiry, session.active);
    }

    function remainingCap(address key, address token) external view returns (uint256) {
        return _layout().remainingCap[key][token];
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(EIP712_DOMAIN_TYPEHASH, EIP712_NAME_HASH, EIP712_VERSION_HASH, block.chainid, address(this))
        );
    }

    function hashExecute(Call[] calldata calls, Fee calldata fee, uint256 nonce, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        bytes32 structHash = keccak256(
            abi.encode(
                EXECUTE_TYPEHASH,
                address(this),
                _hashCalls(calls),
                fee.token,
                fee.recipient,
                fee.amount,
                nonce,
                deadline
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    function execute(Call[] calldata calls, Fee calldata fee, uint256 nonce, uint256 deadline, bytes calldata signature)
        external
    {
        Layout storage layout = _layout();
        if (layout.entered == 2) revert Reentrant();
        layout.entered = 2;

        if (block.timestamp > deadline) revert Expired();
        if (nonce != layout.nonce) revert BadNonce();

        address signer = _recover(hashExecute(calls, fee, nonce, deadline), signature);
        bool ownerSigned = signer == address(this);
        if (!ownerSigned) {
            Session storage session = layout.sessions[signer];
            if (!session.active) revert Unauthorized();
            if (block.timestamp > session.expiry) revert SessionExpired();
        }

        layout.nonce = nonce + 1;

        for (uint256 i = 0; i < calls.length; i++) {
            _dispatch(calls[i], signer, ownerSigned);
        }

        if (fee.amount > 0) {
            if (fee.token == address(0) || fee.recipient == address(0)) revert ZeroAddress();
            if (!ownerSigned) {
                _consumeCap(signer, fee.token, fee.amount);
            }
            _safeTransfer(fee.token, fee.recipient, fee.amount);
        }

        emit Executed(signer, nonce, calls.length, fee.amount);
        layout.entered = 1;
    }

    function _dispatch(Call calldata call_, address signer, bool ownerSigned) internal {
        if (call_.value != 0) revert NativeValueDisabled();
        if (call_.data.length < 4) revert TargetNotAllowed();
        bytes4 selector = bytes4(call_.data[:4]);

        if (!ownerSigned) {
            if (call_.target == address(this)) revert TargetNotAllowed();
            if (!_layout().allowed[signer][_permit(call_.target, selector)]) revert TargetNotAllowed();
            _accountSessionSpend(signer, call_.target, selector, call_.data);
        }

        (bool ok,) = call_.target.call(call_.data);
        if (!ok) revert CallFailed();
    }

    function _accountSessionSpend(address signer, address target, bytes4 selector, bytes calldata data) internal {
        if (selector == SELECTOR_WITHDRAW) {
            (address asset, uint256 amount) = abi.decode(data[4:], (address, uint256));
            _consumeCap(signer, asset, amount);
        } else if (selector == SELECTOR_TRANSFER || selector == SELECTOR_APPROVE) {
            (, uint256 amount) = abi.decode(data[4:], (address, uint256));
            _consumeCap(signer, target, amount);
        }
    }

    function _consumeCap(address signer, address token, uint256 amount) internal {
        Layout storage layout = _layout();
        uint256 remaining = layout.remainingCap[signer][token];
        if (amount > remaining) revert CapExceeded();
        layout.remainingCap[signer][token] = remaining - amount;
    }

    function _onlyOwner() internal view {
        if (msg.sender != address(this)) revert Unauthorized();
    }

    function _layout() internal pure returns (Layout storage layout) {
        bytes32 slot = STORAGE_SLOT;
        assembly {
            layout.slot := slot
        }
    }

    function _permit(address target, bytes4 selector) internal pure returns (bytes32) {
        return keccak256(abi.encode(target, selector));
    }

    function _hashCalls(Call[] calldata calls) internal pure returns (bytes32) {
        bytes32[] memory hashes = new bytes32[](calls.length);
        for (uint256 i = 0; i < calls.length; i++) {
            hashes[i] = keccak256(abi.encode(calls[i].target, calls[i].value, keccak256(calls[i].data)));
        }
        return keccak256(abi.encodePacked(hashes));
    }

    function _recover(bytes32 digest, bytes calldata signature) internal pure returns (address signer) {
        if (signature.length != 65) revert BadSignature();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) revert BadSignature();
        if (uint256(s) > SECP256K1N_HALF) revert BadSignature();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert BadSignature();
    }

    function _safeTransfer(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(SELECTOR_TRANSFER, to, amount));
        if (!ok) revert FeeTransferFailed();
        if (data.length == 0) return;
        if (data.length != 32 || !abi.decode(data, (bool))) revert FeeTransferFailed();
    }
}
