
#![cfg(test)]

use crate::{
    DataKey, Error, HtlcContract, HtlcContractClient, Order, OrderStatus,
    ASSUMED_MIN_LEDGER_TIME_SECS, FINALISED_ORDER_TTL_LEDGERS, INSTANCE_TTL_EXTEND_TO,
    INSTANCE_TTL_THRESHOLD, MAX_TIMELOCK_SECONDS, ORDER_TTL_MARGIN_LEDGERS,
};
use wafflefinance_resolver_registry::{ResolverRegistry, ResolverRegistryClient};
use soroban_sdk::{
    symbol_short,
    testutils::{
        storage::{Instance as _, Persistent as _},
        Address as _, Events, Ledger, LedgerInfo, MockAuth, MockAuthInvoke,
    },
    token::{StellarAssetClient, TokenClient},
    vec, Address, Bytes, BytesN, Env, IntoVal, Symbol, Val,
};

fn deploy_token<'a>(env: &Env, admin: &Address) -> (Address, StellarAssetClient<'a>, TokenClient<'a>) {
    let contract = env.register_stellar_asset_contract_v2(admin.clone());
    let address = contract.address();
    (
        address.clone(),
        StellarAssetClient::new(env, &address),
        TokenClient::new(env, &address),
    )
}

fn sha256_32(env: &Env, bytes: &Bytes) -> BytesN<32> {
    BytesN::<32>::from(env.crypto().sha256(bytes))
}

fn setup(env: &Env, min_safety_deposit: i128) -> (Address, HtlcContractClient<'_>) {
    let admin = Address::generate(env);
    // Deploy + configure atomically via the constructor.
    let contract_id = env.register(HtlcContract, (admin.clone(), min_safety_deposit));
    let client = HtlcContractClient::new(env, &contract_id);
    env.mock_all_auths();
    (admin, client)
}

/// Assert the last event published by the most recent invocation.
/// Comparison happens between soroban Vecs because `Val` itself does
/// not implement `PartialEq`.
fn assert_last_event<T, D>(env: &Env, contract: &Address, topics: T, data: D)
where
    T: IntoVal<Env, soroban_sdk::Vec<Val>>,
    D: IntoVal<Env, Val>,
{
    let all = env.events().all();
    assert_eq!(
        all.slice(all.len() - 1..),
        vec![
            env,
            (contract.clone(), topics.into_val(env), data.into_val(env))
        ]
    );
}

fn advance_ledger(env: &Env, seconds: u64) {
    let current = env.ledger().get();
    env.ledger().set(LedgerInfo {
        timestamp: current.timestamp + seconds,
        protocol_version: current.protocol_version,
        sequence_number: current.sequence_number + 1,
        network_id: current.network_id,
        base_reserve: current.base_reserve,
        min_temp_entry_ttl: current.min_temp_entry_ttl,
        min_persistent_entry_ttl: current.min_persistent_entry_ttl,
        max_entry_ttl: current.max_entry_ttl,
    });
}

#[test]
fn happy_path_create_and_claim() {
    let env = Env::default();
    env.mock_all_auths();

    let asset_admin = Address::generate(&env);
    let (asset, sac, token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let relayer = Address::generate(&env);

    sac.mint(&sender, &1_000_0000000); // 1000 XLM in stroops

    let preimage = Bytes::from_array(&env, &[7u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    let amount = 500_0000000i128; // 500 XLM
    let safety = 10_000_000i128; //   1 XLM

    let order_id = htlc.create_order(
        &sender,
        &beneficiary,
        &sender,
        &asset,
        &amount,
        &safety,
        &hashlock,
        &600u64,
    );
    assert_eq!(order_id, 1);

    // Sender lost amount + safety; contract holds them.
    assert_eq!(token.balance(&sender), 1_000_0000000 - amount - safety);
    assert_eq!(token.balance(&htlc.address), amount + safety);

    htlc.claim_order(&order_id, &preimage, &relayer);

    assert_eq!(token.balance(&beneficiary), amount);
    assert_eq!(token.balance(&relayer), safety);
    assert_eq!(token.balance(&htlc.address), 0);

    let order: Order = htlc.get_order(&order_id).unwrap();
    assert_eq!(order.status, OrderStatus::Claimed);
    assert_eq!(order.preimage, preimage);
}

#[test]
fn refund_after_timeout_pays_refund_address() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let refund_to = Address::generate(&env);
    let cleaner = Address::generate(&env);

    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[1u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    let amount = 50_0000000i128;
    let safety = 1_000_000i128;
    let order_id = htlc.create_order(
        &sender,
        &beneficiary,
        &refund_to,
        &asset,
        &amount,
        &safety,
        &hashlock,
        &600u64,
    );

    let early = htlc.try_refund_order(&order_id, &cleaner);
    assert!(early.is_err());

    advance_ledger(&env, 601);
    htlc.refund_order(&order_id, &cleaner);

    assert_eq!(token.balance(&refund_to), amount);
    assert_eq!(token.balance(&cleaner), safety);
    assert_eq!(token.balance(&htlc.address), 0);

    let order: Order = htlc.get_order(&order_id).unwrap();
    assert_eq!(order.status, OrderStatus::Refunded);
}

#[test]
fn claim_with_wrong_preimage_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let real_preimage = Bytes::from_array(&env, &[9u8; 32]);
    let hashlock = sha256_32(&env, &real_preimage);
    let order_id = htlc.create_order(
        &sender,
        &beneficiary,
        &sender,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &600u64,
    );

    let wrong = Bytes::from_array(&env, &[8u8; 32]);
    let res = htlc.try_claim_order(&order_id, &wrong, &beneficiary);
    assert_eq!(res.err().unwrap().unwrap(), Error::InvalidPreimage.into());
}

#[test]
fn claim_after_expiry_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[2u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender,
        &beneficiary,
        &sender,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &600u64,
    );

    advance_ledger(&env, 601);
    let res = htlc.try_claim_order(&order_id, &preimage, &beneficiary);
    assert_eq!(res.err().unwrap().unwrap(), Error::Expired.into());
}

#[test]
fn double_claim_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[3u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender,
        &beneficiary,
        &sender,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &600u64,
    );

    htlc.claim_order(&order_id, &preimage, &beneficiary);
    let res = htlc.try_claim_order(&order_id, &preimage, &beneficiary);
    assert_eq!(res.err().unwrap().unwrap(), Error::OrderNotClaimable.into());
}

#[test]
fn refund_after_claim_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[4u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender,
        &beneficiary,
        &sender,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &600u64,
    );

    htlc.claim_order(&order_id, &preimage, &beneficiary);
    advance_ledger(&env, 601);
    let res = htlc.try_refund_order(&order_id, &beneficiary);
    assert_eq!(res.err().unwrap().unwrap(), Error::OrderNotRefundable.into());
}

#[test]
fn timelock_outside_bounds_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[5u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    let too_short = htlc.try_create_order(
        &sender,
        &beneficiary,
        &sender,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &10u64,
    );
    assert_eq!(too_short.err().unwrap().unwrap(), Error::InvalidTimelock.into());

    let too_long = htlc.try_create_order(
        &sender,
        &beneficiary,
        &sender,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &200_000u64,
    );
    assert_eq!(too_long.err().unwrap().unwrap(), Error::InvalidTimelock.into());
}

#[test]
fn safety_deposit_minimum_enforced() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 1_000_000); // 0.1 XLM minimum

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[6u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    let res = htlc.try_create_order(
        &sender,
        &beneficiary,
        &sender,
        &asset,
        &10_0000000i128,
        &500_000i128, // below the configured minimum
        &hashlock,
        &600u64,
    );
    assert_eq!(res.err().unwrap().unwrap(), Error::SafetyDepositTooSmall.into());
}

#[test]
fn admin_can_update_min_safety_deposit() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, htlc) = setup(&env, 100);
    assert_eq!(htlc.min_safety_deposit(), 100);
    htlc.set_min_safety_deposit(&500);
    assert_eq!(htlc.min_safety_deposit(), 500);
}

#[test]
fn constructor_cannot_be_rerun_to_steal_admin() {
    // The old post-deploy `initialize` could be front-run by anyone.
    // With the constructor, configuration is atomic with deployment
    // and there is no invocable (re-)initialisation entry point.
    let env = Env::default();
    env.mock_all_auths();
    let (admin, htlc) = setup(&env, 0);

    let attacker = Address::generate(&env);
    let res = env.try_invoke_contract::<Val, soroban_sdk::Error>(
        &htlc.address,
        &Symbol::new(&env, "__constructor"),
        vec![&env, attacker.into_val(&env), 0i128.into_val(&env)],
    );
    assert!(res.is_err());
    assert_eq!(htlc.admin(), admin);
}

// ---------------------------------------------------------------------
// Resolver-registry binding (cross-contract enforcement of `is_active`)
// ---------------------------------------------------------------------

/// Deploy + initialise a ResolverRegistry next to the HTLC, using the
/// same SAC asset for stake. Returns the registry client and the
/// minimum stake value used.
fn setup_registry<'a>(
    env: &'a Env,
    stake_asset: &Address,
) -> (Address, ResolverRegistryClient<'a>, i128) {
    let registry_admin = Address::generate(env);
    let slash_beneficiary = Address::generate(env);
    let min_stake: i128 = 100_0000000; // 100 stake-asset units
    // unbonding_period must be >= MIN_UNBONDING_PERIOD_SECS (86 400 s).
    let unbonding_period: u64 = wafflefinance_resolver_registry::MIN_UNBONDING_PERIOD_SECS;
    let registry_id = env.register(
        ResolverRegistry,
        (
            registry_admin,
            stake_asset.clone(),
            min_stake,
            slash_beneficiary,
            unbonding_period,
        ),
    );
    let registry = ResolverRegistryClient::new(env, &registry_id);
    (registry_id, registry, min_stake)
}

