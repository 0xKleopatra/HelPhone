// Coordinate encoding (avoids negative integers):
//   stored_lon = floor(real_lon * 1e7) + 1_800_000_000   range [0, 3_600_000_000]
//   stored_lat = floor(real_lat * 1e7) +   900_000_000   range [0, 1_800_000_000]
// Both fit in u64.

global MIN_BOX_DIM: u64 = 30_000;

fn main(
    // Private witnesses -- never leave the client
    user_x: u64,      // encoded longitude
    user_y: u64,      // encoded latitude
    secret_id: Field, // user private seed

    // Public inputs -- committed to the proof, verified on-chain
    box_x_min: pub u64,
    box_x_max: pub u64,
    box_y_min: pub u64,
    box_y_max: pub u64,
    campaign_id:       pub Field,
    recipient_address: pub Field, // Stellar address as Field (decoded StrKey bytes -> Field)
) -> pub Field {

    // 1. Geofencing: four native u64 comparisons are the lowest-constraint
    // range proof measured in this spike; avoid distance/square-root gadgets.
    assert(user_x >= box_x_min, "Longitude below zone minimum");
    assert(user_x <= box_x_max, "Longitude above zone maximum");
    assert(user_y >= box_y_min, "Latitude below zone minimum");
    assert(user_y <= box_y_max, "Latitude above zone maximum");

    // Fixed noise-threshold floor: public box cannot be finer than MIN_BOX_DIM
    assert(box_x_max - box_x_min >= MIN_BOX_DIM, "Zone too narrow (longitude)");
    assert(box_y_max - box_y_min >= MIN_BOX_DIM, "Zone too narrow (latitude)");

    // 2. Nullifier = Poseidon2(secret_id, campaign_id)
    //    One valid claim per user per campaign. Unique without revealing identity.
    //    The smart contract stores this and rejects duplicates.
    // Poseidon2 permutation requires width-4 state (bb v0.87.0)
    let state = std::hash::poseidon2_permutation([secret_id, campaign_id, 0, 0], 4);
    let nullifier = state[0];

    // 3. Recipient binding
    //    recipient_address is a public input: the proof mathematically commits to it.
    //    Any attempt to swap the address after proof generation fails on-chain.
    assert(recipient_address != 0);

    nullifier
}

// -- Tests --------------------------------------------------------------------

#[test]
fn valid_inputs_satisfy_constraints() {
    let user_x: u64 = 1216364000;
    let user_y: u64 = 553656000;
    let secret_id: Field = 0x0000000000000000000000000000000000000000000000000000000000001337;

    let box_x_min: u64 = 1215864000;
    let box_x_max: u64 = 1216864000;
    let box_y_min: u64 = 553156000;
    let box_y_max: u64 = 554156000;
    let campaign_id: Field = 1;
    let recipient_address: Field = 0x000000000000000000000000000000000000000000000000000000000000CAFE;

    let result = main(user_x, user_y, secret_id, box_x_min, box_x_max, box_y_min, box_y_max, campaign_id, recipient_address);

    // Nullifier should be non-zero (Poseidon2 output)
    assert(result != 0);
}

#[test(should_fail_with = "Longitude below zone minimum")]
fn user_outside_zone_fails() {
    let user_x: u64 = 0; // outside any valid zone
    let user_y: u64 = 0;
    let secret_id: Field = 1;

    let box_x_min: u64 = 1215864000;
    let box_x_max: u64 = 1216864000;
    let box_y_min: u64 = 553156000;
    let box_y_max: u64 = 554156000;
    let campaign_id: Field = 1;
    let recipient_address: Field = 0xCAFE;

    // Should fail: user_x < box_x_min
    let _ = main(user_x, user_y, secret_id, box_x_min, box_x_max, box_y_min, box_y_max, campaign_id, recipient_address);
}

#[test(should_fail_with = "Zone too narrow (longitude)")]
fn box_too_narrow_longitude_fails() {
    let user_x: u64 = 1216364000;
    let user_y: u64 = 553656000;
    let secret_id: Field = 1;

    let box_x_min: u64 = 1216364000;
    let box_x_max: u64 = 1216364000 + 1000; // < MIN_BOX_DIM (30_000)
    let box_y_min: u64 = 553156000;
    let box_y_max: u64 = 554156000;
    let campaign_id: Field = 1;
    let recipient_address: Field = 0xCAFE;

    let _ = main(user_x, user_y, secret_id, box_x_min, box_x_max, box_y_min, box_y_max, campaign_id, recipient_address);
}

#[test(should_fail_with = "Zone too narrow (latitude)")]
fn box_too_narrow_latitude_fails() {
    let user_x: u64 = 1216364000;
    let user_y: u64 = 553656000;
    let secret_id: Field = 1;

    let box_x_min: u64 = 1215864000;
    let box_x_max: u64 = 1216864000;
    let box_y_min: u64 = 553656000;
    let box_y_max: u64 = 553656000 + 1000; // < MIN_BOX_DIM (30_000)
    let campaign_id: Field = 1;
    let recipient_address: Field = 0xCAFE;

    let _ = main(user_x, user_y, secret_id, box_x_min, box_x_max, box_y_min, box_y_max, campaign_id, recipient_address);
}

#[test(should_fail)]
fn zero_recipient_address_fails() {
    let user_x: u64 = 1216364000;
    let user_y: u64 = 553656000;
    let secret_id: Field = 1;

    let box_x_min: u64 = 1215864000;
    let box_x_max: u64 = 1216864000;
    let box_y_min: u64 = 553156000;
    let box_y_max: u64 = 554156000;
    let campaign_id: Field = 1;
    let recipient_address: Field = 0; // zero = invalid

    // Should fail: assert(recipient_address != 0)
    let _ = main(user_x, user_y, secret_id, box_x_min, box_x_max, box_y_min, box_y_max, campaign_id, recipient_address);
}

// -- Recipient encoding -------------------------------------------------------
// Same vectors as test/fixtures/zk-address-vectors.json: the client passes the
// 32-byte ed25519 key, read big-endian and reduced mod p, as recipient_address.

fn field_from_key(key: [u8; 32]) -> Field {
    let mut acc: Field = 0;
    for i in 0..32 {
        acc = acc * 256 + key[i] as Field;
    }
    acc
}

#[test]
fn recipient_encoding_matches_client_vectors() {
    // all-zero key: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF
    assert(field_from_key([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) == 0);
    // low byte one: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAC6PV
    assert(field_from_key([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]) == 1);
    // sequential bytes: GAAACAQDAQCQMBYIBEFAWDANBYHRAEISCMKBKFQXDAMRUGY4DUPB7JZX
    assert(field_from_key([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31]) == 1780731860627700044960722568376592200742329637303199754547598369979440671);
    // above the field prime: GD7777777777777777777777777777777777777777777777777773DB
    assert(field_from_key([255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255]) == 6350874878119819312338956282401532410528162663560392320966563075034087161850);
    // hashed seed: GA7EM52IAX4AVTR5SLT2JYPLFTYG3JP7U23PRFZDFWXK6JHFLCX2PPYR
    assert(field_from_key([62, 70, 119, 72, 5, 248, 10, 206, 61, 146, 231, 164, 225, 235, 44, 240, 109, 165, 255, 166, 182, 248, 151, 35, 45, 174, 175, 36, 229, 88, 175, 167]) == 6279656284417755976777180089253590117190518059969876968806566202825546182566);
}
