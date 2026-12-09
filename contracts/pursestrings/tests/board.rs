//! A community bounty board owned by a real Sputnik DAO: payouts routed by earned trust,
//! one council member for mid-size ones, a DAO vote above that.

mod common;

use common::{Env, NEAR, base_policy, deny_reason, refused, status, yocto};
use near_api::AccountId;
use near_sdk::serde_json::{Value, json};
use testresult::TestResult;

fn board(shop: &AccountId) -> Value {
    let mut p = base_policy(shop);
    p["council"] = json!(["council.sandbox"]);
    p["trust"] = json!([{
        "asset": "Near",
        "tiers": [
            { "points": 0, "auto_up_to": "0", "council_up_to": yocto(500) },
            { "points": 1, "auto_up_to": yocto(300), "council_up_to": yocto(1_000) }
        ]
    }]);
    p
}

async fn as_council(env: &Env, method: &str, args: Value) -> TestResult<Value> {
    let res = env.call_as(&env.council, method, args, 1).await?;
    Ok(res.assert_success().json().unwrap_or(Value::Null))
}

/// The DAO posts, so its council member is free to approve the payout: a council member can't
/// approve one on a bounty they posted.
async fn claimed(env: &Env, who: &AccountId, reward_milli: u128) -> TestResult<u64> {
    let id: u64 = env.view("next_bounty_id", json!({})).await?;
    env.owner_call(
        "post_bounty",
        json!({ "title": "translate the docs", "asset": "Near", "reward": yocto(reward_milli) }),
    )
    .await?
    .assert_success();
    assert!(
        env.view::<Value>("bounty", json!({ "id": id }))
            .await?
            .is_object()
    );
    env.call_as(who, "claim_bounty", json!({ "id": id }), 1)
        .await?
        .assert_success();
    env.call_as(
        who,
        "submit_bounty",
        json!({ "id": id, "work": "https://example.com/pr/7" }),
        1,
    )
    .await?
    .assert_success();
    Ok(id)
}

fn payout(id: u64, to: &AccountId, milli: u128) -> Value {
    json!({
        "asset": "Near",
        "amount": yocto(milli),
        "dest": { "Near": { "account": to } },
        "purpose": "bounty",
        "idempotency_key": format!("bounty-{id}"),
        "bounty": id
    })
}

async fn held(env: &Env) -> TestResult<u128> {
    Ok(env.view::<String>("owed_near", json!({})).await?.parse()?)
}

async fn settle(env: &Env) -> TestResult {
    env.sandbox.fast_forward(4).await?;
    Ok(())
}

#[tokio::test]
async fn a_dao_owned_board_pays_by_earned_trust() -> TestResult {
    let env = Env::new_dao(board).await?;
    assert_eq!(env.view::<String>("owner", json!({})).await?, "dao.sandbox");
    let alice: AccountId = "alice.sandbox".parse()?;
    env.sandbox.create_account(alice.clone()).send().await?;

    let first = claimed(&env, &alice, 300).await?;
    let d = env.spend(payout(first, &env.attacker, 300)).await?;
    assert_eq!(
        deny_reason(&d),
        json!("BountyMismatch"),
        "only the claimant"
    );
    let d = env.spend(payout(first, &alice, 300)).await?;
    assert_eq!(
        status(&d),
        "NeedsCouncil",
        "a newcomer needs one council member"
    );
    let req = d["NeedsCouncil"]["req_id"].as_u64().unwrap();
    assert!(refused(
        env.call_as(
            &env.attacker,
            "council_approve",
            json!({ "req_id": req }),
            1
        )
        .await
    ));
    let before = env.balance(&alice).await?;
    as_council(&env, "council_approve", json!({ "req_id": req })).await?;
    settle(&env).await?;
    assert_eq!(env.balance(&alice).await? - before, NEAR * 3 / 10);
    let record: Value = env.view("record", json!({ "account": alice })).await?;
    assert_eq!(record, json!({ "points": 1, "bounties": [first] }));

    let second = claimed(&env, &alice, 300).await?;
    let d = env.spend(payout(second, &alice, 300)).await?;
    assert_eq!(
        status(&d),
        "Approved",
        "one paid bounty earns auto-approval up to 0.3"
    );
    settle(&env).await?;

    let big = claimed(&env, &alice, 1_200).await?;
    let d = env.spend(payout(big, &alice, 1_200)).await?;
    assert_eq!(
        status(&d),
        "NeedsCosign",
        "above the council tier the DAO votes"
    );
    let req = d["NeedsCosign"]["req_id"].as_u64().unwrap();
    assert!(refused(
        env.call_as(&env.council, "council_approve", json!({ "req_id": req }), 1)
            .await
    ));
    let before = env.balance(&alice).await?;
    env.owner_call("approve_request", json!({ "req_id": req }))
        .await?
        .assert_success();
    settle(&env).await?;
    assert_eq!(env.balance(&alice).await? - before, NEAR * 12 / 10);
    let record: Value = env.view("record", json!({ "account": alice })).await?;
    assert_eq!(record["points"], 3);
    Ok(())
}