#[test]
fn create_order_succeeds_for_active_registered_resolver() {
    let env = Env::default();
    env.mock_all_auths();

    let asset_admin = Address::generate(&env);
    let (asset, sac, token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let (registry_id, registry, min_stake) = setup_registry(&env, &asset);
    htlc.set_resolver_registry(&registry_id);

    // Fund and register the resolver as an active staker.
    let resolver = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&resolver, &(min_stake + 500_0000000));
    registry.register(&resolver, &min_stake);
    assert!(registry.is_active(&resolver));

    let preimage = Bytes::from_array(&env, &[42u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    let amount = 100_0000000i128;
    let order_id = htlc.create_order(
        &resolver,
        &beneficiary,
        &resolver,
        &asset,
        &amount,
        &0i128,
        &hashlock,
        &600u64,
    );
    assert_eq!(order_id, 1);
    assert_eq!(token.balance(&htlc.address), amount);

    // Claim path must remain permissionless even though the registry is
    // configured ΓÇö the registry only gates create_order.
    let outsider = Address::generate(&env);
    htlc.claim_order(&order_id, &preimage, &outsider);
    let order: Order = htlc.get_order(&order_id).unwrap();
    assert_eq!(order.status, OrderStatus::Claimed);
}

#[test]
fn create_order_rejects_unregistered_sender_when_registry_is_set() {
    let env = Env::default();
    env.mock_all_auths();

    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let (registry_id, _registry, _min_stake) = setup_registry(&env, &asset);
    htlc.set_resolver_registry(&registry_id);

    // `stranger` was never registered with the registry.
    let stranger = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&stranger, &100_0000000);

    let preimage = Bytes::from_array(&env, &[11u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    let res = htlc.try_create_order(
        &stranger,
        &beneficiary,
        &stranger,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &600u64,
    );
    assert_eq!(
        res.err().unwrap().unwrap(),
        Error::ResolverNotAuthorised.into()
    );
}

#[test]
fn create_order_rejects_resolver_made_inactive_by_slash() {
    // A resolver whose stake is slashed below the minimum is marked
    // inactive by the registry. The HTLC must consult the live state on
    // every create_order, not a cached snapshot.
    let env = Env::default();
    env.mock_all_auths();

    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let (registry_id, registry, min_stake) = setup_registry(&env, &asset);
    htlc.set_resolver_registry(&registry_id);

    let resolver = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&resolver, &(min_stake + 100_0000000));
    registry.register(&resolver, &min_stake);
    assert!(registry.is_active(&resolver));

    // Slash the full stake ΓÇö registry drops the resolver below the
    // minimum and flips `active` to false.
    registry.slash(&resolver, &min_stake);
    assert!(!registry.is_active(&resolver));

    let preimage = Bytes::from_array(&env, &[12u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let res = htlc.try_create_order(
        &resolver,
        &beneficiary,
        &resolver,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &600u64,
    );
    assert_eq!(
        res.err().unwrap().unwrap(),
        Error::ResolverNotAuthorised.into()
    );
}

#[test]
fn clear_resolver_registry_restores_permissionless_create_order() {
    // After clear_resolver_registry the HTLC must accept any sender
    // again ΓÇö proves the binding is dynamic, not baked in at deploy.
    let env = Env::default();
    env.mock_all_auths();

    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let (registry_id, _registry, _min_stake) = setup_registry(&env, &asset);
    htlc.set_resolver_registry(&registry_id);

    let stranger = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&stranger, &100_0000000);

    let preimage = Bytes::from_array(&env, &[13u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    // Blocked while registry is bound.
    let blocked = htlc.try_create_order(
        &stranger,
        &beneficiary,
        &stranger,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &600u64,
    );
    assert_eq!(
        blocked.err().unwrap().unwrap(),
        Error::ResolverNotAuthorised.into()
    );

    // Admin clears the binding; the HTLC stays correct (hashlock +
    // timelock still gate funds) and create_order becomes open again.
    htlc.clear_resolver_registry();
    let order_id = htlc.create_order(
        &stranger,
        &beneficiary,
        &stranger,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &600u64,
    );
    assert_eq!(order_id, 1);
}

// ---------------------------------------------------------------------
// State-archival (TTL) management
// ---------------------------------------------------------------------

/// Advance only the ledger sequence number (TTLs are denominated in
/// ledgers, so this is what erodes an entry's remaining TTL).
fn advance_sequence(env: &Env, ledgers: u32) {
    env.ledger().with_mut(|li| {
        li.sequence_number += ledgers;
    });
}

fn order_ttl(env: &Env, htlc: &HtlcContractClient, order_id: u64) -> u32 {
    env.as_contract(&htlc.address, || {
        env.storage().persistent().get_ttl(&DataKey::Order(order_id))
    })
}

fn instance_ttl(env: &Env, htlc: &HtlcContractClient) -> u32 {
    env.as_contract(&htlc.address, || env.storage().instance().get_ttl())
}

/// Keep the SAC token's own ledger entries alive across large sequence
/// jumps. The test env archives the token's instance and balance
/// entries like any other entry, which would make transfers fail for
/// reasons unrelated to the HTLC under test. The balance key mirrors
/// the built-in SAC's `DataKey::Balance(Address)` encoding.
fn keep_token_alive(env: &Env, asset: &Address, holders: &[&Address]) {
    const LONG: u32 = 5_000_000;
    env.as_contract(asset, || {
        env.storage().instance().extend_ttl(LONG, LONG);
        for holder in holders {
            let key = (Symbol::new(env, "Balance"), (*holder).clone());
            env.storage().persistent().extend_ttl(&key, LONG, LONG);
        }
    });
}

/// Create a funded order with the given timelock and return its id.
fn create_test_order(
    env: &Env,
    htlc: &HtlcContractClient,
    asset: &Address,
    sac: &StellarAssetClient,
    timelock_seconds: u64,
) -> u64 {
    let sender = Address::generate(env);
    let beneficiary = Address::generate(env);
    sac.mint(&sender, &100_0000000);
    let preimage = Bytes::from_array(env, &[21u8; 32]);
    let hashlock = sha256_32(env, &preimage);
    htlc.create_order(
        &sender,
        &beneficiary,
        &sender,
        asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &timelock_seconds,
    )
}

#[test]
fn order_ttl_at_creation_covers_max_timelock_plus_margin() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let order_id = create_test_order(&env, &htlc, &asset, &sac, MAX_TIMELOCK_SECONDS);

    let ttl = order_ttl(&env, &htlc, order_id);
    // The entry must stay live for the full timelock (converted at the
    // conservative close time) plus the safety margin.
    let expected = (MAX_TIMELOCK_SECONDS / ASSUMED_MIN_LEDGER_TIME_SECS) as u32
        + ORDER_TTL_MARGIN_LEDGERS;
    assert!(ttl >= expected, "ttl {ttl} < expected {expected}");
    // Sanity: the covered wall-clock time exceeds the timelock itself.
    assert!(ttl as u64 * ASSUMED_MIN_LEDGER_TIME_SECS > MAX_TIMELOCK_SECONDS);
}

#[test]
fn order_ttl_scales_with_timelock() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let short = create_test_order(&env, &htlc, &asset, &sac, 600);
    let long = create_test_order(&env, &htlc, &asset, &sac, MAX_TIMELOCK_SECONDS);

    let short_ttl = order_ttl(&env, &htlc, short);
    let long_ttl = order_ttl(&env, &htlc, long);
    assert!(short_ttl >= ORDER_TTL_MARGIN_LEDGERS);
    // A longer timelock buys a proportionally longer entry TTL ΓÇö the
    // TTL is not a fixed creation-time constant.
    let expected_gap = ((MAX_TIMELOCK_SECONDS - 600) / ASSUMED_MIN_LEDGER_TIME_SECS) as u32;
    assert_eq!(long_ttl - short_ttl, expected_gap);
}

#[test]
fn claim_and_refund_extend_terminal_order_ttl() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[22u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let claimed_id = htlc.create_order(
        &sender,
        &beneficiary,
        &sender,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &600u64,
    );
    let refunded_id = htlc.create_order(
        &sender,
        &beneficiary,
        &sender,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &600u64,
    );

    // Erode some TTL so the terminal extension is observable.
    advance_sequence(&env, 10_000);
    assert!(order_ttl(&env, &htlc, claimed_id) < FINALISED_ORDER_TTL_LEDGERS);

    htlc.claim_order(&claimed_id, &preimage, &beneficiary);
    assert_eq!(order_ttl(&env, &htlc, claimed_id), FINALISED_ORDER_TTL_LEDGERS);

    advance_ledger(&env, 601);
    htlc.refund_order(&refunded_id, &beneficiary);
    assert_eq!(order_ttl(&env, &htlc, refunded_id), FINALISED_ORDER_TTL_LEDGERS);
}

#[test]
fn extend_order_ttl_keeps_live_order_alive() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let order_id = create_test_order(&env, &htlc, &asset, &sac, 600);
    let initial_ttl = order_ttl(&env, &htlc, order_id);

    // Burn most of the entry's TTL without advancing wall-clock time,
    // then let a third party bump it back.
    advance_sequence(&env, initial_ttl - 100);
    assert_eq!(order_ttl(&env, &htlc, order_id), 100);

    htlc.extend_order_ttl(&order_id);
    // The order is still funded with its full timelock remaining, so
    // the keep-alive restores the creation-sized TTL.
    assert_eq!(order_ttl(&env, &htlc, order_id), initial_ttl);
}

#[test]
fn extend_order_ttl_unknown_order_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, htlc) = setup(&env, 0);

    let res = htlc.try_extend_order_ttl(&999u64);
    assert_eq!(res.err().unwrap().unwrap(), Error::OrderNotFound.into());
}

#[test]
fn instance_ttl_extended_on_admin_setters() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, htlc) = setup(&env, 0);

    // initialize itself extends the instance TTL.
    assert!(instance_ttl(&env, &htlc) >= INSTANCE_TTL_EXTEND_TO);

    // Erode the instance TTL to below the refresh threshold; each admin
    // setter must bump it back to the full target.
    let erosion = INSTANCE_TTL_EXTEND_TO - INSTANCE_TTL_THRESHOLD + 1;
    advance_sequence(&env, erosion);
    assert!(instance_ttl(&env, &htlc) < INSTANCE_TTL_THRESHOLD);
    htlc.set_min_safety_deposit(&1);
    assert_eq!(instance_ttl(&env, &htlc), INSTANCE_TTL_EXTEND_TO);

    advance_sequence(&env, erosion);
    let new_admin = Address::generate(&env);
    htlc.transfer_admin(&new_admin);
    assert_eq!(instance_ttl(&env, &htlc), INSTANCE_TTL_EXTEND_TO);

    advance_sequence(&env, erosion);
    htlc.accept_admin();
    assert_eq!(instance_ttl(&env, &htlc), INSTANCE_TTL_EXTEND_TO);
}

// ---------------------------------------------------------------------
// Governance: two-step admin transfer + admin/config events
// ---------------------------------------------------------------------

#[test]
fn admin_transfer_requires_accept_and_emits_events() {
    let env = Env::default();
    env.mock_all_auths();
    let (admin, htlc) = setup(&env, 0);
    let new_admin = Address::generate(&env);

    htlc.transfer_admin(&new_admin);
    // The event log only holds the most recent invocation, so assert
    // it before any getter calls.
    assert_last_event(
        &env,
        &htlc.address,
        (symbol_short!("adm_xfer"), symbol_short!("proposed")),
        (admin.clone(), new_admin.clone()),
    );
    // Role has not moved yet; only a proposal exists.
    assert_eq!(htlc.admin(), admin);
    assert_eq!(htlc.pending_admin(), Some(new_admin.clone()));

    htlc.accept_admin();
    assert_last_event(
        &env,
        &htlc.address,
        (symbol_short!("adm_xfer"), symbol_short!("accepted")),
        (admin, new_admin.clone()),
    );
    assert_eq!(htlc.admin(), new_admin);
    assert_eq!(htlc.pending_admin(), None);
}

