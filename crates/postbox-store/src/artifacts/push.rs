use postbox_artifacts::ArtifactError;
use postbox_core::Principal;
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use uuid::Uuid;

use crate::Store;

use super::types::{principal_identity, ArtifactStoreError, StoredPushSubscription};

impl Store {
    /// Create or update a Web Push subscription for an authenticated principal.
    pub fn upsert_push_subscription(
        &mut self,
        endpoint: &str,
        p256dh: &str,
        auth_key: &str,
        user_agent: Option<&str>,
        principal: &Principal,
        now: u64,
    ) -> Result<StoredPushSubscription, ArtifactStoreError> {
        let (principal_id, via) = principal_identity(principal)?;
        if !endpoint.starts_with("https://")
            || p256dh.trim().is_empty()
            || auth_key.trim().is_empty()
        {
            return Err(ArtifactError::Validation(
                "push subscription requires https:// endpoint, p256dh, and auth_key".into(),
            )
            .into());
        }

        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing_id: Option<String> = tx
            .query_row(
                "SELECT id FROM push_subscriptions WHERE endpoint = ?1",
                params![endpoint],
                |r| r.get(0),
            )
            .optional()?;
        let id = existing_id.unwrap_or_else(|| Uuid::now_v7().to_string());
        tx.execute(
            "INSERT INTO push_subscriptions(id, principal_id, via, endpoint, p256dh, auth_key, user_agent, created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8)
             ON CONFLICT(endpoint) DO UPDATE SET
               principal_id = excluded.principal_id,
               via = excluded.via,
               p256dh = excluded.p256dh,
               auth_key = excluded.auth_key,
               user_agent = excluded.user_agent",
            params![
                id,
                principal_id,
                via,
                endpoint,
                p256dh,
                auth_key,
                user_agent,
                now as i64
            ],
        )?;
        tx.commit()?;

        Ok(StoredPushSubscription {
            id,
            principal_id: principal_id.to_string(),
            via: via.to_string(),
            endpoint: endpoint.to_string(),
            p256dh: p256dh.to_string(),
            auth_key: auth_key.to_string(),
            user_agent: user_agent.map(String::from),
            created_at: now,
        })
    }

    pub fn delete_push_subscription(
        &mut self,
        sub_id: &str,
        principal: &Principal,
    ) -> Result<(), ArtifactStoreError> {
        let (principal_id, _) = principal_identity(principal)?;
        let owner: Option<String> = self
            .conn
            .query_row(
                "SELECT principal_id FROM push_subscriptions WHERE id = ?1",
                params![sub_id],
                |r| r.get(0),
            )
            .optional()?;
        let owner =
            owner.ok_or_else(|| ArtifactStoreError::SubscriptionNotFound(sub_id.into()))?;
        if owner != principal_id && !principal.is_human() {
            return Err(ArtifactStoreError::Forbidden(
                "cannot delete another principal's push subscription".into(),
            ));
        }
        self.conn.execute(
            "DELETE FROM push_subscriptions WHERE id = ?1",
            params![sub_id],
        )?;
        Ok(())
    }
}
