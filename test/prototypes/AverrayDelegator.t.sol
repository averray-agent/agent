// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";

import {MockERC20} from "../../contracts/mocks/MockERC20.sol";
import {AverrayDelegator} from "../../contracts/prototypes/AverrayDelegator.sol";

interface VmDelegator {
    function addr(uint256 privateKey) external returns (address);
    function etch(address target, bytes calldata newRuntimeBytecode) external;
    function expectRevert(bytes4 selector) external;
    function sign(uint256 privateKey, bytes32 digest) external returns (uint8 v, bytes32 r, bytes32 s);
}

/// @notice NOT FOR DEPLOY. Unit tests for the 7702 design prototype.
///         Etching runtime code onto an EOA approximates delegated execution
///         context. It does not exercise type-4 transactions, revive deposits,
///         or wallet authorization signing.
contract AverrayDelegatorPrototypeTest is Test {
    VmDelegator internal constant vmDelegator =
        VmDelegator(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 internal constant WORKER_KEY = 0xA11CE;
    uint256 internal constant AGENT_KEY = 0xA6E17;
    uint256 internal constant STRANGER_KEY = 0xB0B;

    address internal worker;
    address internal agent;
    address internal relayer = address(0xBEEF);
    address internal destination = address(0xD00D);

    MockERC20 internal usdc;
    MockAccountCore internal accounts;
    MockEscrow internal escrow;
    AverrayDelegator internal implementation;
    AverrayDelegator internal account;

    function setUp() public {
        worker = vmDelegator.addr(WORKER_KEY);
        agent = vmDelegator.addr(AGENT_KEY);

        usdc = new MockERC20("Mock USDC", "USDC");
        accounts = new MockAccountCore(usdc);
        escrow = new MockEscrow();
        implementation = new AverrayDelegator();

        usdc.mint(address(accounts), 1_000 ether);
        accounts.credit(worker, 100 ether);

        vmDelegator.etch(worker, address(implementation).code);
        account = AverrayDelegator(worker);
    }

    function testOwnerCanBatchClaimWithdrawAndPayRelayer() public {
        AverrayDelegator.Call[] memory calls = new AverrayDelegator.Call[](3);
        calls[0] = AverrayDelegator.Call({
            target: address(escrow),
            value: 0,
            data: abi.encodeWithSelector(MockEscrow.claimJob.selector, bytes32("job-1"))
        });
        calls[1] = AverrayDelegator.Call({
            target: address(accounts),
            value: 0,
            data: abi.encodeWithSelector(MockAccountCore.withdraw.selector, address(usdc), 40 ether)
        });
        calls[2] = AverrayDelegator.Call({
            target: address(usdc),
            value: 0,
            data: abi.encodeWithSelector(usdc.transfer.selector, destination, 39 ether)
        });
        AverrayDelegator.Fee memory fee =
            AverrayDelegator.Fee({token: address(usdc), recipient: relayer, amount: 1 ether});

        _executeAs(WORKER_KEY, calls, fee, 0, block.timestamp + 1 hours);

        assertEq(escrow.claimedBy(bytes32("job-1")), worker);
        assertEq(accounts.liquid(worker), 60 ether);
        assertEq(usdc.balanceOf(destination), 39 ether);
        assertEq(usdc.balanceOf(relayer), 1 ether);
        assertEq(usdc.balanceOf(worker), 0);
        assertEq(account.executionNonce(), 1);
    }

    function testSessionKeyHonorsCapExpiryAndAllowlist() public {
        _installAgentSession(10 ether, uint64(block.timestamp + 1 days));

        AverrayDelegator.Call[] memory withdrawCall = new AverrayDelegator.Call[](1);
        withdrawCall[0] = AverrayDelegator.Call({
            target: address(accounts),
            value: 0,
            data: abi.encodeWithSelector(MockAccountCore.withdraw.selector, address(usdc), 4 ether)
        });
        AverrayDelegator.Fee memory noFee = AverrayDelegator.Fee({token: address(0), recipient: address(0), amount: 0});
        _executeAs(AGENT_KEY, withdrawCall, noFee, 0, block.timestamp + 1 hours);

        assertEq(accounts.liquid(worker), 96 ether);
        assertEq(usdc.balanceOf(worker), 4 ether);
        assertEq(account.remainingCap(agent, address(usdc)), 6 ether);
    }

    function testSessionKeyCannotExceedCap() public {
        _installAgentSession(5 ether, uint64(block.timestamp + 1 days));

        AverrayDelegator.Call[] memory withdrawCall = new AverrayDelegator.Call[](1);
        withdrawCall[0] = AverrayDelegator.Call({
            target: address(accounts),
            value: 0,
            data: abi.encodeWithSelector(MockAccountCore.withdraw.selector, address(usdc), 6 ether)
        });
        AverrayDelegator.Fee memory noFee = AverrayDelegator.Fee({token: address(0), recipient: address(0), amount: 0});

        _expectExecuteRevert(
            AGENT_KEY, withdrawCall, noFee, 0, block.timestamp + 1 hours, AverrayDelegator.CapExceeded.selector
        );
        assertEq(accounts.liquid(worker), 100 ether);
        assertEq(account.executionNonce(), 0);
    }

    function testSessionKeyCannotCallUnlistedSelector() public {
        _installAgentSession(10 ether, uint64(block.timestamp + 1 days));

        AverrayDelegator.Call[] memory claimCall = new AverrayDelegator.Call[](1);
        claimCall[0] = AverrayDelegator.Call({
            target: address(escrow),
            value: 0,
            data: abi.encodeWithSelector(MockEscrow.claimJob.selector, bytes32("job-2"))
        });
        AverrayDelegator.Fee memory noFee = AverrayDelegator.Fee({token: address(0), recipient: address(0), amount: 0});

        _expectExecuteRevert(
            AGENT_KEY, claimCall, noFee, 0, block.timestamp + 1 hours, AverrayDelegator.TargetNotAllowed.selector
        );
    }

    function testExpiredSessionIsRejected() public {
        _installAgentSession(10 ether, uint64(block.timestamp + 10));
        vm.warp(block.timestamp + 11);

        AverrayDelegator.Call[] memory withdrawCall = new AverrayDelegator.Call[](1);
        withdrawCall[0] = AverrayDelegator.Call({
            target: address(accounts),
            value: 0,
            data: abi.encodeWithSelector(MockAccountCore.withdraw.selector, address(usdc), 1 ether)
        });
        AverrayDelegator.Fee memory noFee = AverrayDelegator.Fee({token: address(0), recipient: address(0), amount: 0});

        _expectExecuteRevert(
            AGENT_KEY, withdrawCall, noFee, 0, block.timestamp + 1 hours, AverrayDelegator.SessionExpired.selector
        );
    }

    function testReplayAndWrongNonceAreRejected() public {
        AverrayDelegator.Call[] memory withdrawCall = new AverrayDelegator.Call[](1);
        withdrawCall[0] = AverrayDelegator.Call({
            target: address(accounts),
            value: 0,
            data: abi.encodeWithSelector(MockAccountCore.withdraw.selector, address(usdc), 1 ether)
        });
        AverrayDelegator.Fee memory noFee = AverrayDelegator.Fee({token: address(0), recipient: address(0), amount: 0});
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory signature = _sign(WORKER_KEY, withdrawCall, noFee, 0, deadline);

        vm.prank(relayer);
        account.execute(withdrawCall, noFee, 0, deadline, signature);

        vm.prank(relayer);
        vmDelegator.expectRevert(AverrayDelegator.BadNonce.selector);
        account.execute(withdrawCall, noFee, 0, deadline, signature);
    }

    function testSessionCannotManageSessions() public {
        _installAgentSession(10 ether, uint64(block.timestamp + 1 days));

        AverrayDelegator.Call[] memory escalate = new AverrayDelegator.Call[](1);
        escalate[0] = AverrayDelegator.Call({
            target: worker,
            value: 0,
            data: abi.encodeWithSelector(
                AverrayDelegator.revokeSession.selector,
                agent
            )
        });
        AverrayDelegator.Fee memory noFee = AverrayDelegator.Fee({token: address(0), recipient: address(0), amount: 0});

        _expectExecuteRevert(
            AGENT_KEY, escalate, noFee, 0, block.timestamp + 1 hours, AverrayDelegator.TargetNotAllowed.selector
        );
    }

    function testStrangerCannotInstallSession() public {
        vm.prank(vmDelegator.addr(STRANGER_KEY));
        vmDelegator.expectRevert(AverrayDelegator.Unauthorized.selector);
        account.setSession(agent, uint64(block.timestamp + 1 days), new address[](0), new uint256[](0), new address[](0), new bytes4[](0));
    }

    function testOwnerCanRevokeSession() public {
        _installAgentSession(10 ether, uint64(block.timestamp + 1 days));
        vm.prank(worker);
        account.revokeSession(agent);

        AverrayDelegator.Call[] memory withdrawCall = new AverrayDelegator.Call[](1);
        withdrawCall[0] = AverrayDelegator.Call({
            target: address(accounts),
            value: 0,
            data: abi.encodeWithSelector(MockAccountCore.withdraw.selector, address(usdc), 1 ether)
        });
        AverrayDelegator.Fee memory noFee = AverrayDelegator.Fee({token: address(0), recipient: address(0), amount: 0});

        _expectExecuteRevert(
            AGENT_KEY, withdrawCall, noFee, 0, block.timestamp + 1 hours, AverrayDelegator.Unauthorized.selector
        );
    }

    function _installAgentSession(uint256 cap, uint64 expiry) internal {
        address[] memory tokens = new address[](1);
        tokens[0] = address(usdc);
        uint256[] memory caps = new uint256[](1);
        caps[0] = cap;
        address[] memory targets = new address[](2);
        targets[0] = address(accounts);
        targets[1] = address(usdc);
        bytes4[] memory selectors = new bytes4[](2);
        selectors[0] = MockAccountCore.withdraw.selector;
        selectors[1] = usdc.transfer.selector;

        vm.prank(worker);
        account.setSession(agent, expiry, tokens, caps, targets, selectors);
    }

    function _executeAs(
        uint256 key,
        AverrayDelegator.Call[] memory calls,
        AverrayDelegator.Fee memory fee,
        uint256 nonce,
        uint256 deadline
    ) internal {
        bytes memory signature = _sign(key, calls, fee, nonce, deadline);
        vm.prank(relayer);
        account.execute(calls, fee, nonce, deadline, signature);
    }

    function _expectExecuteRevert(
        uint256 key,
        AverrayDelegator.Call[] memory calls,
        AverrayDelegator.Fee memory fee,
        uint256 nonce,
        uint256 deadline,
        bytes4 selector
    ) internal {
        bytes memory signature = _sign(key, calls, fee, nonce, deadline);
        vm.prank(relayer);
        vmDelegator.expectRevert(selector);
        account.execute(calls, fee, nonce, deadline, signature);
    }

    function _sign(
        uint256 key,
        AverrayDelegator.Call[] memory calls,
        AverrayDelegator.Fee memory fee,
        uint256 nonce,
        uint256 deadline
    ) internal returns (bytes memory) {
        bytes32 digest = account.hashExecute(calls, fee, nonce, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vmDelegator.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }
}

contract MockAccountCore {
    MockERC20 public immutable token;
    mapping(address => uint256) public liquid;

    constructor(MockERC20 token_) {
        token = token_;
    }

    function credit(address account, uint256 amount) external {
        liquid[account] += amount;
    }

    function withdraw(address asset, uint256 amount) external {
        require(asset == address(token), "ASSET");
        require(liquid[msg.sender] >= amount, "LIQUID");
        liquid[msg.sender] -= amount;
        require(token.transfer(msg.sender, amount), "TRANSFER");
    }
}

contract MockEscrow {
    mapping(bytes32 => address) public claimedBy;

    function claimJob(bytes32 jobId) external {
        claimedBy[jobId] = msg.sender;
    }
}