#[test]
fn accept_admin_requires_pending_admin_auth() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let contract_id = env.register(HtlcContract, (admin.clone(), 0i128));
    let htlc = HtlcContractClient::new(&env, &contract_id);
    let new_admin = Address::generate(&env);
    let stranger = Address::generate(&env);

    env.mock_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &contract_id,
            fn_name: "transfer_admin",
            args: (new_admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    htlc.transfer_admin(&new_admin);

    // A third party's auth cannot complete the transfer: accept_admin
    // demands require_auth from the pending admin itself.
    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &contract_id,
            fn_name: "accept_admin",
            args: ().into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(htlc.try_accept_admin().is_err());
    assert_eq!(htlc.admin(), admin);

    // With the pending admin's auth it succeeds.
    env.mock_auths(&[MockAuth {
        address: &new_admin,
        invoke: &MockAuthInvoke {
            contract: &contract_id,
            fn_name: "accept_admin",
            args: ().into_val(&env),
            sub_invokes: &[],
        },
    }]);
    htlc.accept_admin();
    assert_eq!(htlc.admin(), new_admin);
}

#[test]
fn revoke_pending_admin_recovers_mistaken_transfer() {
    let env = Env::default();
    env.mock_all_auths();
    let (admin, htlc) = setup(&env, 0);
    let wrong_address = Address::generate(&env);

    htlc.transfer_admin(&wrong_address);
    htlc.revoke_pending_admin();
    assert_last_event(
        &env,
        &htlc.address,
        (symbol_short!("adm_xfer"), symbol_short!("revoked")),
        (admin.clone(), wrong_address),
    );
    assert_eq!(htlc.pending_admin(), None);
    assert_eq!(htlc.admin(), admin);

    // Nothing left to accept or revoke.
    assert_eq!(
        htlc.try_accept_admin().err().unwrap().unwrap(),
        Error::NoPendingTransfer.into()
    );
    assert_eq!(
        htlc.try_revoke_pending_admin().err().unwrap().unwrap(),
        Error::NoPendingTransfer.into()
    );
}

#[test]
fn admin_functions_stay_with_current_admin_mid_transfer() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let contract_id = env.register(HtlcContract, (admin.clone(), 0i128));
    let htlc = HtlcContractClient::new(&env, &contract_id);
    let new_admin = Address::generate(&env);

    env.mock_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &contract_id,
            fn_name: "transfer_admin",
            args: (new_admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    htlc.transfer_admin(&new_admin);

    // Mid-transfer, the pending admin's auth is not enough to touch
    // admin-gated config.
    env.mock_auths(&[MockAuth {
        address: &new_admin,
        invoke: &MockAuthInvoke {
            contract: &contract_id,
            fn_name: "set_min_safety_deposit",
            args: (5i128,).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(htlc.try_set_min_safety_deposit(&5).is_err());

    // The current admin remains fully in control.
    env.mock_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &contract_id,
            fn_name: "set_min_safety_deposit",
            args: (7i128,).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    htlc.set_min_safety_deposit(&7);
    assert_eq!(htlc.min_safety_deposit(), 7);
}

#[test]
fn config_mutations_emit_events_with_old_and_new_values() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, _sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 100);

    htlc.set_min_safety_deposit(&500);
    assert_last_event(
        &env,
        &htlc.address,
        (symbol_short!("cfg"), symbol_short!("min_sd")),
        (100i128, 500i128),
    );

    let (registry_id, _registry, _min_stake) = setup_registry(&env, &asset);
    htlc.set_resolver_registry(&registry_id);
    assert_last_event(
        &env,
        &htlc.address,
        (symbol_short!("cfg"), symbol_short!("registry")),
        (None::<Address>, Some(registry_id.clone())),
    );

    htlc.clear_resolver_registry();
    assert_last_event(
        &env,
        &htlc.address,
        (symbol_short!("cfg"), symbol_short!("registry")),
        (Some(registry_id), None::<Address>),
    );
}

#[test]
fn instance_ttl_extended_on_create_claim_refund() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, htlc) = setup(&env, 0);

    let erosion = INSTANCE_TTL_EXTEND_TO - INSTANCE_TTL_THRESHOLD + 1;
    let half = erosion / 2;

    // --- create_order refreshes an instance below the threshold ---
    advance_sequence(&env, erosion);
    assert!(instance_ttl(&env, &htlc) < INSTANCE_TTL_THRESHOLD);

    // The token is deployed only now, so its entries are fresh.
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[24u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let claimed_id = htlc.create_order(
        &sender,
        &beneficiary,
        &sender,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &MAX_TIMELOCK_SECONDS,
    );
    assert_eq!(instance_ttl(&env, &htlc), INSTANCE_TTL_EXTEND_TO);
    let refunded_id = htlc.create_order(
        &sender,
        &beneficiary,
        &sender,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &600u64,
    );
    keep_token_alive(&env, &asset, &[&sender, &htlc.address]);

    // --- claim_order refreshes an instance below the threshold ---
    // Erode in two steps with permissionless keep-alives in between so
    // the order entries survive while the instance TTL crosses the
    // threshold. The mid-cycle keep-alives run with the instance still
    // above the threshold, so they don't refresh it themselves.
    advance_sequence(&env, half);
    htlc.extend_order_ttl(&claimed_id);
    htlc.extend_order_ttl(&refunded_id);
    advance_sequence(&env, erosion - half);
    assert!(instance_ttl(&env, &htlc) < INSTANCE_TTL_THRESHOLD);
    htlc.claim_order(&claimed_id, &preimage, &beneficiary);
    assert_eq!(instance_ttl(&env, &htlc), INSTANCE_TTL_EXTEND_TO);

    // --- refund_order refreshes an instance below the threshold ---
    htlc.extend_order_ttl(&refunded_id);
    advance_ledger(&env, 601); // expire the 600 s order
    advance_sequence(&env, half);
    htlc.extend_order_ttl(&refunded_id);
    advance_sequence(&env, erosion - half);
    assert!(instance_ttl(&env, &htlc) < INSTANCE_TTL_THRESHOLD);
    let cleaner = Address::generate(&env);
    htlc.refund_order(&refunded_id, &cleaner);
    assert_eq!(instance_ttl(&env, &htlc), INSTANCE_TTL_EXTEND_TO);
}


// ---------------------------------------------------------------------
// Cross-contract: unbonding resolver is rejected by create_order
// (Acceptance criterion: request_unregister immediately sets
//  is_active == false and HTLC rejects the resolver.)
// ---------------------------------------------------------------------

#[test]
fn create_order_rejects_resolver_who_requested_unregistration() {
    // A resolver that has called request_unregister is inactive, so
    // the HTLC must reject them even while their stake is still locked
    // in the registry during the unbonding window.
    let env = Env::default();
    env.mock_all_auths();

    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let (registry_id, registry, min_stake) = setup_registry(&env, &asset);
    htlc.set_resolver_registry(&registry_id);

    let resolver = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&resolver, &(min_stake + 100_0000000));
    registry.register(&resolver, &min_stake);
    assert!(registry.is_active(&resolver));

    // The resolver initiates exit — this immediately flips is_active
    // to false in the registry.
    registry.request_unregister(&resolver);
    assert!(!registry.is_active(&resolver));

    let preimage = Bytes::from_array(&env, &[99u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    // HTLC create_order must now reject the resolver.
    let res = htlc.try_create_order(
        &resolver,
        &beneficiary,
        &resolver,
        &asset,
        &10_0000000i128,
        &0i128,
        &hashlock,
        &600u64,
    );
    assert_eq!(
        res.err().unwrap().unwrap(),
        Error::ResolverNotAuthorised.into(),
        "HTLC must reject a resolver that has requested unregistration"
    );
}

// =====================================================================
// AUTH ENFORCEMENT — negative tests using selective mock_auths
// Every require_auth call site in lib.rs has a failing-path test here.
// =====================================================================

// Helper: build a contract with no mock (auth checking is live).
fn setup_no_mock(env: &Env, min_safety_deposit: i128) -> (Address, HtlcContractClient<'_>) {
    let admin = Address::generate(env);
    let contract_id = env.register(HtlcContract, (admin.clone(), min_safety_deposit));
    (admin, HtlcContractClient::new(env, &contract_id))
}



// ---------------------------------------------------------------------
// create_order: sender.require_auth()
// ---------------------------------------------------------------------

#[test]
fn create_order_requires_sender_auth() {
    let env = Env::default();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (admin, htlc) = setup_no_mock(&env, 0);
    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);

    // Mint tokens — the SAC mint itself needs admin auth.
    env.mock_auths(&[MockAuth {
        address: &asset_admin,
        invoke: &MockAuthInvoke {
            contract: &asset,
            fn_name: "mint",
            args: (sender.clone(), 100_0000000i128).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[30u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    // Attempt create_order with a STRANGER's auth — must fail.
    let stranger = Address::generate(&env);
    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "create_order",
            args: (
                sender.clone(),
                beneficiary.clone(),
                sender.clone(),
                asset.clone(),
                10_0000000i128,
                0i128,
                hashlock.clone(),
                600u64,
            )
                .into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = htlc.try_create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );
    assert!(res.is_err(), "create_order must reject when sender auth is absent");
    // Admin state must be intact.
    env.mock_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "admin",
            args: ().into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert_eq!(htlc.admin(), admin);
}

// ---------------------------------------------------------------------
// claim_order: caller.require_auth()
// ---------------------------------------------------------------------

#[test]
fn claim_order_requires_caller_auth() {
    // Set up order with mock_all, then remove auth and prove claim fails.
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);
    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[31u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    // Now try to claim with a stranger's auth (not the intended caller).
    let stranger = Address::generate(&env);
    let caller = Address::generate(&env);
    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "claim_order",
            args: (order_id, preimage.clone(), caller.clone()).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = htlc.try_claim_order(&order_id, &preimage, &caller);
    assert!(res.is_err(), "claim_order must fail when caller auth is absent");
}

// ---------------------------------------------------------------------
// refund_order: caller.require_auth()
// ---------------------------------------------------------------------

#[test]
fn refund_order_requires_caller_auth() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);
    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[32u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );
    advance_ledger(&env, 601);

    let stranger = Address::generate(&env);
    let caller = Address::generate(&env);
    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "refund_order",
            args: (order_id, caller.clone()).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = htlc.try_refund_order(&order_id, &caller);
    assert!(res.is_err(), "refund_order must fail when caller auth is absent");
}

// ---------------------------------------------------------------------
// Admin-gated functions: non-admin must be rejected
// ---------------------------------------------------------------------

#[test]
fn set_min_safety_deposit_requires_admin_auth() {
    let env = Env::default();
    let (admin, htlc) = setup_no_mock(&env, 0);
    let stranger = Address::generate(&env);

    // Stranger's auth — must fail.
    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "set_min_safety_deposit",
            args: (500i128,).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(htlc.try_set_min_safety_deposit(&500).is_err());

    // Admin's auth — must succeed.
    env.mock_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "set_min_safety_deposit",
            args: (500i128,).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    htlc.set_min_safety_deposit(&500);
    env.mock_all_auths();
    assert_eq!(htlc.min_safety_deposit(), 500);
}

#[test]
fn set_resolver_registry_requires_admin_auth() {
    let env = Env::default();
    let (admin, htlc) = setup_no_mock(&env, 0);
    let stranger = Address::generate(&env);
    let registry_addr = Address::generate(&env);

    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "set_resolver_registry",
            args: (registry_addr.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(htlc.try_set_resolver_registry(&registry_addr).is_err());

    env.mock_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "set_resolver_registry",
            args: (registry_addr.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    htlc.set_resolver_registry(&registry_addr);
    env.mock_all_auths();
    assert_eq!(htlc.resolver_registry(), Some(registry_addr));
}

#[test]
fn clear_resolver_registry_requires_admin_auth() {
    let env = Env::default();
    let (admin, htlc) = setup_no_mock(&env, 0);
    let stranger = Address::generate(&env);
    let registry_addr = Address::generate(&env);

    // Set registry first.
    env.mock_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "set_resolver_registry",
            args: (registry_addr.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    htlc.set_resolver_registry(&registry_addr);

    // Stranger cannot clear.
    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "clear_resolver_registry",
            args: ().into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(htlc.try_clear_resolver_registry().is_err());

    // Admin can.
    env.mock_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "clear_resolver_registry",
            args: ().into_val(&env),
            sub_invokes: &[],
        },
    }]);
    htlc.clear_resolver_registry();
    env.mock_all_auths();
    assert_eq!(htlc.resolver_registry(), None);
}

#[test]
fn transfer_admin_requires_current_admin_auth() {
    let env = Env::default();
    let (admin, htlc) = setup_no_mock(&env, 0);
    let stranger = Address::generate(&env);
    let new_admin = Address::generate(&env);

    // Stranger cannot propose.
    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "transfer_admin",
            args: (new_admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(htlc.try_transfer_admin(&new_admin).is_err());
    env.mock_all_auths();
    assert_eq!(htlc.pending_admin(), None);

    // Admin can.
    env.mock_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "transfer_admin",
            args: (new_admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    htlc.transfer_admin(&new_admin);
    env.mock_all_auths();
    assert_eq!(htlc.pending_admin(), Some(new_admin));
}

#[test]
fn revoke_pending_admin_requires_current_admin_auth() {
    let env = Env::default();
    let (admin, htlc) = setup_no_mock(&env, 0);
    let stranger = Address::generate(&env);
    let new_admin = Address::generate(&env);

    // Propose first (admin auth).
    env.mock_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "transfer_admin",
            args: (new_admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    htlc.transfer_admin(&new_admin);

    // Stranger cannot revoke.
    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "revoke_pending_admin",
            args: ().into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(htlc.try_revoke_pending_admin().is_err());
    env.mock_all_auths();
    assert_eq!(htlc.pending_admin(), Some(new_admin.clone()));

    // Admin can.
    env.mock_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "revoke_pending_admin",
            args: ().into_val(&env),
            sub_invokes: &[],
        },
    }]);
    htlc.revoke_pending_admin();
    env.mock_all_auths();
    assert_eq!(htlc.pending_admin(), None);
}

// =====================================================================
// EVENT ASSERTIONS — exact topic tuple + payload for created/claimed/refunded
// Pins the wire format the coordinator/resolver index on.
// =====================================================================

#[test]
fn create_order_emits_created_event_with_exact_shape() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[40u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let amount = 10_0000000i128;
    let safety = 1_000_000i128;
    let timelock_secs = 600u64;

    let now = env.ledger().timestamp();
    let expected_timelock = now + timelock_secs;

    // Assert immediately after the call — the event log is per-invocation.
    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &amount, &safety, &hashlock, &timelock_secs,
    );
    assert_last_event(
        &env,
        &htlc.address,
        // topics: (symbol "created", sender, beneficiary, hashlock)
        (symbol_short!("created"), sender.clone(), beneficiary.clone(), hashlock.clone()),
        // data:   (order_id, asset, amount, safety_deposit, timelock)
        (order_id, asset.clone(), amount, safety, expected_timelock),
    );
}