#[tokio::test]
async fn any_council_member_freezes_and_only_the_dao_loosens_after_the_timelock() -> TestResult {
    let env = Env::new_dao(board).await?;
    as_council(&env, "freeze", json!({})).await?;
    let d = env.spend(common::near_spend(&env.shop, 100, "k")).await?;
    assert_eq!(deny_reason(&d), json!("Frozen"));
    assert!(refused(
        env.call_as(&env.council, "propose", json!({ "ops": ["Unfreeze"] }), 1)
            .await
    ));
    env.owner_call("propose", json!({ "ops": ["Unfreeze"] }))
        .await?
        .assert_success();
    let proposals: Value = env.view("proposals", json!({})).await?;
    assert_eq!(
        proposals[0][1]["ops"],
        json!(["Unfreeze"]),
        "queued, not applied"
    );
    let policy: Value = env.view("policy", json!({})).await?;
    assert_eq!(policy["frozen"], true);
    Ok(())
}

#[tokio::test]
async fn a_report_holds_a_bond_that_comes_back_if_listed_and_stays_if_turned_down() -> TestResult {
    let env = Env::new_dao(board).await?;
    let work = "scam:clrcle.sandbox imitates circle, see tx 4uccokAqXyz";
    let bond = 50 * NEAR / 1_000;
    let deposit = 100 * NEAR / 1_000;

    assert!(refused(
        env.agent_call("report", json!({ "work": work }), deposit)
            .await
    ));

    let before = env.balance(&env.purse).await?;
    let id: u64 = env
        .call_as(&env.attacker, "report", json!({ "work": work }), deposit)
        .await?
        .assert_success()
        .json()?;
    settle(&env).await?;
    let kept = env.balance(&env.purse).await? - before;
    assert!(
        kept > bond && kept < bond + 10 * NEAR / 1_000,
        "kept {kept} of {deposit}"
    );
    assert_eq!(held(&env).await?, bond);

    assert!(refused(
        env.call_as(&env.attacker, "report", json!({ "work": work }), deposit)
            .await
    ));
    assert!(refused(
        env.call_as(
            &env.attacker,
            "review_report",
            json!({ "id": id, "list": true }),
            1
        )
        .await
    ));
    let before = env.balance(&env.purse).await?;
    as_council(&env, "review_report", json!({ "id": id, "list": true })).await?;
    settle(&env).await?;
    // The council's 1 yocto confirmation lands in the purse.
    assert_eq!(before + 1 - env.balance(&env.purse).await?, bond);
    assert_eq!(held(&env).await?, 0);
    let r: Value = env.view("get_report", json!({ "id": id })).await?;
    assert_eq!(r["status"], "Listed");
    assert_eq!(r["reviewed_by"], env.council.as_str());

    let junk: u64 = env
        .call_as(
            &env.shop,
            "report",
            json!({ "work": "scam:someone.sandbox meh" }),
            deposit,
        )
        .await?
        .assert_success()
        .json()?;
    settle(&env).await?;
    let before = env.balance(&env.purse).await?;
    as_council(&env, "review_report", json!({ "id": junk, "list": false })).await?;
    settle(&env).await?;
    assert!(
        env.balance(&env.purse).await? + NEAR / 1_000 > before,
        "the bond stays"
    );
    assert_eq!(held(&env).await?, 0);

    env.owner_call("retract_report", json!({ "id": id }))
        .await?
        .assert_success();
    let r: Value = env.view("get_report", json!({ "id": id })).await?;
    assert_eq!(r["status"], "Retracted");
    Ok(())
}
