//! MatrixRTC adapter scoped to one verified DM, call and pair of devices.
//! The same Matrix SDK client owns sync, device trust and Olm for messages and calls.
use super::ring::{Ring, trusted_service};
use crate::{Start, validate_room};
use anyhow::{Context, Result, ensure};
use matrix_rtc_core::{
    BackendError, CommandError, EventEncryption, EventIn, MatrixBackend, OpenIdToken, RoomSink,
    RoomSubjects, Subscription, ToDeviceDelivery, ToDeviceMessageIn, ToDeviceRecipient,
    ToDeviceSink,
    compat::{LEGACY_KEY_EVENT_TYPE, STATE_MEMBER_EVENT_TYPE as MEMBER, room_state::now_ms},
};
use matrix_sdk::{
    Room,
    deserialized_responses::{AlgorithmInfo, EncryptionInfo},
    event_handler::EventHandlerDropGuard,
    ruma::{
        events::{AnyToDeviceEvent, AnyToDeviceEventContent},
        serde::Raw,
    },
};
use matrix_sdk_crypto::CollectStrategy;
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex, Weak,
    atomic::{AtomicBool, Ordering},
};
use tokio::sync::Mutex as AsyncMutex;

pub struct CallRoom {
    pub room: Room,
    pub config: Start,
    pub ring: Ring,
    pub service: String,
    device_id: String,
    member: EventIn,
    sink: Mutex<Option<Weak<dyn RoomSink>>>,
    active: AtomicBool,
    published: AsyncMutex<bool>,
}

impl CallRoom {
    pub async fn open(room: Room, config: Start, ring: Ring) -> Result<Self> {
        let client = room.client();
        let member = ring.current(&room, &config, None).await?;
        // A login response can populate the SDK well-known cache with only
        // the homeserver URL. Read discovery from the configured homeserver.
        let transports = client
            .send(matrix_sdk::ruma::api::client::discovery::discover_homeserver::Request::new())
            .await?
            .rtc_foci;
        let service = trusted_service(
            &member,
            &transports.iter().map(|t| json!(t)).collect::<Vec<_>>(),
        )?;
        let device_id = client
            .device_id()
            .context("Missing Matrix device")?
            .to_string();
        Ok(Self {
            room,
            config,
            ring,
            service,
            device_id,
            member,
            sink: Mutex::default(),
            active: AtomicBool::new(true),
            published: AsyncMutex::new(false),
        })
    }

    pub fn id(&self) -> &str {
        self.room.room_id().as_str()
    }

    pub async fn check(&self) -> Result<()> {
        self.ring
            .current(&self.room, &self.config, Some(&self.service))
            .await?;
        ensure!(self.active.load(Ordering::Acquire), "Call has ended");
        Ok(())
    }

    fn key(&self) -> String {
        format!("_{}_{}_m.call", self.config.matrix_id, self.device_id)
    }

    pub fn retire(&self) {
        self.active.store(false, Ordering::Release);
    }

    // Also run after cancelled joins, which can have sent state before a response arrived.
    pub async fn clear(&self) -> Result<()> {
        let mut published = self.published.lock().await;
        if *published {
            validate_room(&self.room.client(), &self.room, &self.config, false).await?;
            self.room
                .send_state_event_raw(MEMBER, &self.key(), json!({}))
                .await?;
            *published = false;
        }
        Ok(())
    }
}

fn rejected() -> CommandError {
    CommandError::ClientRejected("Outside the active Matrix call".to_owned())
}

fn no_delays() -> CommandError {
    CommandError::DelayedEventsNotSupported("Use expiring call state".to_owned())
}

struct Guard<T: Send + Sync>(Mutex<Option<T>>);
impl<T: Send + Sync> Subscription for Guard<T> {
    fn cancel(&self) {
        self.0.lock().unwrap().take();
    }
}

#[async_trait::async_trait]
impl MatrixBackend for CallRoom {
    fn own_user_id(&self) -> String {
        self.config.matrix_id.clone()
    }
    fn own_device_id(&self) -> String {
        self.device_id.clone()
    }

    async fn subscribe_room(
        &self,
        room_id: String,
        subjects: RoomSubjects,
        sink: Arc<dyn RoomSink>,
    ) -> Result<Arc<dyn Subscription>, BackendError> {
        if room_id != self.id() {
            return Err(BackendError::new("Wrong call room"));
        }
        // A different membership ends this call. Never import third-party foci or key recipients.
        *self.sink.lock().unwrap() = Some(Arc::downgrade(&sink));
        sink.on_encryption(true);
        sink.on_joined_members(vec![self.own_user_id(), self.config.owner_id.clone()]);
        sink.on_sticky_events(Vec::new());
        for kind in subjects.state_event_types {
            let events = if kind == MEMBER {
                vec![self.member.clone()]
            } else {
                vec![]
            };
            sink.on_state_events(kind, events);
        }
        Ok(Arc::new(Guard(Mutex::new(Some(sink)))))
    }

    async fn send_state_event(
        &self,
        room_id: String,
        kind: String,
        key: String,
        content: Value,
    ) -> Result<String, CommandError> {
        if room_id != self.id() || kind != MEMBER || key != self.key() {
            return Err(rejected());
        }
        let mut published = self.published.lock().await;
        let leaving = content == json!({});
        if leaving {
            validate_room(&self.room.client(), &self.room, &self.config, false)
                .await
                .map_err(|_| rejected())?;
        } else {
            self.check().await.map_err(|_| rejected())?;
            if !*published && now_ms() >= self.ring.deadline {
                return Err(rejected());
            }
            *published = true;
        }
        let response = self
            .room
            .send_state_event_raw(MEMBER, &key, content.clone())
            .await
            .map_err(|_| rejected())?;
        *published = !leaving;
        let id = response.event_id.to_string();
        if let Some(sink) = self.sink.lock().unwrap().as_ref().and_then(Weak::upgrade) {
            let mut events = vec![self.member.clone()];
            if !leaving {
                events.push(EventIn {
                    event_id: id.clone(),
                    origin_server_ts: now_ms(),
                    sender: self.own_user_id(),
                    event_type: kind.clone(),
                    state_key: Some(key),
                    content,
                    encryption: EventEncryption::Cleartext,
                });
            }
            sink.on_state_events(kind, events);
        }
        Ok(id)
    }