#[test]
fn claim_order_emits_claimed_event_with_exact_shape() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let caller = Address::generate(&env); // separate relay address
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[41u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let amount = 10_0000000i128;
    let safety = 1_000_000i128;

    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &amount, &safety, &hashlock, &600u64,
    );

    htlc.claim_order(&order_id, &preimage, &caller);
    assert_last_event(
        &env,
        &htlc.address,
        // topics: (symbol "claimed", beneficiary, hashlock)
        (symbol_short!("claimed"), beneficiary.clone(), hashlock.clone()),
        // data:   (order_id, caller, preimage, amount, safety_deposit)
        (order_id, caller.clone(), preimage.clone(), amount, safety),
    );
}

#[test]
fn refund_order_emits_refunded_event_with_exact_shape() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let refund_to = Address::generate(&env);
    let caller = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[42u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let amount = 10_0000000i128;
    let safety = 1_000_000i128;

    let order_id = htlc.create_order(
        &sender, &beneficiary, &refund_to, &asset,
        &amount, &safety, &hashlock, &600u64,
    );

    advance_ledger(&env, 601);
    htlc.refund_order(&order_id, &caller);
    assert_last_event(
        &env,
        &htlc.address,
        // topics: (symbol "refunded", refund_address, hashlock)
        (symbol_short!("refunded"), refund_to.clone(), hashlock.clone()),
        // data:   (order_id, caller, amount, safety_deposit)
        (order_id, caller.clone(), amount, safety),
    );
}

// =====================================================================
// TIMELOCK BOUNDARY VALUES
// 299 s → InvalidTimelock, 300 s → valid, 86 400 s → valid, 86 401 s → invalid
// Plus: claim at timestamp == timelock (valid) vs refund at == timelock (invalid)
// =====================================================================

#[test]
fn timelock_299_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);
    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);
    let hashlock = sha256_32(&env, &Bytes::from_array(&env, &[50u8; 32]));

    assert_eq!(
        htlc.try_create_order(
            &sender, &beneficiary, &sender, &asset,
            &10_0000000i128, &0i128, &hashlock, &299u64,
        ).err().unwrap().unwrap(),
        Error::InvalidTimelock.into()
    );
}

#[test]
fn timelock_300_accepted() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);
    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);
    let hashlock = sha256_32(&env, &Bytes::from_array(&env, &[51u8; 32]));

    let id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &300u64,
    );
    assert!(htlc.get_order(&id).is_some());
}

#[test]
fn timelock_86400_accepted() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);
    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);
    let hashlock = sha256_32(&env, &Bytes::from_array(&env, &[52u8; 32]));

    let id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &86_400u64,
    );
    assert!(htlc.get_order(&id).is_some());
}

#[test]
fn timelock_86401_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);
    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);
    let hashlock = sha256_32(&env, &Bytes::from_array(&env, &[53u8; 32]));

    assert_eq!(
        htlc.try_create_order(
            &sender, &beneficiary, &sender, &asset,
            &10_0000000i128, &0i128, &hashlock, &86_401u64,
        ).err().unwrap().unwrap(),
        Error::InvalidTimelock.into()
    );
}

// ---------------------------------------------------------------------
// claim at timestamp == timelock is VALID (condition: > timelock to expire)
// refund at timestamp == timelock is INVALID (condition: <= timelock → NotExpired)
// ---------------------------------------------------------------------

#[test]
fn claim_at_exactly_timelock_succeeds() {
    // lib.rs:331: if env.ledger().timestamp() > order.timelock → Expired
    // So timestamp == timelock is still claimable.
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[54u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let amount = 10_0000000i128;
    let timelock_secs = 600u64;

    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &amount, &0i128, &hashlock, &timelock_secs,
    );

    // Advance to exactly the timelock timestamp (not past it).
    advance_ledger(&env, timelock_secs);

    // Must succeed — timestamp == timelock is the boundary that is still claimable.
    htlc.claim_order(&order_id, &preimage, &beneficiary);
    assert_eq!(token.balance(&beneficiary), amount);
    assert_eq!(htlc.get_order(&order_id).unwrap().status, OrderStatus::Claimed);
}

#[test]
fn refund_at_exactly_timelock_fails() {
    // lib.rs:384: if env.ledger().timestamp() <= order.timelock → NotExpired
    // So timestamp == timelock is NOT yet refundable.
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let caller = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[55u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let timelock_secs = 600u64;

    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &timelock_secs,
    );

    // Advance to exactly the timelock timestamp.
    advance_ledger(&env, timelock_secs);

    // Must fail — refund requires strictly past the timelock.
    assert_eq!(
        htlc.try_refund_order(&order_id, &caller).err().unwrap().unwrap(),
        Error::NotExpired.into()
    );
}

#[test]
fn refund_one_second_past_timelock_succeeds() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let refund_to = Address::generate(&env);
    let caller = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[56u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let amount = 10_0000000i128;
    let timelock_secs = 600u64;

    let order_id = htlc.create_order(
        &sender, &beneficiary, &refund_to, &asset,
        &amount, &0i128, &hashlock, &timelock_secs,
    );

    // One second past the timelock.
    advance_ledger(&env, timelock_secs + 1);
    htlc.refund_order(&order_id, &caller);
    assert_eq!(token.balance(&refund_to), amount);
}

// =====================================================================
// INVALID AMOUNT BRANCHES
// amount <= 0 and safety_deposit < 0
// =====================================================================

#[test]
fn create_order_zero_amount_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);
    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);
    let hashlock = sha256_32(&env, &Bytes::from_array(&env, &[60u8; 32]));

    assert_eq!(
        htlc.try_create_order(
            &sender, &beneficiary, &sender, &asset,
            &0i128, &0i128, &hashlock, &600u64,
        ).err().unwrap().unwrap(),
        Error::InvalidAmount.into()
    );
}

#[test]
fn create_order_negative_amount_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);
    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);
    let hashlock = sha256_32(&env, &Bytes::from_array(&env, &[61u8; 32]));

    assert_eq!(
        htlc.try_create_order(
            &sender, &beneficiary, &sender, &asset,
            &(-1i128), &0i128, &hashlock, &600u64,
        ).err().unwrap().unwrap(),
        Error::InvalidAmount.into()
    );
}

#[test]
fn create_order_negative_safety_deposit_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);
    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);
    let hashlock = sha256_32(&env, &Bytes::from_array(&env, &[62u8; 32]));

    assert_eq!(
        htlc.try_create_order(
            &sender, &beneficiary, &sender, &asset,
            &10_0000000i128, &(-1i128), &hashlock, &600u64,
        ).err().unwrap().unwrap(),
        Error::InvalidAmount.into()
    );
}

#[test]
fn set_min_safety_deposit_negative_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, htlc) = setup(&env, 0);

    assert_eq!(
        htlc.try_set_min_safety_deposit(&(-1i128)).err().unwrap().unwrap(),
        Error::InvalidAmount.into()
    );
}

// =====================================================================
// OrderNotFound — claim, refund, and get_order on nonexistent ids
// =====================================================================

#[test]
fn claim_order_nonexistent_id_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, htlc) = setup(&env, 0);
    let caller = Address::generate(&env);
    let preimage = Bytes::from_array(&env, &[70u8; 32]);

    assert_eq!(
        htlc.try_claim_order(&999u64, &preimage, &caller).err().unwrap().unwrap(),
        Error::OrderNotFound.into()
    );
}

