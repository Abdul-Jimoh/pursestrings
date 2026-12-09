use near_sdk::borsh::{from_slice, to_vec};
use near_sdk::json_types::U128;
use near_sdk::{AccountId, NearToken, Promise, assert_one_yocto, env, near, require};

use crate::events::Event;
use crate::sales::{hold, release};
use crate::types::{Asset, MAX_PURPOSE_BYTES};
use crate::{Pursestrings, PursestringsExt, now_s};

const MAX_PAGE: u32 = 100;

/// 0.05 NEAR, held until a person decides: back to the reporter when the report is listed or
/// withdrawn, kept by the purse when it's turned down, so junk costs the one who files it.
pub const REPORT_BOND: u128 = 5 * 10u128.pow(22);
/// So a flood of accounts can't bury the council's queue.
pub const MAX_PENDING_REPORTS: u64 = 50;

// Raw storage keys outside the contract struct, so live accounts upgrade without a state rewrite.
const NEXT_REPORT: &[u8] = b"next_report";
const PENDING_REPORTS: &[u8] = b"reports_pending";

fn bond_key(id: u64) -> Vec<u8> {
    [b"bond:".as_slice(), &id.to_le_bytes()].concat()
}

fn pending_reports() -> u64 {
    env::storage_read(PENDING_REPORTS)
        .and_then(|b| b.try_into().ok())
        .map_or(0, u64::from_le_bytes)
}

fn set_pending_reports(n: u64) {
    env::storage_write(PENDING_REPORTS, &n.to_le_bytes());
}

fn report_key(id: u64) -> Vec<u8> {
    [b"report:".as_slice(), &id.to_le_bytes()].concat()
}

/// The report an account has pending, if any.
fn pending_key(who: &AccountId) -> Vec<u8> {
    [b"reporting:".as_slice(), who.as_bytes()].concat()
}

fn read_report(id: u64) -> Option<Report> {
    env::storage_read(&report_key(id)).map(|b| from_slice(&b).expect("report"))
}

fn write_report(id: u64, r: &Report) {
    env::storage_write(&report_key(id), &to_vec(r).expect("report"));
}

fn report_count() -> u64 {
    env::storage_read(NEXT_REPORT)
        .and_then(|b| b.try_into().ok())
        .map_or(0, u64::from_le_bytes)
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReportStatus {
    Pending,
    /// On the community scam list.
    Listed,
    Rejected,
    /// The reporter took it back before review.
    Withdrawn,
    /// The owner took a listed report back, for example an innocent address.
    Retracted,
}

/// A report to the scam list with no reward attached.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Report {
    pub reporter: AccountId,
    /// `scam:<address> <evidence>`, the same form as a bounty submission.
    pub work: String,
    pub at: u64,
    pub status: ReportStatus,
    pub reviewed_by: Option<AccountId>,
    pub bond: U128,
}

#[near]
impl Pursestrings {
    /// Anyone files a report, attaching the bond plus its storage; what's left of the deposit
    /// comes back. One report pending per account, and at most `MAX_PENDING_REPORTS` in all.
    #[payable]
    pub fn report(&mut self, work: String) -> u64 {
        let who = env::predecessor_account_id();
        require!(who != env::current_account_id(), "the account can't report");
        require!(
            work.starts_with("scam:") && work.len() <= MAX_PURPOSE_BYTES,
            "a report reads \"scam:<address> <evidence>\", at most 256 bytes"
        );
        let pending = env::storage_read(&pending_key(&who))
            .and_then(|b| b.try_into().ok())
            .map(u64::from_le_bytes)
            .and_then(read_report)
            .is_some_and(|r| r.status == ReportStatus::Pending);
        require!(!pending, "your last report is still pending");
        let waiting = pending_reports();
        require!(
            waiting < MAX_PENDING_REPORTS,
            "the council's queue is full; try again once it has decided some"
        );
        let before = env::storage_usage();
        let id = report_count();
        env::storage_write(NEXT_REPORT, &(id + 1).to_le_bytes());
        env::storage_write(&pending_key(&who), &id.to_le_bytes());
        write_report(
            id,
            &Report {
                reporter: who.clone(),
                work,
                at: now_s(),
                status: ReportStatus::Pending,
                reviewed_by: None,
                bond: U128(REPORT_BOND),
            },
        );
        set_pending_reports(waiting + 1);
        hold(&Asset::Near, &bond_key(id), REPORT_BOND);
        let cost = env::storage_byte_cost()
            .as_yoctonear()
            .saturating_mul(u128::from(env::storage_usage().saturating_sub(before)))
            + REPORT_BOND;
        let deposit = env::attached_deposit().as_yoctonear();
        require!(
            deposit >= cost,
            format!("attach at least {cost} yoctoNEAR: the bond plus the report's storage")
        );
        if deposit > cost {
            let _ = Promise::new(who.clone()).transfer(NearToken::from_yoctonear(deposit - cost));
        }
        Event::ReportStatus {
            id,
            status: ReportStatus::Pending,
            by: who,
        }
        .emit();
        id
    }

