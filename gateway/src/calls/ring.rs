//! Resolve a decrypted Element X ring to a single, current MatrixRTC membership.
use crate::{Start, string, validate_room};
use anyhow::{Context, Result, ensure};
use matrix_rtc_core::{
    EventEncryption, EventIn,
    compat::{STATE_MEMBER_EVENT_TYPE as MEMBER, room_state::now_ms},
};
use matrix_sdk::{
    Room,
    deserialized_responses::{AlgorithmInfo, EncryptionInfo},
    encryption::identities::Device,
    ruma::{
        EventId, api::client::state::get_state_event_for_key::v3 as state, events::StateEventType,
    },
};
use serde_json::{Value, json};
use url::Url;

pub struct Ring {
    pub id: String,
    pub membership: String,
    pub device: String,
    pub device_key: String,
    pub deadline: u64,
    pub timestamp: u64,
}

fn audio(content: &Value) -> bool {
    matches!(content["m.call.intent"].as_str(), Some("audio" | "m.audio"))
}

fn ring_fields(
    event: &Value,
    owner: &str,
    now: u64,
    started: u64,
) -> Option<(String, String, u64, u64)> {
    let c = &event["content"];
    let relation = &c["m.relates_to"];
    let timestamp = event["origin_server_ts"].as_u64()?;
    let sent = c["sender_ts"].as_u64().unwrap_or(timestamp);
    let lifetime = c["lifetime"].as_u64()?.min(90_000);
    let deadline = timestamp.min(sent).checked_add(lifetime)?;
    if !matches!(
        event["type"].as_str()?,
        "org.matrix.msc4075.rtc.notification" | "m.rtc.notification"
    ) || event["sender"] != owner
        || c["notification_type"] != "ring"
        || c.get("slot_id")
            .is_some_and(|slot| slot != "m.call#ROOM" && slot != "m.call#room")
        || !audio(c)
        || c["m.mentions"]["room"] != true
        || relation["rel_type"] != "m.reference"
        || timestamp < started
        || timestamp > now + 30_000
        || sent > now + 30_000
        || now >= deadline
    {
        return None;
    }
    let id = EventId::parse(event["event_id"].as_str()?).ok()?;
    let member = EventId::parse(relation["event_id"].as_str()?).ok()?;
    Some((id.to_string(), member.to_string(), deadline, timestamp))
}

impl Ring {
    pub fn parse(
        event: &Value,
        info: Option<EncryptionInfo>,
        owner: &str,
        started: u64,
    ) -> Option<Self> {
        let info = info?;
        if info.sender.as_str() != owner || info.forwarder.is_some() {
            return None;
        }
        let AlgorithmInfo::MegolmV1AesSha2 { curve25519_key, .. } = info.algorithm_info else {
            return None;
        };
        let (id, membership, deadline, timestamp) = ring_fields(event, owner, now_ms(), started)?;
        let device = info.sender_device?.to_string();
        Some(Self {
            id,
            membership,
            device,
            device_key: curve25519_key,
            deadline,
            timestamp,
        })
    }

    pub fn state_key(&self, owner: &str) -> String {
        format!("_{owner}_{}_m.call", self.device)
    }

    pub async fn caller(&self, room: &Room, config: &Start) -> Result<Device> {
        let client = room.client();
        let encryption = client.encryption();
        let owner = config.owner_id.parse::<matrix_sdk::ruma::OwnedUserId>()?;
        let device = encryption
            .get_device(&owner, self.device.as_str().into())
            .await?
            .context("Unknown caller device")?;
        ensure!(
            !device.is_blacklisted()
                && !device.is_deleted()
                && !device.is_dehydrated()
                && (device.is_verified() || device.is_cross_signed_by_owner())
                && device
                    .curve25519_key()
                    .is_some_and(|key| key.to_base64() == self.device_key),
            "Caller device is no longer trusted"
        );
        Ok(device)
    }