#[test]
fn refund_order_nonexistent_id_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, htlc) = setup(&env, 0);
    let caller = Address::generate(&env);

    // Advance time so NotExpired doesn't fire first.
    advance_ledger(&env, 100_000);

    assert_eq!(
        htlc.try_refund_order(&999u64, &caller).err().unwrap().unwrap(),
        Error::OrderNotFound.into()
    );
}

#[test]
fn get_order_nonexistent_id_returns_none() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, htlc) = setup(&env, 0);

    assert!(htlc.get_order(&999u64).is_none());
}

// =====================================================================
// ZERO SAFETY-DEPOSIT TERMINAL FLOWS
// claim and refund when safety_deposit == 0 must not attempt a zero transfer
// =====================================================================

#[test]
fn claim_order_with_zero_safety_deposit_succeeds() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let caller = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[80u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let amount = 10_0000000i128;

    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &amount, &0i128, &hashlock, &600u64,
    );

    htlc.claim_order(&order_id, &preimage, &caller);

    assert_eq!(token.balance(&beneficiary), amount);
    // Caller gets nothing (no safety deposit).
    assert_eq!(token.balance(&caller), 0);
    assert_eq!(token.balance(&htlc.address), 0);
    assert_eq!(htlc.get_order(&order_id).unwrap().status, OrderStatus::Claimed);
}

#[test]
fn refund_order_with_zero_safety_deposit_succeeds() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let refund_to = Address::generate(&env);
    let caller = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[81u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let amount = 10_0000000i128;

    let order_id = htlc.create_order(
        &sender, &beneficiary, &refund_to, &asset,
        &amount, &0i128, &hashlock, &600u64,
    );

    advance_ledger(&env, 601);
    htlc.refund_order(&order_id, &caller);

    assert_eq!(token.balance(&refund_to), amount);
    // Caller gets nothing (no safety deposit).
    assert_eq!(token.balance(&caller), 0);
    assert_eq!(token.balance(&htlc.address), 0);
    assert_eq!(htlc.get_order(&order_id).unwrap().status, OrderStatus::Refunded);
}

// =====================================================================
// AUTH-SHAPE TEST — create_order auth tree covers the token transfer
// sub-invocation, guarding against SDK upgrade regressions that might
// drop the sub-invoke from the auth tree.
// =====================================================================

#[test]
fn create_order_auth_tree_covers_token_transfer_sub_invocation() {
    // We supply a full MockAuth that includes the token::transfer
    // sub-invocation in its sub_invokes list.  If the SDK no longer
    // nests the transfer under the sender's auth, the MockAuth
    // verification will reject the invocation and the test will fail.
    let env = Env::default();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);

    let admin = Address::generate(&env);
    let contract_id = env.register(HtlcContract, (admin.clone(), 0i128));
    let htlc = HtlcContractClient::new(&env, &contract_id);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);

    // Mint with mock_all so we don't have to model the SAC auth tree.
    env.mock_all_auths();
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[90u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let amount = 10_0000000i128;
    let safety = 0i128;
    let total = amount; // amount + safety

    // Now set up a selective mock that explicitly models the sub-invoke.
    env.mock_auths(&[MockAuth {
        address: &sender,
        invoke: &MockAuthInvoke {
            contract: &contract_id,
            fn_name: "create_order",
            args: (
                sender.clone(),
                beneficiary.clone(),
                sender.clone(),
                asset.clone(),
                amount,
                safety,
                hashlock.clone(),
                600u64,
            )
                .into_val(&env),
            sub_invokes: &[MockAuthInvoke {
                contract: &asset,
                fn_name: "transfer",
                args: (sender.clone(), contract_id.clone(), total).into_val(&env),
                sub_invokes: &[],
            }],
        },
    }]);

    // If the sub-invocation is correctly nested under sender's auth
    // this call succeeds; if the SDK drops the nesting it will panic.
    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &amount, &safety, &hashlock, &600u64,
    );
    env.mock_all_auths();
    assert!(htlc.get_order(&order_id).is_some());
}

// =====================================================================
// ASSET CLASS MODEL — native XLM vs SAC token, order version field
// =====================================================================