    async fn send_to_device_message(
        &self,
        recipients: Vec<ToDeviceRecipient>,
        kind: String,
        content: Value,
    ) -> Result<Vec<ToDeviceDelivery>, CommandError> {
        let recipient = ToDeviceRecipient::new(&self.config.owner_id, &self.ring.device);
        if kind != LEGACY_KEY_EVENT_TYPE || recipients != [recipient.clone()] {
            return Err(rejected());
        }
        self.check().await.map_err(|_| rejected())?;
        let device = self
            .ring
            .caller(&self.room, &self.config)
            .await
            .map_err(|_| rejected())?;
        let raw: Raw<AnyToDeviceEventContent> =
            Raw::new(&content).map_err(|_| rejected())?.cast_unchecked();
        let failures = self
            .room
            .client()
            .encryption()
            .encrypt_and_send_raw_to_device(
                vec![&device],
                &kind,
                raw,
                CollectStrategy::IdentityBasedStrategy,
            )
            .await
            .map_err(|_| rejected())?;
        if !failures.is_empty() {
            return Err(rejected());
        }
        Ok(vec![ToDeviceDelivery::sent(recipient)])
    }

    async fn subscribe_to_device(
        &self,
        _: Vec<String>,
        sink: Arc<dyn ToDeviceSink>,
    ) -> Result<Arc<dyn Subscription>, BackendError> {
        let client = self.room.client();
        let owner = self.config.owner_id.clone();
        let device = self.ring.device.clone();
        let expected_key = self.ring.device_key.clone();
        let handle = client.add_event_handler(
            move |event: Raw<AnyToDeviceEvent>, info: Option<EncryptionInfo>| {
                let sink = sink.clone();
                let (owner, device, expected_key) =
                    (owner.clone(), device.clone(), expected_key.clone());
                async move {
                    let Some(info) = info else {
                        return;
                    };
                    let AlgorithmInfo::OlmV1Curve25519AesSha2 {
                        curve25519_public_key_base64,
                    } = info.algorithm_info
                    else {
                        return;
                    };
                    // An Olm event may omit the device ID. Bind it to the same
                    // SDK-verified Curve25519 identity that originated the ring.
                    if info.sender.as_str() != owner
                        || curve25519_public_key_base64 != expected_key
                        || info
                            .sender_device
                            .as_ref()
                            .is_some_and(|id| id.as_str() != device)
                        || event.get_field::<String>("type").ok().flatten().as_deref()
                            != Some(LEGACY_KEY_EVENT_TYPE)
                    {
                        return;
                    }
                    let Ok(Some(content)) = event.get_field::<Value>("content") else {
                        return;
                    };
                    sink.on_to_device_message(ToDeviceMessageIn {
                        sender: owner,
                        event_type: LEGACY_KEY_EVENT_TYPE.to_owned(),
                        content,
                        encryption: EventEncryption::encrypted(Some(device), Some(true)),
                    });
                }
            },
        );
        let guard: EventHandlerDropGuard = client.event_handler_drop_guard(handle);
        Ok(Arc::new(Guard(Mutex::new(Some(guard)))))
    }

    async fn openid_token(&self) -> Result<OpenIdToken, BackendError> {
        self.check()
            .await
            .map_err(|_| BackendError::new("Call ended").permanent())?;
        let token = self
            .room
            .client()
            .account()
            .request_openid_token()
            .await
            .map_err(|_| BackendError::new("Matrix OpenID unavailable"))?;
        Ok(OpenIdToken {
            access_token: token.access_token.into(),
            token_type: token.token_type.to_string(),
            matrix_server_name: token.matrix_server_name.to_string(),
            expires_in: token.expires_in.as_secs(),
        })
    }

    // This homeserver uses room-state membership. No room timeline writes,
    // sticky events, redactions or delayed events are needed for a quiet answer.
    async fn send_room_event(
        &self,
        _: String,
        _: String,
        _: Value,
    ) -> Result<String, CommandError> {
        Err(rejected())
    }
    async fn redact_event(
        &self,
        _: String,
        _: String,
        _: Option<String>,
    ) -> Result<(), CommandError> {
        Err(rejected())
    }
    async fn send_sticky_event(
        &self,
        _: String,
        _: String,
        _: Value,
        _: u64,
    ) -> Result<String, CommandError> {
        Err(rejected())
    }
    async fn send_delayed_state_event(
        &self,
        _: String,
        _: String,
        _: String,
        _: Value,
        _: u64,
    ) -> Result<String, CommandError> {
        Err(no_delays())
    }
    async fn send_delayed_sticky_event(
        &self,
        _: String,
        _: String,
        _: Value,
        _: u64,
        _: u64,
    ) -> Result<String, CommandError> {
        Err(no_delays())
    }
    async fn restart_delayed_event(&self, _: String, _: String) -> Result<(), CommandError> {
        Err(no_delays())
    }
    async fn cancel_delayed_event(&self, _: String, _: String) -> Result<(), CommandError> {
        Err(no_delays())
    }
}