    pub async fn current(
        &self,
        room: &Room,
        config: &Start,
        expected: Option<&str>,
    ) -> Result<EventIn> {
        let client = room.client();
        let mut request = state::Request::new(
            room.room_id().to_owned(),
            StateEventType::from(MEMBER),
            self.state_key(&config.owner_id),
        );
        request.format = state::StateEventFormat::Event;
        let (_, response, _) = tokio::try_join!(
            validate_room(&client, room, config, false),
            async { Ok::<_, anyhow::Error>(client.send(request).await?) },
            self.caller(room, config),
        )?;
        let event: Value = serde_json::from_str(response.event_or_content.get())?;
        let member = self.member(&event, &config.owner_id, room.room_id().as_str(), now_ms())?;
        if let Some(url) = expected {
            ensure!(service(&member.content)? == url, "Call transport changed");
        }
        Ok(member)
    }

    fn member(&self, event: &Value, owner: &str, room_id: &str, now: u64) -> Result<EventIn> {
        let mut content = event["content"].clone();
        let timestamp = event["origin_server_ts"]
            .as_u64()
            .context("Missing membership time")?;
        let created = content["created_ts"].as_u64().unwrap_or(timestamp);
        let expires = content["expires"]
            .as_u64()
            .context("Missing membership lifetime")?;
        let key = self.state_key(owner);
        ensure!(
            event["event_id"] == self.membership
                && event["sender"] == owner
                && event["type"] == MEMBER
                && event["state_key"] == key
                && event.get("room_id").is_none_or(|v| v == room_id)
                && content["device_id"] == self.device
                && content["scope"] == "m.room"
                && content
                    .get("membershipID")
                    .is_none_or(|v| v == &format!("{owner}:{}", self.device))
                && content["application"] == "m.call"
                && content["call_id"] == ""
                && audio(&content)
                && created <= now + 30_000
                && created.saturating_add(expires) > now,
            "Call membership changed"
        );
        // Only a discovered service may receive an OpenID token. Remove every
        // alternative focus and every other way of naming an SFU.
        let url = service(&content)?;
        content["foci_preferred"] =
            json!([{"type":"livekit", "livekit_service_url":url, "livekit_alias":room_id}]);
        content["focus_active"] = json!({"type":"livekit","focus_selection":"multi_sfu"});
        Ok(EventIn {
            event_id: self.membership.clone(),
            sender: owner.to_owned(),
            event_type: MEMBER.to_owned(),
            state_key: Some(key),
            origin_server_ts: timestamp,
            content,
            encryption: EventEncryption::Cleartext,
        })
    }
}

pub fn service(content: &Value) -> Result<&str> {
    let focus = &content["foci_preferred"][0];
    ensure!(focus["type"] == "livekit", "Unsupported call transport");
    string(focus, "livekit_service_url")
}