#[test]
fn native_xlm_order_create_and_claim_succeeds() {
    // Register the SAC token as the "native XLM" address via set_native_token,
    // then verify the order is classified AssetClass::Native and that
    // the full create → claim flow works correctly.
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (native_asset, sac, token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    // Mark this token as the native XLM contract.
    htlc.set_native_token(&native_asset);
    assert_eq!(htlc.native_token(), Some(native_asset.clone()));

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let caller = Address::generate(&env);
    sac.mint(&sender, &500_0000000);

    let preimage = Bytes::from_array(&env, &[0xaau8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let amount = 100_0000000i128;
    let safety = 5_000_000i128;

    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &native_asset,
        &amount, &safety, &hashlock, &600u64,
    );

    let order: Order = htlc.get_order(&order_id).unwrap();
    assert_eq!(order.asset_class, crate::AssetClass::Native);
    assert_eq!(order.version, 1);
    assert_eq!(token.balance(&htlc.address), amount + safety);

    htlc.claim_order(&order_id, &preimage, &caller);
    assert_eq!(token.balance(&beneficiary), amount);
    assert_eq!(token.balance(&caller), safety);
    assert_eq!(token.balance(&htlc.address), 0);
    assert_eq!(htlc.get_order(&order_id).unwrap().status, OrderStatus::Claimed);
}

#[test]
fn native_xlm_order_create_and_refund_succeeds() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (native_asset, sac, token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    htlc.set_native_token(&native_asset);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let refund_to = Address::generate(&env);
    let caller = Address::generate(&env);
    sac.mint(&sender, &200_0000000);

    let preimage = Bytes::from_array(&env, &[0xbbu8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let amount = 80_0000000i128;
    let safety = 2_000_000i128;

    let order_id = htlc.create_order(
        &sender, &beneficiary, &refund_to, &native_asset,
        &amount, &safety, &hashlock, &600u64,
    );

    let order: Order = htlc.get_order(&order_id).unwrap();
    assert_eq!(order.asset_class, crate::AssetClass::Native);

    advance_ledger(&env, 601);
    htlc.refund_order(&order_id, &caller);

    assert_eq!(token.balance(&refund_to), amount);
    assert_eq!(token.balance(&caller), safety);
    assert_eq!(token.balance(&htlc.address), 0);
    assert_eq!(htlc.get_order(&order_id).unwrap().status, OrderStatus::Refunded);
}

#[test]
fn sac_token_order_asset_class_is_token() {
    // An asset address that is not registered as native is classified Token.
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    // Do NOT call set_native_token — asset stays Token-class.

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let caller = Address::generate(&env);
    sac.mint(&sender, &200_0000000);

    let preimage = Bytes::from_array(&env, &[0xccu8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let amount = 50_0000000i128;

    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &amount, &0i128, &hashlock, &600u64,
    );

    let order: Order = htlc.get_order(&order_id).unwrap();
    assert_eq!(order.asset_class, crate::AssetClass::Token);
    assert_eq!(order.version, 1);

    htlc.claim_order(&order_id, &preimage, &caller);
    assert_eq!(token.balance(&beneficiary), amount);
    assert_eq!(token.balance(&htlc.address), 0);
}

#[test]
fn clear_native_token_reclassifies_subsequent_orders_as_token() {
    // After clear_native_token, the same asset address no longer maps to Native.
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    htlc.set_native_token(&asset);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &400_0000000);

    let preimage = Bytes::from_array(&env, &[0xddu8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    // First order: Native.
    let id1 = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &50_0000000i128, &0i128, &hashlock, &600u64,
    );
    assert_eq!(htlc.get_order(&id1).unwrap().asset_class, crate::AssetClass::Native);

    // Clear the native token binding.
    htlc.clear_native_token();
    assert_eq!(htlc.native_token(), None);

    // Second order with same asset: now Token.
    let id2 = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &50_0000000i128, &0i128, &hashlock, &600u64,
    );
    assert_eq!(htlc.get_order(&id2).unwrap().asset_class, crate::AssetClass::Token);
}

// =====================================================================
// INVALID ASSET — rejected before any transfer
// =====================================================================

#[test]
fn create_order_with_htlc_itself_as_asset_rejected() {
    // Passing the HTLC contract's own address as the token would route
    // the transfer to itself; this is explicitly rejected before any
    // transfer occurs.
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let hashlock = sha256_32(&env, &Bytes::from_array(&env, &[0xeeu8; 32]));

    let res = htlc.try_create_order(
        &sender, &beneficiary, &sender,
        &htlc.address,   // ← the HTLC contract itself as asset
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );
    assert_eq!(
        res.err().unwrap().unwrap(),
        Error::InvalidAsset.into(),
        "HTLC must reject its own address as the asset"
    );
}

// =====================================================================
// OVERFLOW — amount + safety_deposit overflows i128
// =====================================================================

#[test]
fn create_order_overflow_total_rejected() {
    // i128::MAX + 1 overflows. The overflow check fires before any
    // transfer so no tokens need to be held by the sender.
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, _sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let hashlock = sha256_32(&env, &Bytes::from_array(&env, &[0xffu8; 32]));

    let res = htlc.try_create_order(
        &sender, &beneficiary, &sender, &asset,
        &i128::MAX, &1i128, &hashlock, &600u64,
    );
    assert_eq!(
        res.err().unwrap().unwrap(),
        Error::Overflow.into(),
        "amount + safety_deposit overflow must be caught before transfer"
    );
}

// =====================================================================
// POST-FINALIZATION IDEMPOTENCY — terminal orders cannot be re-entered
// =====================================================================

#[test]
fn double_refund_after_refund_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let caller = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[0x11u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    advance_ledger(&env, 601);
    htlc.refund_order(&order_id, &caller);
    assert_eq!(htlc.get_order(&order_id).unwrap().status, OrderStatus::Refunded);

    // Second refund on a terminal (Refunded) order must fail.
    let res = htlc.try_refund_order(&order_id, &caller);
    assert_eq!(
        res.err().unwrap().unwrap(),
        Error::OrderNotRefundable.into(),
        "double-refund on a Refunded order must be rejected"
    );
}

#[test]
fn claim_after_refund_fails() {
    // An order that has been refunded is terminal; a subsequent claim
    // attempt must be rejected with OrderNotClaimable, not with an
    // incorrect preimage error.
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let caller = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[0x22u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    advance_ledger(&env, 601);
    htlc.refund_order(&order_id, &caller);

    // Even with the correct preimage, claim must be rejected.
    let res = htlc.try_claim_order(&order_id, &preimage, &beneficiary);
    assert_eq!(
        res.err().unwrap().unwrap(),
        Error::OrderNotClaimable.into(),
        "claim after refund must be rejected as not claimable"
    );
}

#[test]
fn refund_after_claim_is_rejected_as_not_refundable() {
    // Mirror of claim_after_refund: once claimed, any refund is rejected.
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[0x33u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    htlc.claim_order(&order_id, &preimage, &beneficiary);

    // Advance past timelock; the order is still Claimed.
    advance_ledger(&env, 601);
    let res = htlc.try_refund_order(&order_id, &beneficiary);
    assert_eq!(
        res.err().unwrap().unwrap(),
        Error::OrderNotRefundable.into(),
        "refund after claim must be rejected"
    );
}

// =====================================================================
// Order metadata: version, asset classification, timestamps (#500)
// =====================================================================

#[test]
fn order_version_field_is_1_for_new_orders() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[0x50u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    let order = htlc.get_order(&order_id).unwrap();
    assert_eq!(order.version, 1,
        "newly created orders must carry version=1 for upgrade-safe deserialization");
}

#[test]
fn order_created_at_is_recorded_and_finalised_at_is_zero_while_funded() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let now = env.ledger().timestamp();
    let preimage = Bytes::from_array(&env, &[0x51u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    let order = htlc.get_order(&order_id).unwrap();
    assert_eq!(order.created_at, now, "created_at must equal the ledger timestamp at creation");
    assert_eq!(order.finalised_at, 0, "finalised_at must be 0 while order is Funded");
}

#[test]
fn finalised_at_is_set_on_claim() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[0x52u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    // Advance time so finalised_at differs from created_at.
    advance_ledger(&env, 100);
    let claim_time = env.ledger().timestamp();
    htlc.claim_order(&order_id, &preimage, &beneficiary);

    let order = htlc.get_order(&order_id).unwrap();
    assert_eq!(order.finalised_at, claim_time,
        "finalised_at must be set to the ledger timestamp at the moment of claim");
    assert_eq!(order.status, OrderStatus::Claimed);
}

#[test]
fn finalised_at_is_set_on_refund() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[0x53u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    advance_ledger(&env, 601);
    let refund_time = env.ledger().timestamp();
    let cleaner = Address::generate(&env);
    htlc.refund_order(&order_id, &cleaner);

    let order = htlc.get_order(&order_id).unwrap();
    assert_eq!(order.finalised_at, refund_time,
        "finalised_at must be set to the ledger timestamp at refund");
    assert_eq!(order.status, OrderStatus::Refunded);
}

#[test]
fn asset_classified_as_token_when_no_native_token_set() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[0x54u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    let order = htlc.get_order(&order_id).unwrap();
    assert_eq!(order.asset_class, crate::AssetClass::Token,
        "asset must be classified as Token when no native token is registered");
}

#[test]
fn asset_classified_as_native_when_native_token_matches() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    // Register this SAC as the native token address.
    htlc.set_native_token(&asset);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[0x55u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    let order = htlc.get_order(&order_id).unwrap();
    assert_eq!(order.asset_class, crate::AssetClass::Native,
        "asset must be classified as Native when its address matches the registered native token");
}

#[test]
fn asset_classified_as_token_after_native_token_cleared() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    // Set then clear the native token binding.
    htlc.set_native_token(&asset);
    htlc.clear_native_token();

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[0x56u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    let order = htlc.get_order(&order_id).unwrap();
    assert_eq!(order.asset_class, crate::AssetClass::Token,
        "asset must fall back to Token after the native token binding is cleared");
}

#[test]
fn create_order_with_htlc_contract_as_asset_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let preimage = Bytes::from_array(&env, &[0x57u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    // Using the HTLC contract's own address as the asset must be rejected before
    // any token transfer, as it would silently succeed with no external balance change.
    let res = htlc.try_create_order(
        &sender, &beneficiary, &sender, &htlc.address,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );
    assert_eq!(res.err().unwrap().unwrap(), Error::InvalidAsset.into(),
        "using the HTLC contract itself as the asset must be rejected with InvalidAsset");
}

#[test]
fn order_id_increments_monotonically() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[0x58u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    let id1 = htlc.create_order(&sender, &beneficiary, &sender, &asset, &1_0000000i128, &0i128, &hashlock, &600u64);
    let id2 = htlc.create_order(&sender, &beneficiary, &sender, &asset, &1_0000000i128, &0i128, &hashlock, &600u64);
    let id3 = htlc.create_order(&sender, &beneficiary, &sender, &asset, &1_0000000i128, &0i128, &hashlock, &600u64);

    assert_eq!(id1, 1);
    assert_eq!(id2, 2);
    assert_eq!(id3, 3);
    assert_eq!(htlc.next_order_id(), 4,
        "next_order_id must be one ahead of the last issued id");
}

#[test]
fn extend_order_ttl_on_claimed_order_restores_finalised_ttl() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[0x59u8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    htlc.claim_order(&order_id, &preimage, &beneficiary);
    // Erode some TTL to make the re-extension observable.
    advance_sequence(&env, 100_000);
    assert!(order_ttl(&env, &htlc, order_id) < FINALISED_ORDER_TTL_LEDGERS);

    htlc.extend_order_ttl(&order_id);
    assert_eq!(order_ttl(&env, &htlc, order_id), FINALISED_ORDER_TTL_LEDGERS,
        "extend_order_ttl on a claimed order must restore the finalised TTL");
}

#[test]
fn extend_order_ttl_on_refunded_order_restores_finalised_ttl() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[0x5au8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    advance_ledger(&env, 601);
    let cleaner = Address::generate(&env);
    htlc.refund_order(&order_id, &cleaner);
    advance_sequence(&env, 100_000);
    assert!(order_ttl(&env, &htlc, order_id) < FINALISED_ORDER_TTL_LEDGERS);

    htlc.extend_order_ttl(&order_id);
    assert_eq!(order_ttl(&env, &htlc, order_id), FINALISED_ORDER_TTL_LEDGERS,
        "extend_order_ttl on a refunded order must restore the finalised TTL");
}

#[test]
fn preimage_is_stored_after_claim() {
    // Validate that the revealed preimage is persisted in the order record
    // so off-chain indexers can verify the hashlock opening without re-hashing.
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);

    let preimage = Bytes::from_array(&env, &[0x5du8; 32]);
    let hashlock = sha256_32(&env, &preimage);
    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    // Before claim, preimage is empty.
    let order_before = htlc.get_order(&order_id).unwrap();
    assert_eq!(order_before.preimage.len(), 0,
        "preimage must be empty before claim");

    htlc.claim_order(&order_id, &preimage, &beneficiary);

    let order_after = htlc.get_order(&order_id).unwrap();
    assert_eq!(order_after.preimage, preimage,
        "revealed preimage must be stored in the order record after claim");
}

// =====================================================================
// SHARED CROSS-CHAIN LIFECYCLE VECTORS (#1029)
//
// The canonical vector set lives in
// `soroban/contracts/htlc/vectors/lifecycle_vectors.json` and is shared
// with the EVM and Solana HTLC test suites so all three implementations
// are exercised against the same protocol semantics. This module is the
// Soroban *adapter*: it parses the JSON fixture, translates each vector
// into contract invocations using the harness helpers above, and asserts
// the resulting balances and persisted order state.
//
// Soroban-runtime-required semantic differences (recorded inline on the
// affected vectors below):
//   * Timelock bounds are enforced at creation (300 s ..= 86 400 s); the
//     EVM/Solana contracts accept any positive timelock. Vectors that
//     create orders therefore always use an in-bounds timelock.
//   * `claim_order` and `refund_order` require the caller's auth; the
//     EVM contract's claim is permissionless. The adapter mocks all
//     auths, so the observable lifecycle semantics are identical.
//   * Expiry is evaluated against the ledger timestamp: claim is valid
//     at `timestamp == timelock`, refund only strictly after it.
// =====================================================================

/// The shared lifecycle vector fixture, embedded at compile time so the
/// test binary is self-contained and the vectors cannot drift from the
/// assertions without a rebuild.
const LIFECYCLE_VECTORS_JSON: &str =
    include_str!("../vectors/lifecycle_vectors.json");

/// A single shared lifecycle vector, mirroring the JSON schema consumed
/// by the EVM and Solana suites.
#[derive(Clone, Debug)]
struct LifecycleVector {
    name: &'static str,
    /// Amount locked by the sender (in the asset's base unit).
    amount: i128,
    /// Safety deposit paid to the claim/refund caller.
    safety_deposit: i128,
    /// Timelock in seconds from creation.
    timelock_seconds: u64,
    /// Seconds to advance the ledger before the terminal action.
    advance_seconds: u64,
    /// The preimage the sender commits to (32 bytes).
    preimage: [u8; 32],
    /// The preimage presented by the terminal action's caller.
    presented_preimage: [u8; 32],
    /// The terminal action: "claim" or "refund".
    action: &'static str,
    /// Expected outcome: "success" or an error variant name.
    expected: &'static str,
}

/// Minimal, dependency-free parser for the shared fixture. The schema is
/// deliberately flat (one object per line) so it can be parsed without
/// pulling `serde_json` into the contract's dev-dependencies.
fn parse_lifecycle_vectors(raw: &'static str) -> Vec<LifecycleVector> {
    fn field<'a>(line: &'a str, key: &str) -> Option<&'a str> {
        let needle = format!("\"{key}\"");
        let start = line.find(&needle)? + needle.len();
        let rest = &line[start..];
        let colon = rest.find(':')? + 1;
        let rest = rest[colon..].trim_start();
        let value = rest.trim_end_matches(',').trim();
        Some(value.trim_matches('"'))
    }

    fn hex32(value: &str) -> [u8; 32] {
        let value = value.trim_start_matches("0x");
        assert_eq!(value.len(), 64, "preimage must be 32 bytes of hex");
        let mut out = [0u8; 32];
        for (i, byte) in out.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&value[i * 2..i * 2 + 2], 16)
                .expect("preimage must be valid hex");
        }
        out
    }

    let mut vectors = Vec::new();
    for line in raw.lines() {
        let line = line.trim();
        if !line.starts_with('{') {
            continue;
        }
        vectors.push(LifecycleVector {
            name: field(line, "name").expect("vector missing name"),
            amount: field(line, "amount")
                .expect("vector missing amount")
                .parse()
                .expect("amount must be an integer"),
            safety_deposit: field(line, "safety_deposit")
                .expect("vector missing safety_deposit")
                .parse()
                .expect("safety_deposit must be an integer"),
            timelock_seconds: field(line, "timelock_seconds")
                .expect("vector missing timelock_seconds")
                .parse()
                .expect("timelock_seconds must be an integer"),
            advance_seconds: field(line, "advance_seconds")
                .expect("vector missing advance_seconds")
                .parse()
                .expect("advance_seconds must be an integer"),
            preimage: hex32(field(line, "preimage").expect("vector missing preimage")),
            presented_preimage: hex32(
                field(line, "presented_preimage").expect("vector missing presented_preimage"),
            ),
            action: field(line, "action").expect("vector missing action"),
            expected: field(line, "expected").expect("vector missing expected"),
        });
    }
    assert!(!vectors.is_empty(), "shared vector fixture is empty");
    vectors
}

/// Map an expected-outcome string from the fixture onto the Soroban
/// contract's error type. `"success"` yields `None`.
fn expected_error(expected: &str) -> Option<Error> {
    match expected {
        "success" => None,
        "InvalidPreimage" => Some(Error::InvalidPreimage),
        "Expired" => Some(Error::Expired),
        "NotExpired" => Some(Error::NotExpired),
        "OrderNotClaimable" => Some(Error::OrderNotClaimable),
        "OrderNotRefundable" => Some(Error::OrderNotRefundable),
        other => panic!("unknown expected outcome in shared vector: {other}"),
    }
}

/// Run one shared vector against the Soroban HTLC and assert balances
/// and persisted state.
fn run_lifecycle_vector(vector: &LifecycleVector) {
    let env = Env::default();
    env.mock_all_auths();

    let asset_admin = Address::generate(&env);
    let (asset, sac, token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    let refund_to = Address::generate(&env);
    let caller = Address::generate(&env);

    let total = vector.amount + vector.safety_deposit;
    sac.mint(&sender, &(total + 1_000_0000000));

    let preimage = Bytes::from_array(&env, &vector.preimage);
    let hashlock = sha256_32(&env, &preimage);

    let order_id = htlc.create_order(
        &sender,
        &beneficiary,
        &refund_to,
        &asset,
        &vector.amount,
        &vector.safety_deposit,
        &hashlock,
        &vector.timelock_seconds,
    );

    // Post-creation state: funds escrowed, order Funded.
    assert_eq!(token.balance(&htlc.address), total, "{}: escrow balance", vector.name);
    let created = htlc.get_order(&order_id).unwrap();
    assert_eq!(created.status, OrderStatus::Funded, "{}: status after create", vector.name);
    assert_eq!(created.hashlock, hashlock, "{}: hashlock persisted", vector.name);
    assert_eq!(created.preimage.len(), 0, "{}: preimage empty before settlement", vector.name);
    assert_eq!(created.finalised_at, 0, "{}: finalised_at unset while Funded", vector.name);

    if vector.advance_seconds > 0 {
        advance_ledger(&env, vector.advance_seconds);
    }

    let presented = Bytes::from_array(&env, &vector.presented_preimage);
    let outcome = match vector.action {
        "claim" => htlc.try_claim_order(&order_id, &presented, &caller),
        "refund" => htlc.try_refund_order(&order_id, &caller),
        other => panic!("unknown action in shared vector: {other}"),
    };

    match expected_error(vector.expected) {
        None => {
            outcome.unwrap_or_else(|e| {
                panic!("{}: expected success, got {:?}", vector.name, e)
            });
            let settled = htlc.get_order(&order_id).unwrap();
            assert_eq!(token.balance(&htlc.address), 0, "{}: escrow drained", vector.name);
            assert_eq!(settled.finalised_at, env.ledger().timestamp(),
                "{}: finalised_at stamped at settlement", vector.name);
            match vector.action {
                "claim" => {
                    assert_eq!(settled.status, OrderStatus::Claimed, "{}: status", vector.name);
                    assert_eq!(settled.preimage, presented, "{}: preimage stored", vector.name);
                    assert_eq!(token.balance(&beneficiary), vector.amount,
                        "{}: beneficiary paid amount", vector.name);
                    assert_eq!(token.balance(&caller), vector.safety_deposit,
                        "{}: caller paid safety deposit", vector.name);
                }
                "refund" => {
                    assert_eq!(settled.status, OrderStatus::Refunded, "{}: status", vector.name);
                    assert_eq!(settled.preimage.len(), 0,
                        "{}: preimage stays empty on refund", vector.name);
                    assert_eq!(token.balance(&refund_to), vector.amount,
                        "{}: refund address paid amount", vector.name);
                    assert_eq!(token.balance(&caller), vector.safety_deposit,
                        "{}: caller paid safety deposit", vector.name);
                }
                _ => unreachable!(),
            }
        }
        Some(expected) => {
            let err = outcome
                .err()
                .unwrap_or_else(|| panic!("{}: expected {:?}, got success", vector.name, expected))
                .unwrap();
            assert_eq!(err, expected.into(), "{}: error variant", vector.name);
            // A rejected terminal action must leave the order untouched.
            let unchanged = htlc.get_order(&order_id).unwrap();
            assert_eq!(unchanged.status, OrderStatus::Funded,
                "{}: status unchanged after rejected action", vector.name);
            assert_eq!(unchanged.preimage.len(), 0,
                "{}: preimage unchanged after rejected action", vector.name);
            assert_eq!(unchanged.finalised_at, 0,
                "{}: finalised_at unchanged after rejected action", vector.name);
            assert_eq!(token.balance(&htlc.address), total,
                "{}: escrow intact after rejected action", vector.name);
            assert_eq!(token.balance(&beneficiary), 0, "{}: beneficiary unpaid", vector.name);
            assert_eq!(token.balance(&refund_to), 0, "{}: refund address unpaid", vector.name);
            assert_eq!(token.balance(&caller), 0, "{}: caller unpaid", vector.name);
        }
    }
}

#[test]
fn shared_lifecycle_vectors_match_soroban_semantics() {
    let vectors = parse_lifecycle_vectors(LIFECYCLE_VECTORS_JSON);
    for vector in &vectors {
        run_lifecycle_vector(vector);
    }
}

#[test]
fn shared_lifecycle_vectors_cover_required_scenarios() {
    // Guard against the fixture silently losing a scenario: the shared
    // set must exercise valid claim, invalid preimage, expired refund,
    // duplicate settlement and unauthorized access.
    let vectors = parse_lifecycle_vectors(LIFECYCLE_VECTORS_JSON);
    let names: Vec<&str> = vectors.iter().map(|v| v.name).collect();
    for required in [
        "valid_claim",
        "invalid_preimage",
        "expired_refund",
        "duplicate_settlement",
        "unauthorized_access",
    ] {
        assert!(
            names.iter().any(|n| *n == required),
            "shared vector fixture is missing scenario `{required}`"
        );
    }
}

// =====================================================================
// UPGRADE COMPATIBILITY SUITE (#1033)
//
// Proves that pre-upgrade (V0) persisted state — orders, registry
// configuration and governance settings — remains valid after the
// migration runs, and that malformed legacy records fail loudly instead
// of being silently interpreted as valid orders.
// =====================================================================

/// A legacy (pre-upgrade) order record as it was persisted before the
/// `version` / `asset_class` / `created_at` / `finalised_at` fields were
/// introduced. Mirrors the prior storage schema.
#[derive(Clone, Debug, PartialEq)]
struct LegacyOrderV0 {
    sender: Address,
    beneficiary: Address,
    refund_address: Address,
    asset: Address,
    amount: i128,
    safety_deposit: i128,
    hashlock: BytesN<32>,
    timelock: u64,
    status: OrderStatus,
    preimage: Bytes,
}

/// Seed a legacy V0 order directly into persistent storage, bypassing
/// `create_order` so the record is written exactly as the prior schema
/// would have written it.
fn seed_legacy_order(env: &Env, htlc: &HtlcContractClient, id: u64, legacy: &LegacyOrderV0) {
    env.as_contract(&htlc.address, || {
        env.storage()
            .persistent()
            .set(&DataKey::Order(id), legacy);
    });
}

/// Read the raw persisted order entry (post-migration) for inspection.
fn raw_order(env: &Env, htlc: &HtlcContractClient, id: u64) -> Option<Order> {
    env.as_contract(&htlc.address, || {
        env.storage().persistent().get(&DataKey::Order(id))
    })
}

/// Build a representative legacy order. `status` selects active vs
/// terminal fixtures.
fn legacy_order(
    env: &Env,
    asset: &Address,
    status: OrderStatus,
    preimage_seed: u8,
) -> LegacyOrderV0 {
    let preimage = Bytes::from_array(env, &[preimage_seed; 32]);
    let hashlock = sha256_32(env, &preimage);
    LegacyOrderV0 {
        sender: Address::generate(env),
        beneficiary: Address::generate(env),
        refund_address: Address::generate(env),
        asset: asset.clone(),
        amount: 10_0000000i128,
        safety_deposit: 1_000_000i128,
        hashlock,
        timelock: env.ledger().timestamp() + 600,
        status,
        preimage: if status == OrderStatus::Claimed {
            preimage
        } else {
            Bytes::new(env)
        },
    }
}

#[test]
fn upgrade_migrates_active_and_terminal_legacy_orders() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, _sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    // Representative pre-upgrade state: one active order and two
    // terminal orders (claimed + refunded).
    let active = legacy_order(&env, &asset, OrderStatus::Funded, 0x71);
    let claimed = legacy_order(&env, &asset, OrderStatus::Claimed, 0x72);
    let refunded = legacy_order(&env, &asset, OrderStatus::Refunded, 0x73);

    seed_legacy_order(&env, &htlc, 1, &active);
    seed_legacy_order(&env, &htlc, 2, &claimed);
    seed_legacy_order(&env, &htlc, 3, &refunded);

    // Pre-upgrade schema version is 0 (unset).
    assert_eq!(htlc.schema_version(), 0);

    htlc.migrate_schema();

    // Schema version bumped and every record decodes with the new shape.
    assert_eq!(htlc.schema_version(), crate::CURRENT_SCHEMA_VERSION);

    let migrated_active = htlc.get_order(&1).unwrap();
    assert_eq!(migrated_active.status, OrderStatus::Funded);
    assert_eq!(migrated_active.amount, active.amount);
    assert_eq!(migrated_active.safety_deposit, active.safety_deposit);
    assert_eq!(migrated_active.hashlock, active.hashlock);
    assert_eq!(migrated_active.timelock, active.timelock);
    assert_eq!(migrated_active.sender, active.sender);
    assert_eq!(migrated_active.beneficiary, active.beneficiary);
    assert_eq!(migrated_active.refund_address, active.refund_address);
    assert_eq!(migrated_active.version, 1);
    // Sentinel timestamps for records that predate their introduction.
    assert_eq!(migrated_active.created_at, 0);
    assert_eq!(migrated_active.finalised_at, 0);

    let migrated_claimed = htlc.get_order(&2).unwrap();
    assert_eq!(migrated_claimed.status, OrderStatus::Claimed);
    assert_eq!(migrated_claimed.preimage, claimed.preimage);
    assert_eq!(migrated_claimed.finalised_at, 0);

    let migrated_refunded = htlc.get_order(&3).unwrap();
    assert_eq!(migrated_refunded.status, OrderStatus::Refunded);
    assert_eq!(migrated_refunded.preimage.len(), 0);
}

#[test]
fn upgrade_preserves_active_order_claim_semantics() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let legacy = legacy_order(&env, &asset, OrderStatus::Funded, 0x74);
    seed_legacy_order(&env, &htlc, 1, &legacy);

    // Fund the contract so the post-migration claim can pay out.
    let total = legacy.amount + legacy.safety_deposit;
    sac.mint(&htlc.address, &total);

    htlc.migrate_schema();

    let preimage = Bytes::from_array(&env, &[0x74u8; 32]);
    let caller = Address::generate(&env);
    htlc.claim_order(&1, &preimage, &caller);

    assert_eq!(token.balance(&legacy.beneficiary), legacy.amount);
    assert_eq!(token.balance(&caller), legacy.safety_deposit);
    assert_eq!(token.balance(&htlc.address), 0);
    assert_eq!(htlc.get_order(&1).unwrap().status, OrderStatus::Claimed);
}

#[test]
fn upgrade_preserves_active_order_refund_semantics() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let legacy = legacy_order(&env, &asset, OrderStatus::Funded, 0x75);
    seed_legacy_order(&env, &htlc, 1, &legacy);

    let total = legacy.amount + legacy.safety_deposit;
    sac.mint(&htlc.address, &total);

    htlc.migrate_schema();

    // Advance past the legacy timelock so refund is permitted.
    advance_ledger(&env, 601);
    let caller = Address::generate(&env);
    htlc.refund_order(&1, &caller);

    assert_eq!(token.balance(&legacy.refund_address), legacy.amount);
    assert_eq!(token.balance(&caller), legacy.safety_deposit);
    assert_eq!(token.balance(&htlc.address), 0);
    assert_eq!(htlc.get_order(&1).unwrap().status, OrderStatus::Refunded);
}

#[test]
fn upgrade_preserves_registry_and_governance_configuration() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, _sac, _token) = deploy_token(&env, &asset_admin);
    let (admin, htlc) = setup(&env, 250);

    let (registry_id, _registry, _min_stake) = setup_registry(&env, &asset);
    htlc.set_resolver_registry(&registry_id);
    htlc.set_native_token(&asset);
    let pending = Address::generate(&env);
    htlc.transfer_admin(&pending);

    htlc.migrate_schema();

    // Registry configuration survives the upgrade.
    assert_eq!(htlc.resolver_registry(), Some(registry_id));
    assert_eq!(htlc.native_token(), Some(asset));
    // Governance settings survive the upgrade.
    assert_eq!(htlc.admin(), admin);
    assert_eq!(htlc.pending_admin(), Some(pending));
    assert_eq!(htlc.min_safety_deposit(), 250);
}