    #[payable]
    pub fn withdraw_report(&mut self, id: u64) {
        assert_one_yocto();
        let who = env::predecessor_account_id();
        let mut r = read_report(id).expect("unknown report");
        require!(r.reporter == who, "not your report");
        require!(r.status == ReportStatus::Pending, "not pending");
        r.status = ReportStatus::Withdrawn;
        self.set_report(id, r, who);
    }

    /// The owner or a council member lists a pending report or rejects it. Nobody lists their
    /// own report.
    #[payable]
    pub fn review_report(&mut self, id: u64, list: bool) {
        self.assert_owner_or_council();
        let who = env::predecessor_account_id();
        let mut r = read_report(id).expect("unknown report");
        require!(r.status == ReportStatus::Pending, "not pending");
        require!(!list || r.reporter != who, "you can't list your own report");
        r.status = if list {
            ReportStatus::Listed
        } else {
            ReportStatus::Rejected
        };
        self.set_report(id, r, who);
    }

    /// Owner only, so with a DAO owner it takes a vote, as for a paid bounty.
    #[payable]
    pub fn retract_report(&mut self, id: u64) {
        self.assert_owner();
        let mut r = read_report(id).expect("unknown report");
        require!(r.status == ReportStatus::Listed, "only a listed report");
        r.status = ReportStatus::Retracted;
        self.set_report(id, r, env::predecessor_account_id());
    }

    pub fn get_report(&self, id: u64) -> Option<Report> {
        read_report(id)
    }

    pub fn next_report_id(&self) -> u64 {
        report_count()
    }

    pub fn pending_report_count(&self) -> u64 {
        pending_reports()
    }

    pub fn recent_reports(&self, before: Option<u64>, limit: u32) -> Vec<(u64, Report)> {
        let next = report_count();
        let end = before.unwrap_or(next).min(next);
        let start = end.saturating_sub(u64::from(limit.min(MAX_PAGE)));
        (start..end)
            .rev()
            .filter_map(|id| read_report(id).map(|r| (id, r)))
            .collect()
    }
}

impl Pursestrings {
    /// Settles the bond when a report leaves the queue: listed or withdrawn, it goes back to
    /// the reporter; turned down, it stays with the purse.
    fn set_report(&self, id: u64, mut r: Report, by: AccountId) {
        if r.status != ReportStatus::Withdrawn {
            r.reviewed_by = Some(by.clone());
        }
        if r.status != ReportStatus::Retracted {
            set_pending_reports(pending_reports().saturating_sub(1));
            release(&Asset::Near, &bond_key(id), r.bond.0);
            if r.status != ReportStatus::Rejected {
                let _ =
                    Promise::new(r.reporter.clone()).transfer(NearToken::from_yoctonear(r.bond.0));
            }
        }
        let status = r.status;
        write_report(id, &r);
        Event::ReportStatus { id, status, by }.emit();
    }
}

#[cfg(test)]
mod tests {
    use near_sdk::test_utils::{VMContextBuilder, get_logs};
    use near_sdk::testing_env;

    use super::*;
    use crate::policy::tests::base_policy;
    use crate::spend::tests::contract;

    const WORK: &str = "scam:near-0fficial.near imitates near, tx 4uccokAqXyz";

    fn call_as(who: &str, deposit: u128) {
        testing_env!(
            VMContextBuilder::new()
                .current_account_id("purse.near".parse().unwrap())
                .predecessor_account_id(who.parse().unwrap())
                .attached_deposit(NearToken::from_yoctonear(deposit))
                .block_timestamp(1_000 * 1_000_000_000)
                .build()
        );
    }

    fn board() -> Pursestrings {
        let mut p = base_policy();
        p.council.push("council.near".parse().unwrap());
        contract(p)
    }