pub fn trusted_service(member: &EventIn, transports: &[Value]) -> Result<String> {
    let service = service(&member.content)?;
    let url = Url::parse(service)?;
    ensure!(
        url.scheme() == "https"
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && url.host().is_some()
            && transports
                .iter()
                .any(|t| t["type"] == "livekit" && t["livekit_service_url"] == service),
        "Unrecognized MatrixRTC service"
    );
    Ok(service.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWNER: &str = "@owner:example.org";
    const ROOM: &str = "!dm:example.org";
    const SERVICE: &str = "https://rtc.example.org/livekit/jwt";

    fn notification() -> Value {
        json!({
            "type":"org.matrix.msc4075.rtc.notification","event_id":"$ring",
            "sender":OWNER,"origin_server_ts":50000,
            "content":{
                "m.mentions":{"room":true,"user_ids":[]},"notification_type":"ring",
                "m.relates_to":{"rel_type":"m.reference","event_id":"$member"},
                "sender_ts":49800,"lifetime":30000,"m.call.intent":"audio"
            }
        })
    }

    fn ring() -> Ring {
        Ring {
            id: "$ring".into(),
            membership: "$member".into(),
            device: "PHONE".into(),
            device_key: "key".into(),
            timestamp: 50000,
            deadline: 79800,
        }
    }

    fn membership() -> Value {
        json!({
            "type":MEMBER,"event_id":"$member","origin_server_ts":49000,
            "room_id":ROOM,"state_key":ring().state_key(OWNER),"sender":OWNER,
            "content":{
                "application":"m.call","scope":"m.room","device_id":"PHONE",
                "call_id":"","membershipID":format!("{OWNER}:PHONE"),"expires":90000,
                "m.call.intent":"audio",
                "foci_preferred":[{"type":"livekit","livekit_service_url":SERVICE,"url":"wss://other.example.org"},
                    {"type":"livekit","livekit_service_url":"https://other.example.org"}],
                "focus_active":{"type":"livekit","focus_selection":"oldest_membership"}
            }
        })
    }

    #[test]
    fn only_fresh_direct_voice_rings() {
        let e = notification();
        assert!(Ring::parse(&e, None, OWNER, 0).is_none());
        assert_eq!(ring_fields(&e, OWNER, 51000, 100).unwrap().2, 79800);
        assert!(ring_fields(&e, OWNER, 79800, 100).is_none());
        assert!(ring_fields(&e, OWNER, 51000, 50001).is_none());
        for (field, value) in [
            ("/type", json!("m.call.invite")),
            ("/sender", json!("@other:example.org")),
            ("/origin_server_ts", json!(95000)),
            ("/content/notification_type", json!("notification")),
            ("/content/m.mentions/room", json!(false)),
            ("/content/m.call.intent", json!("video")),
            ("/content/lifetime", json!(0)),
            ("/content/m.relates_to/rel_type", json!("m.replace")),
            ("/content/m.relates_to/event_id", json!("other")),
        ] {
            let mut bad = e.clone();
            *bad.pointer_mut(field).unwrap() = value;
            assert!(ring_fields(&bad, OWNER, 51000, 100).is_none(), "{field}");
        }
        let mut newer = e;
        newer["content"]["slot_id"] = json!("m.call#ROOM");
        newer["content"]["m.call.intent"] = json!("m.audio");
        assert!(ring_fields(&newer, OWNER, 51000, 100).is_some());
        newer["content"]["slot_id"] = json!("m.call#unrelated");
        assert!(ring_fields(&newer, OWNER, 51000, 100).is_none());
    }

    #[test]
    fn require_the_current_membership_and_same_device() {
        let ring = ring();
        assert!(ring.member(&membership(), OWNER, ROOM, 139000).is_err());
        for (field, value) in [
            ("/sender", json!("@other:example.org")),
            ("/room_id", json!("!other:example.org")),
            ("/state_key", json!("_wrong")),
            ("/event_id", json!("$new-call")),
            ("/content/device_id", json!("TABLET")),
            ("/content/membershipID", json!("other-device")),
            ("/content/m.call.intent", json!("video")),
            ("/content/call_id", json!("private-slot")),
            ("/content", json!({})),
        ] {
            let mut bad = membership();
            *bad.pointer_mut(field).unwrap() = value;
            assert!(ring.member(&bad, OWNER, ROOM, 51000).is_err(), "{field}");
        }
    }

    #[test]
    fn ignore_alternative_foci_and_forbid_arbitrary_token_destinations() {
        let member = ring().member(&membership(), OWNER, ROOM, 51000).unwrap();
        let services = [json!({"type":"livekit","livekit_service_url":SERVICE})];
        assert_eq!(trusted_service(&member, &services).unwrap(), SERVICE);
        assert_eq!(
            member.content["foci_preferred"],
            json!([
                {"type":"livekit","livekit_service_url":SERVICE,"livekit_alias":ROOM}
            ])
        );
        assert!(trusted_service(&member, &[]).is_err());
        for destination in [
            "https://other.example.org",
            "http://rtc.example.org",
            "https://u:p@rtc.example.org",
            "https://rtc.example.org/?q=x",
        ] {
            let mut event = membership();
            event["content"]["foci_preferred"][0]["livekit_service_url"] = json!(destination);
            let other = ring().member(&event, OWNER, ROOM, 51000).unwrap();
            assert!(trusted_service(&other, &services).is_err());
            if !destination.contains("other") {
                let unsafe_service = json!({"type":"livekit","livekit_service_url":destination});
                assert!(trusted_service(&other, &[unsafe_service]).is_err());
            }
        }
    }
}
