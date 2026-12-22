#![cfg(test)]

use super::*;
use soroban_sdk::{testutils::Address as _, Address, Env, String};

#[test]
fn creates_and_accepts_request() {
    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register(HelPhone, ());
    let client = HelPhoneClient::new(&env, &contract_id);

    let requester = Address::generate(&env);
    let responder = Address::generate(&env);

    let request_id = client.create_request(
        &requester,
        &12_345_678,
        &-76_543_210,
        &String::from_str(&env, "medical"),
        &String::from_str(&env, "Ana"),
        &String::from_str(&env, "@ana"),
    );

    assert_eq!(request_id, 1);
    assert_eq!(client.get_request_count(), 1);
    assert_eq!(client.get_active_requests().len(), 1);

    let request = client.get_request(&request_id).unwrap();
    assert_eq!(request.requester, requester);
    assert_eq!(request.status, Status::Pending);

    let responder_index = client.accept_request(
        &responder,
        &request_id,
        &12_346_000,
        &-76_543_000,
        &300,
    );

    assert_eq!(responder_index, 0);
    assert_eq!(client.get_responder_count(&request_id), 1);

    let accepted = client.get_request(&request_id).unwrap();
    assert_eq!(accepted.status, Status::Enroute);

    let saved_responder = client.get_responder(&request_id, &responder_index).unwrap();
    assert_eq!(saved_responder.responder, responder);
    assert_eq!(saved_responder.eta_seconds, 300);
}

#[test]
fn records_expert_verification_history() {
    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register(HelPhone, ());
    let client = HelPhoneClient::new(&env, &contract_id);

    let wallet = Address::generate(&env);

    let count = client.record_expert_verification(
        &wallet,
        &String::from_str(&env, "request_created"),
        &String::from_str(&env, "tx-abc123"),
        &String::from_str(&env, "nullifier-xyz"),
    );

    assert_eq!(count, 1);

    let records = client.get_expert_verifications(&wallet, &10);
    assert_eq!(records.len(), 1);

    let record = records.get(0).unwrap();
    assert_eq!(record.wallet, wallet);
    assert_eq!(record.action, String::from_str(&env, "request_created"));
    assert_eq!(record.tx_hash, String::from_str(&env, "tx-abc123"));
    assert_eq!(record.proof_fingerprint, String::from_str(&env, "nullifier-xyz"));
}

#[test]
fn idempotent_create_returns_the_original_request_id() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(HelPhone, ());
    let client = HelPhoneClient::new(&env, &contract_id);
    let requester = Address::generate(&env);
    let key = String::from_str(&env, "dispatch-key-1");

    let first = client.create_request_idempotent(
        &requester, &10, &20, &String::from_str(&env, "medical"),
        &String::from_str(&env, "A"), &String::from_str(&env, ""), &key,
    );
    let replay = client.create_request_idempotent(
        &requester, &10, &20, &String::from_str(&env, "medical"),
        &String::from_str(&env, "A"), &String::from_str(&env, ""), &key,
    );

    assert_eq!(first, replay);
    assert_eq!(client.get_request_count(), 1);
    assert_eq!(client.get_active_requests().len(), 1);
}

#[test]
#[should_panic]
fn idempotent_create_rejects_key_reuse_with_different_payload() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(HelPhone, ());
    let client = HelPhoneClient::new(&env, &contract_id);
    let requester = Address::generate(&env);
    let key = String::from_str(&env, "dispatch-key-payload-conflict");
    let emergency = String::from_str(&env, "medical");
    let nickname = String::from_str(&env, "A");
    let contact = String::from_str(&env, "");

    client.create_request_idempotent(&requester, &10, &20, &emergency, &nickname, &contact, &key);
    client.create_request_idempotent(&requester, &11, &20, &emergency, &nickname, &contact, &key);
}

#[test]
fn idempotent_accept_does_not_add_a_second_responder() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(HelPhone, ());
    let client = HelPhoneClient::new(&env, &contract_id);
    let requester = Address::generate(&env);
    let responder = Address::generate(&env);
    let request_id = client.create_request(
        &requester, &10, &20, &String::from_str(&env, "medical"),
        &String::from_str(&env, "A"), &String::from_str(&env, ""),
    );
    let key = String::from_str(&env, "dispatch-key-2");

    let first = client.accept_request_idempotent(&responder, &request_id, &11, &21, &300, &key);
    let replay = client.accept_request_idempotent(&responder, &request_id, &11, &21, &300, &key);

    assert_eq!(first, replay);
    assert_eq!(client.get_responder_count(&request_id), 1);
}

#[test]
#[should_panic]
fn idempotent_accept_rejects_key_reuse_with_different_eta() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(HelPhone, ());
    let client = HelPhoneClient::new(&env, &contract_id);
    let requester = Address::generate(&env);
    let responder = Address::generate(&env);
    let request_id = client.create_request(
        &requester, &10, &20, &String::from_str(&env, "medical"),
        &String::from_str(&env, "A"), &String::from_str(&env, ""),
    );
    let key = String::from_str(&env, "dispatch-key-eta-conflict");

    client.accept_request_idempotent(&responder, &request_id, &11, &21, &300, &key);
    client.accept_request_idempotent(&responder, &request_id, &11, &21, &301, &key);
}

#[test]
fn idempotent_expert_verification_dedupes_by_dispatch_key_not_nullifier() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(HelPhone, ());
    let client = HelPhoneClient::new(&env, &contract_id);
    let wallet = Address::generate(&env);
    let action = String::from_str(&env, "private_responder_proof");
    let nullifier = String::from_str(&env, "shared-nullifier");
    let key_a = String::from_str(&env, "record-key-a");
    let key_b = String::from_str(&env, "record-key-b");

    let first = client.record_expert_verification_once(
        &wallet, &action, &String::from_str(&env, "tx-a"), &nullifier, &key_a,
    );
    let replay = client.record_expert_verification_once(
        &wallet, &action, &String::from_str(&env, "tx-b"), &nullifier, &key_a,
    );
    let distinct_dispatch = client.record_expert_verification_once(
        &wallet, &action, &String::from_str(&env, "tx-c"), &nullifier, &key_b,
    );

    assert_eq!(first, 1);
    assert_eq!(replay, 1);
    assert_eq!(distinct_dispatch, 2);
    assert_eq!(client.get_expert_verifications(&wallet, &10).len(), 2);
}