    fn fails(f: impl FnOnce()) -> bool {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).is_err()
    }

    const STORAGE: u128 = REPORT_BOND + 10u128.pow(22);

    #[test]
    fn a_report_needs_no_bounty_and_council_lists_it() {
        let mut c = board();
        call_as("alice.near", STORAGE);
        let id = c.report(WORK.into());
        assert_eq!(c.get_report(id).unwrap().status, ReportStatus::Pending);
        assert!(get_logs().iter().any(|l| l.contains("report_status")));
        call_as("council.near", 1);
        c.review_report(id, true);
        let r = c.get_report(id).unwrap();
        assert_eq!(r.status, ReportStatus::Listed);
        assert_eq!(r.reviewed_by, Some("council.near".parse().unwrap()));
        assert_eq!(c.recent_reports(None, 10).len(), 1);
    }

    #[test]
    fn the_reporter_pays_for_storage() {
        let mut c = board();
        call_as("alice.near", 1);
        assert!(fails(|| {
            c.report(WORK.into());
        }));
    }

    #[test]
    fn one_pending_report_per_account() {
        let mut c = board();
        call_as("alice.near", STORAGE);
        let id = c.report(WORK.into());
        call_as("alice.near", STORAGE);
        assert!(fails(|| {
            c.report(WORK.into());
        }));
        call_as("alice.near", 1);
        c.withdraw_report(id);
        call_as("alice.near", STORAGE);
        c.report(WORK.into());
    }

    #[test]
    fn only_owner_or_council_review_and_not_their_own() {
        let mut c = board();
        call_as("council.near", STORAGE);
        let own = c.report(WORK.into());
        call_as("alice.near", 1);
        assert!(fails(|| c.review_report(own, true)));
        call_as("council.near", 1);
        assert!(fails(|| c.review_report(own, true)));
        call_as("council.near", 1);
        c.review_report(own, false);
        assert_eq!(c.get_report(own).unwrap().status, ReportStatus::Rejected);
        call_as("council.near", 1);
        assert!(fails(|| c.review_report(own, true)));
    }

    #[test]
    fn the_agent_key_cannot_report_and_bad_forms_are_refused() {
        let mut c = board();
        call_as("purse.near", STORAGE);
        assert!(fails(|| {
            c.report(WORK.into());
        }));
        call_as("alice.near", STORAGE);
        assert!(fails(|| {
            c.report("near-0fficial.near is a scam".into());
        }));
        call_as("alice.near", STORAGE);
        assert!(fails(|| {
            c.report(format!("scam:{}", "a".repeat(300)));
        }));
    }

    #[test]
    fn only_the_owner_retracts_a_listing() {
        let mut c = board();
        call_as("alice.near", STORAGE);
        let id = c.report(WORK.into());
        call_as("alice.near", 1);
        assert!(fails(|| c.retract_report(id)));
        call_as("council.near", 1);
        c.review_report(id, true);
        call_as("council.near", 1);
        assert!(fails(|| c.retract_report(id)));
        call_as("owner.near", 1);
        c.retract_report(id);
        assert_eq!(c.get_report(id).unwrap().status, ReportStatus::Retracted);
    }

    fn held() -> u128 {
        crate::sales::tests_held_near()
    }

    #[test]
    fn the_bond_is_held_then_returned_on_listing_and_kept_on_rejection() {
        let mut c = board();
        call_as("alice.near", STORAGE);
        let listed = c.report(WORK.into());
        call_as("bob.near", STORAGE);
        let junk = c.report("scam:someone.near I don't like them".into());
        assert_eq!(held(), 2 * REPORT_BOND);
        assert_eq!(c.pending_report_count(), 2);

        call_as("council.near", 1);
        c.review_report(listed, true);
        assert_eq!(held(), REPORT_BOND);
        call_as("council.near", 1);
        c.review_report(junk, false);
        assert_eq!(held(), 0);
        assert_eq!(c.pending_report_count(), 0);

        call_as("bob.near", STORAGE);
        let mine = c.report(WORK.into());
        call_as("bob.near", 1);
        c.withdraw_report(mine);
        assert_eq!(held(), 0);
        assert_eq!(c.pending_report_count(), 0);
    }

    #[test]
    fn the_bond_alone_does_not_cover_storage() {
        let mut c = board();
        call_as("alice.near", REPORT_BOND);
        assert!(fails(|| {
            c.report(WORK.into());
        }));
    }

    #[test]
    fn the_queue_has_a_cap() {
        let mut c = board();
        for i in 0..MAX_PENDING_REPORTS {
            call_as(&format!("r{i}.near"), STORAGE);
            c.report(WORK.into());
        }
        call_as("late.near", STORAGE);
        assert!(fails(|| {
            c.report(WORK.into());
        }));
        call_as("council.near", 1);
        c.review_report(0, false);
        call_as("late.near", STORAGE);
        c.report(WORK.into());
    }
}
