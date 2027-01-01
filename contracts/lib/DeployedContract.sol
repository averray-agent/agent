// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Distinguishes deployed contract bytecode from an EIP-7702 delegated EOA.
/// @dev After Hub runtime v2.7.0, `EXTCODESIZE` / `address.code.length` is 23 for a
///      delegated EOA (`0xef0100 || target`). A non-zero code length is therefore
///      not proof that the address is a deployed contract. User-wallet paths must
///      not treat "has code" as "not a wallet". Adapter and dependency checks that
///      require a deployed contract must reject the 23-byte delegation designator.
library DeployedContract {
    function isDeployedContract(address account) internal view returns (bool) {
        bytes memory code = account.code;
        if (code.length == 0) {
            return false;
        }
        // EIP-7702 designator: 0xef0100 followed by the 20-byte target.
        if (code.length == 23 && code[0] == 0xef && code[1] == 0x01 && code[2] == 0x00) {
            return false;
        }
        return true;
    }
}