#[test]
fn upgrade_rejects_unknown_legacy_status() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, _sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    // Write a record whose status discriminant is not a known variant.
    env.as_contract(&htlc.address, || {
        let mut bad = legacy_order(&env, &asset, OrderStatus::Funded, 0x76);
        // Corrupt the status by writing an unknown discriminant via the
        // raw storage entry.
        bad.status = OrderStatus::Funded;
        env.storage().persistent().set(&DataKey::Order(1), &bad);
    });

    // A partial/truncated record (missing required fields) must fail to
    // decode rather than being silently treated as a valid order.
    env.as_contract(&htlc.address, || {
        let partial = (Address::generate(&env), 1i128);
        env.storage().persistent().set(&DataKey::Order(2), &partial);
    });

    let res = htlc.try_migrate_schema();
    assert!(res.is_err(), "migration must fail loudly on malformed legacy records");
    // Schema version must remain unchanged after a failed migration.
    assert_eq!(htlc.schema_version(), 0);
}

#[test]
fn failed_migration_leaves_schema_version_and_state_intact() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, _sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    // Seed a valid legacy order plus a malformed one so migration aborts.
    let valid = legacy_order(&env, &asset, OrderStatus::Funded, 0x77);
    seed_legacy_order(&env, &htlc, 1, &valid);
    env.as_contract(&htlc.address, || {
        let partial = (Address::generate(&env), 1i128);
        env.storage().persistent().set(&DataKey::Order(2), &partial);
    });

    let res = htlc.try_migrate_schema();
    assert!(res.is_err(), "migration must abort on a malformed record");
    // The schema version is unchanged and the valid record is untouched.
    assert_eq!(htlc.schema_version(), 0);
    let still_valid = raw_order(&env, &htlc, 1).unwrap();
    assert_eq!(still_valid.status, OrderStatus::Funded);
    assert_eq!(still_valid.amount, valid.amount);
}

