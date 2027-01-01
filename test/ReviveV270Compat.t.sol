// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";

import {MockERC20} from "../contracts/mocks/MockERC20.sol";
import {TreasuryPolicy} from "../contracts/TreasuryPolicy.sol";
import {StrategyAdapterRegistry} from "../contracts/StrategyAdapterRegistry.sol";
import {AgentAccountCore} from "../contracts/AgentAccountCore.sol";
import {EscrowCore} from "../contracts/EscrowCore.sol";
import {ReputationSBT} from "../contracts/ReputationSBT.sol";
import {DepositPoolV22} from "../contracts/DepositPoolV22.sol";
import {IDepositPoolVenueAdapter} from "../contracts/interfaces/IDepositPoolVenueAdapter.sol";
import {DeployedContract} from "../contracts/lib/DeployedContract.sol";

interface VmCompat {
    function etch(address target, bytes calldata code) external;
    function expectRevert(bytes4 selector) external;
}

/// @notice Hub v2.7.0 / EIP-7702 compatibility pins.
/// @dev Foundry cannot execute a real 7702 authorization. These tests etch the
///      23-byte `0xef0100 || target` designator that `eth_getCode` and
///      `EXTCODESIZE` report for a delegated EOA, then exercise the user paths
///      that must keep treating that address as a wallet.
contract ReviveV270CompatTest is Test {
    VmCompat private constant vmCompat = VmCompat(address(uint160(uint256(keccak256("hevm cheat code")))));
    bytes internal constant DESIGNATOR_PREFIX = hex"ef0100";

    TreasuryPolicy internal policy;
    StrategyAdapterRegistry internal registry;
    AgentAccountCore internal accounts;
    ReputationSBT internal reputation;
    EscrowCore internal escrow;
    MockERC20 internal dot;

    CompatUsdc internal usdc;
    CompatVenue internal venue;
    DepositPoolV22 internal pool;

    address internal poster = address(0xA11CE);
    address internal worker = address(0xB0B);
    address internal delegated = address(0x7702);
    address internal delegateTarget = address(0xDE1E);
    address internal treasury = address(0x7E45);

    uint256 internal constant POSTER_DEPOSIT = 5_000 ether;
    uint256 internal constant WORKER_DEPOSIT = 200 ether;
    bytes32 internal constant SPEC_HASH = bytes32("SPEC_HASH");

    function setUp() public {
        policy = new TreasuryPolicy();
        registry = new StrategyAdapterRegistry(policy);
        accounts = new AgentAccountCore(policy, registry);
        reputation = new ReputationSBT(policy);
        escrow = new EscrowCore(policy, accounts, reputation, treasury);
        dot = new MockERC20("Mock DOT", "mDOT");

        policy.setApprovedAsset(address(dot), true);
        policy.setSettlementBroker(address(escrow), true);
        policy.setReputationWriter(address(escrow), true);
        accounts.setEscrowOperator(address(escrow), true);
        policy.setOutflowRecorder(address(accounts), true);
        policy.setDailyOutflowCap(type(uint256).max);
        policy.setOnboardingWaiverClaimCount(0);
        policy.setClaimFeeBps(0);
        accounts.setTreasuryAccount(treasury);

        usdc = new CompatUsdc();
        venue = new CompatVenue(usdc, address(this));
        pool = new DepositPoolV22(
            policy, address(usdc), address(this), IDepositPoolVenueAdapter(address(0)), address(0xC)
        );
    }

    function testDesignatorIsNotADeployedContract() public {
        _etchDesignator(delegated);
        assertEq(delegated.code.length, 23);
        require(!DeployedContract.isDeployedContract(delegated), "DESIGNATOR_IS_CONTRACT");
        require(!DeployedContract.isDeployedContract(address(0x1234)), "EMPTY_IS_CONTRACT");
        require(DeployedContract.isDeployedContract(address(accounts)), "AAC_NOT_CONTRACT");
        require(DeployedContract.isDeployedContract(address(venue)), "VENUE_NOT_CONTRACT");
    }

    function testDelegatedEoaCanDepositAndWithdrawAgentAccount() public {
        _etchDesignator(delegated);
        dot.mint(delegated, 50 ether);

        vm.startPrank(delegated);
        dot.approve(address(accounts), type(uint256).max);
        accounts.deposit(address(dot), 50 ether);
        accounts.withdraw(address(dot), 20 ether);
        vm.stopPrank();

        (uint256 liquid,,,,,) = accounts.positions(delegated, address(dot));
        assertEq(liquid, 30 ether);
        assertEq(dot.balanceOf(delegated), 20 ether);
        assertEq(delegated.code.length, 23);
    }

    function testDelegatedEoaCanPostAndClaimEscrowJob() public {
        _etchDesignator(poster);
        _etchDesignator(worker);

        dot.mint(poster, POSTER_DEPOSIT);
        dot.mint(worker, WORKER_DEPOSIT);

        vm.startPrank(poster);
        dot.approve(address(accounts), type(uint256).max);
        accounts.deposit(address(dot), POSTER_DEPOSIT);
        vm.stopPrank();

        vm.startPrank(worker);
        dot.approve(address(accounts), type(uint256).max);
        accounts.deposit(address(dot), WORKER_DEPOSIT);
        vm.stopPrank();

        bytes32 jobId = keccak256("job/7702/1");
        vm.prank(poster);
        escrow.createSinglePayoutJob(
            jobId, address(dot), 100 ether, 10 ether, 5 ether, 1 days, bytes32("AUTO"), bytes32("CODING"), SPEC_HASH
        );

        vm.prank(worker);
        escrow.claimJob(jobId);

        EscrowCore.JobEscrow memory job = escrow.jobs(jobId);
        assertEq(uint256(job.state), uint256(EscrowCore.JobState.Claimed));
        assertEq(job.worker, worker);
        assertEq(poster.code.length, 23);
        assertEq(worker.code.length, 23);
    }

    function testDelegatedEoaCanDepositAndRedeemPoolShares() public {
        pool.setVenueAdapter(venue);
        _etchDesignator(delegated);
        usdc.mint(delegated, 20e6);

        vm.startPrank(delegated);
        usdc.approve(address(pool), type(uint256).max);
        uint256 shares = pool.deposit(10e6, delegated);
        uint256 assetsReturned = pool.redeem(shares, delegated, delegated);
        vm.stopPrank();

        assertEq(shares, 10e6);
        assertEq(assetsReturned, 10e6);
        assertEq(usdc.balanceOf(delegated), 20e6);
        assertEq(pool.balanceOf(delegated), 0);
        assertEq(delegated.code.length, 23);
    }

    function testVenueAdapterRejectsDelegatedEoaDesignator() public {
        _etchDesignator(delegated);
        vmCompat.expectRevert(DepositPoolV22.InvalidVenueAdapter.selector);
        pool.setVenueAdapter(IDepositPoolVenueAdapter(delegated));
    }

    function testVenueAdapterRejectsEmptyAccount() public {
        vmCompat.expectRevert(DepositPoolV22.InvalidVenueAdapter.selector);
        pool.setVenueAdapter(IDepositPoolVenueAdapter(address(0xBEEF)));
    }

    function _etchDesignator(address account) internal {
        vmCompat.etch(account, abi.encodePacked(DESIGNATOR_PREFIX, delegateTarget));
    }
}

contract CompatUsdc {
    string public constant name = "Mock USDC";
    string public constant symbol = "USDC";
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract CompatVenue is IDepositPoolVenueAdapter {
    CompatUsdc public token;
    address public override lossReporter;

    constructor(CompatUsdc token_, address owner) {
        token = token_;
        lossReporter = owner;
    }

    function asset() external view returns (address) {
        return address(token);
    }

    function managedAssets(address) external view returns (uint256) {
        return token.balanceOf(address(this));
    }

    function requestDeploy(uint256, uint64) external pure returns (bytes32) {
        revert("unused");
    }

    function requestRecall(uint256, uint64) external pure returns (bytes32) {
        revert("unused");
    }

    function getRequest(bytes32) external pure returns (Request memory request) {
        return request;
    }

    function claimSettled(bytes32) external pure returns (uint256) {
        revert("unused");
    }
}
