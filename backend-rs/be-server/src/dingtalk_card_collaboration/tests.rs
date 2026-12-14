// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

fn member(status: &str, copied_resource_id: i64) -> Member {
    Member {
        id: 54,
        status: status.to_owned(),
        copied_resource_id,
    }
}

#[test]
fn group_card_preserves_removals_and_copy_boundaries() {
    use CardCollaborationError::*;
    assert!(matches!(
        decide_membership(Some(&member("rejected", 0)), true),
        Err(MemberRemoved)
    ));
    assert!(matches!(
        decide_membership(Some(&member("approved", 23)), true),
        Err(SeparateCopy)
    ));
    assert!(matches!(decide_membership(None, false), Err(GroupRequired)));
    assert!(matches!(
        decide_membership(Some(&member("unknown", 0)), true),
        Err(InvalidTaskState)
    ));
}

#[test]
fn group_card_grants_only_a_missing_or_pending_membership() {
    assert!(matches!(
        decide_membership(None, true),
        Ok(Admission::Insert)
    ));
    assert!(matches!(
        decide_membership(Some(&member("pending", 0)), true),
        Ok(Admission::Approve(54))
    ));
    assert!(matches!(
        decide_membership(Some(&member("approved", 0)), false),
        Ok(Admission::Existing)
    ));
}