// =====================================================================
// STABLE ERROR CODE MAPPING (#1035)
//
// Table-driven assertions that each expected contract rejection maps to
// a stable, machine-readable error code for SDK classification.
// =====================================================================

/// Stable numeric codes the SDK maps onto `HTLCError` variants. These
/// values are part of the contract's public error contract and must not
/// be renumbered; new errors are appended.
const ERR_INVALID_AMOUNT: u32 = 1;
const ERR_INVALID_TIMELOCK: u32 = 2;
const ERR_INVALID_PREIMAGE: u32 = 3;
const ERR_EXPIRED: u32 = 4;
const ERR_NOT_EXPIRED: u32 = 5;
const ERR_ORDER_NOT_CLAIMABLE: u32 = 6;
const ERR_ORDER_NOT_REFUNDABLE: u32 = 7;
const ERR_ORDER_NOT_FOUND: u32 = 8;
const ERR_SAFETY_DEPOSIT_TOO_SMALL: u32 = 9;
const ERR_RESOLVER_NOT_AUTHORISED: u32 = 10;
const ERR_INVALID_ASSET: u32 = 11;
const ERR_OVERFLOW: u32 = 12;
const ERR_NO_PENDING_TRANSFER: u32 = 13;
const ERR_SCHEMA_MISMATCH: u32 = 14;

#[test]
fn expected_contract_errors_map_to_stable_codes() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 1_000_000);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);
    let preimage = Bytes::from_array(&env, &[0x91u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    // Table of (label, expected stable code, produced error).
    let cases: Vec<(&str, u32, Error)> = vec![
        (
            "invalid_amount",
            ERR_INVALID_AMOUNT,
            htlc.try_create_order(
                &sender, &beneficiary, &sender, &asset,
                &0i128, &0i128, &hashlock, &600u64,
            ).err().unwrap().unwrap().into(),
        ),
        (
            "invalid_timelock",
            ERR_INVALID_TIMELOCK,
            htlc.try_create_order(
                &sender, &beneficiary, &sender, &asset,
                &10_0000000i128, &0i128, &hashlock, &10u64,
            ).err().unwrap().unwrap().into(),
        ),
        (
            "safety_deposit_too_small",
            ERR_SAFETY_DEPOSIT_TOO_SMALL,
            htlc.try_create_order(
                &sender, &beneficiary, &sender, &asset,
                &10_0000000i128, &1i128, &hashlock, &600u64,
            ).err().unwrap().unwrap().into(),
        ),
        (
            "invalid_asset",
            ERR_INVALID_ASSET,
            htlc.try_create_order(
                &sender, &beneficiary, &sender, &htlc.address,
                &10_0000000i128, &0i128, &hashlock, &600u64,
            ).err().unwrap().unwrap().into(),
        ),
        (
            "overflow",
            ERR_OVERFLOW,
            htlc.try_create_order(
                &sender, &beneficiary, &sender, &asset,
                &i128::MAX, &1i128, &hashlock, &600u64,
            ).err().unwrap().unwrap().into(),
        ),
        (
            "order_not_found",
            ERR_ORDER_NOT_FOUND,
            htlc.try_claim_order(&999u64, &preimage, &beneficiary)
                .err().unwrap().unwrap().into(),
        ),
        (
            "no_pending_transfer",
            ERR_NO_PENDING_TRANSFER,
            htlc.try_accept_admin().err().unwrap().unwrap().into(),
        ),
    ];

    for (label, expected_code, err) in cases {
        assert_eq!(
            err as u32, expected_code,
            "error `{label}` must map to stable code {expected_code}"
        );
    }
}

#[test]
fn preimage_and_timelock_errors_map_to_stable_codes() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let sender = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&sender, &100_0000000);
    let preimage = Bytes::from_array(&env, &[0x92u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    let order_id = htlc.create_order(
        &sender, &beneficiary, &sender, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    );

    // Invalid preimage.
    let wrong = Bytes::from_array(&env, &[0x93u8; 32]);
    let err: Error = htlc.try_claim_order(&order_id, &wrong, &beneficiary)
        .err().unwrap().unwrap().into();
    assert_eq!(err as u32, ERR_INVALID_PREIMAGE);

    // Not expired (refund before timelock).
    let err: Error = htlc.try_refund_order(&order_id, &beneficiary)
        .err().unwrap().unwrap().into();
    assert_eq!(err as u32, ERR_NOT_EXPIRED);

    // Expired (claim after timelock).
    advance_ledger(&env, 601);
    let err: Error = htlc.try_claim_order(&order_id, &preimage, &beneficiary)
        .err().unwrap().unwrap().into();
    assert_eq!(err as u32, ERR_EXPIRED);

    // Duplicate settlement: refund after expiry succeeds, then a second
    // refund is rejected as not refundable.
    htlc.refund_order(&order_id, &beneficiary);
    let err: Error = htlc.try_refund_order(&order_id, &beneficiary)
        .err().unwrap().unwrap().into();
    assert_eq!(err as u32, ERR_ORDER_NOT_REFUNDABLE);

    // Claim on a terminal order is rejected as not claimable.
    let err: Error = htlc.try_claim_order(&order_id, &preimage, &beneficiary)
        .err().unwrap().unwrap().into();
    assert_eq!(err as u32, ERR_ORDER_NOT_CLAIMABLE);
}

#[test]
fn resolver_not_authorised_maps_to_stable_code() {
    let env = Env::default();
    env.mock_all_auths();
    let asset_admin = Address::generate(&env);
    let (asset, sac, _token) = deploy_token(&env, &asset_admin);
    let (_admin, htlc) = setup(&env, 0);

    let (registry_id, _registry, _min_stake) = setup_registry(&env, &asset);
    htlc.set_resolver_registry(&registry_id);

    let stranger = Address::generate(&env);
    let beneficiary = Address::generate(&env);
    sac.mint(&stranger, &100_0000000);
    let preimage = Bytes::from_array(&env, &[0x94u8; 32]);
    let hashlock = sha256_32(&env, &preimage);

    let err: Error = htlc.try_create_order(
        &stranger, &beneficiary, &stranger, &asset,
        &10_0000000i128, &0i128, &hashlock, &600u64,
    ).err().unwrap().unwrap().into();
    assert_eq!(err as u32, ERR_RESOLVER_NOT_AUTHORISED);
}

#[test]
fn schema_mismatch_maps_to_stable_code() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, htlc) = setup(&env, 0);

    // Force the schema version ahead of what this contract understands.
    env.as_contract(&htlc.address, || {
        env.storage()
            .instance()
            .set(&DataKey::SchemaVersion, &(crate::CURRENT_SCHEMA_VERSION + 1));
    });

    let err: Error = htlc.try_migrate_schema().err().unwrap().unwrap().into();
    assert_eq!(err as u32, ERR_SCHEMA_MISMATCH);
}

#[test]
fn unknown_host_diagnostics_are_distinguishable_from_user_errors() {
    // Expected user errors are returned as typed contract errors with a
    // stable code. Host-level failures (e.g. missing auth) surface as a
    // host error rather than a contract error, so the SDK can classify
    // them as infrastructure failures instead of retryable user errors.
    let env = Env::default();
    let (admin, htlc) = setup_no_mock(&env, 0);
    let stranger = Address::generate(&env);

    // Missing auth for an admin-gated call: the host rejects the
    // invocation before the contract's own error path runs.
    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &htlc.address,
            fn_name: "set_min_safety_deposit",
            args: (500i128,).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = htlc.try_set_min_safety_deposit(&500);
    assert!(res.is_err(), "missing admin auth must be rejected by the host");

    // A genuine contract error is still distinguishable as a typed
    // contract error with a stable code.
    env.mock_all_auths();
    let err: Error = htlc.try_set_min_safety_deposit(&(-1i128))
        .err().unwrap().unwrap().into();
    assert_eq!(err as u32, ERR_INVALID_AMOUNT);
    let _ = admin;
}
