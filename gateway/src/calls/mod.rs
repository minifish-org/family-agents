//! Incoming voice calls are live only. The Gateway owns MatrixRTC, media and
//! device keys. The Host admits a call and returns one correlated WebRTC answer.
mod backend;
mod media;
mod peer;
mod ring;

use crate::{Output, Start, string};
use anyhow::{Context, Result, ensure};
use backend::CallRoom;
use matrix_rtc_core::compat::{STATE_MEMBER_EVENT_TYPE as MEMBER, room_state::now_ms};
use matrix_sdk::{
    Client, Room,
    deserialized_responses::EncryptionInfo,
    ruma::{
        events::{
            AnySyncMessageLikeEvent, AnySyncStateEvent, rtc::decline::RtcDeclineEventContent,
        },
        serde::Raw,
    },
};
use peer::{MAX_SDP, Peer};
use ring::Ring;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::{Mutex, oneshot, watch},
    task::JoinHandle,
    time::{sleep, timeout},
};
use uuid::Uuid;

enum Response {
    Answer(String),
    Decline,
}

struct Active {
    id: String,
    room: String,
    state_key: String,
    membership: String,
    answer: Option<oneshot::Sender<Response>>,
    stop: watch::Sender<bool>,
    task: JoinHandle<()>,
}

#[derive(Default, Clone)]
pub struct Calls(Arc<Mutex<Option<Active>>>);

impl Calls {
    pub fn listen(client: &Client, mut config: Start, out: Output) -> Self {
        let started = now_ms();
        config.password = String::new();
        config.avatar = Default::default();
        let config = Arc::new(config);
        let calls = Calls::default();
        let incoming = calls.clone();
        client.add_event_handler(
            move |raw: Raw<AnySyncMessageLikeEvent>, room: Room, info: Option<EncryptionInfo>| {
                let calls = incoming.clone();
                let config = config.clone();
                let out = out.clone();
                async move {
                    if info.is_none()
                        || !matches!(
                            raw.get_field::<String>("type").ok().flatten().as_deref(),
                            Some("org.matrix.msc4075.rtc.notification" | "m.rtc.notification")
                        )
                    {
                        return;
                    }
                    let Ok(event) = serde_json::from_str(raw.json().get()) else {
                        return;
                    };
                    let Some(ring) = Ring::parse(&event, info, &config.owner_id, started) else {
                        return;
                    };
                    let mut slot = calls.0.lock().await;
                    if slot.as_ref().is_some_and(|call| !call.task.is_finished()) {
                        return;
                    }
                    let id = Uuid::new_v4().to_string();
                    let (answer, response) = oneshot::channel();
                    let (stop, stopped) = watch::channel(false);
                    *slot = Some(Active {
                        id: id.clone(),
                        room: room.room_id().to_string(),
                        state_key: ring.state_key(&config.owner_id),
                        membership: ring.membership.clone(),
                        answer: Some(answer),
                        stop,
                        task: tokio::spawn(serve(
                            room,
                            (*config).clone(),
                            ring,
                            id,
                            out,
                            response,
                            stopped,
                        )),
                    });
                }
            },
        );
        let changes = calls.clone();
        client.add_event_handler(move |raw: Raw<AnySyncStateEvent>, room: Room| {
            let calls = changes.clone();
            async move {
                let slot = calls.0.lock().await;
                let Some(call) = slot.as_ref().filter(|c| c.room == room.room_id().as_str()) else {
                    return;
                };
                let Ok(e) = serde_json::from_str::<Value>(raw.json().get()) else {
                    return;
                };
                let changed = match e["type"].as_str() {
                    Some(MEMBER) => {
                        (e["state_key"] == call.state_key && e["event_id"] != call.membership)
                            || (e["sender"] != room.own_user_id().as_str()
                                && e["state_key"] != call.state_key
                                && e["content"]["application"] == "m.call")
                    }
                    Some("m.room.member") => {
                        e["content"]["membership"] != "join"
                            || e["unsigned"]["prev_content"]["membership"] != "join"
                    }
                    Some("m.room.join_rules") => e["content"]["join_rule"] != "invite",
                    Some("m.room.encryption") => {
                        e["content"]["algorithm"] != "m.megolm.v1.aes-sha2"
                    }
                    _ => false,
                };
                if changed {
                    call.stop.send_replace(true);
                }
            }
        });
        calls
    }

    pub async fn command(&self, request: &Value) -> Result<Value> {
        let mut slot = self.0.lock().await;
        let call = slot
            .as_mut()
            .filter(|call| {
                request["call_id"] == call.id
                    && request["room_id"] == call.room
                    && !call.task.is_finished()
            })
            .context("Voice call is no longer active")?;
        if request["op"] == "call_end" {
            if request["decline"] == true
                && !*call.stop.borrow()
                && let Some(answer) = call.answer.take()
            {
                let _ = answer.send(Response::Decline);
            } else {
                call.stop.send_replace(true);
            }
        } else {
            let sdp = string(request, "sdp")?;
            ensure!(
                !*call.stop.borrow() && !sdp.is_empty() && sdp.len() <= MAX_SDP,
                "Invalid voice answer"
            );
            call.answer
                .take()
                .context("Call already answered")?
                .send(Response::Answer(sdp.to_owned()))
                .map_err(|_| anyhow::anyhow!("Voice call ended"))?;
        }
        Ok(json!({}))
    }

    pub async fn stop(&self) {
        let Some(mut call) = self.0.lock().await.take() else {
            return;
        };
        call.stop.send_replace(true);
        if timeout(Duration::from_secs(6), &mut call.task)
            .await
            .is_err()
        {
            call.task.abort();
            let _ = call.task.await;
        }
    }
}

async fn serve(
    room: Room,
    config: Start,
    ring: Ring,
    id: String,
    out: Output,
    answer: oneshot::Receiver<Response>,
    mut stop: watch::Receiver<bool>,
) {
    let open = timeout(Duration::from_secs(10), CallRoom::open(room, config, ring));
    let backend = tokio::select! {
        biased;
        _ = stop.wait_for(|v| *v) => return,
        result = open => match result { Ok(Ok(backend)) => Arc::new(backend), _ => return },
    };
    let config = &backend.config;
    let mut message = json!({
        "v":1, "agent_id":config.agent_id, "connection_id":config.connection_id,
        "room_id":backend.id(), "call_id":id, "event_id":backend.ring.id,
    });
    let watching = stop.clone();
    let guard = async {
        loop {
            sleep(Duration::from_secs(4)).await;
            if !matches!(
                timeout(Duration::from_secs(5), backend.check()).await,
                Ok(Ok(()))
            ) {
                break;
            }
        }
    };
    let session = async {
        let peer = Peer::new()?;
        let offer = peer.offer().await?;
        let remaining = backend.ring.deadline.saturating_sub(now_ms()).min(45_000);
        ensure!(remaining > 0, "Ring expired");
        let mut event = message.clone();
        event["event"] = json!("call");
        event["sender"] = json!(config.owner_id);
        event["timestamp"] = json!(backend.ring.timestamp);
        event["is_direct"] = json!(true);
        event["members"] = json!([config.owner_id, config.matrix_id]);
        event["offer"] = json!(offer);
        out.send(event).await?;
        let connect = async {
            let sdp = match answer.await? {
                Response::Answer(sdp) => sdp,
                Response::Decline => {
                    backend.check().await?;
                    let notification = matrix_sdk::ruma::EventId::parse(&backend.ring.id)?;
                    backend
                        .room
                        .send(RtcDeclineEventContent::new(notification))
                        .await?;
                    return Ok(None);
                }
            };
            let output = peer.answer(&sdp).await?;
            tokio::try_join!(peer.connected(), backend.check())?;
            Ok::<_, anyhow::Error>(Some(output))
        };
        let Some(output) = (tokio::select! {
            biased;
            _ = stop.wait_for(|v| *v) => return Ok(()),
            result = timeout(Duration::from_millis(remaining), connect) => result??,
        }) else {
            return Ok(());
        };
        media::run(backend.clone(), peer, output, stop).await
    };
    let failed = tokio::select! {
        biased;
        _ = guard => false,
        // Let the Host enforce its ten-minute deadline and report it to the owner.
        result = timeout(Duration::from_secs(615), session) => !matches!(result, Ok(Ok(()))),
    };
    backend.retire();
    message["event"] = json!("call_ended");
    message["failed"] = json!(failed && !*watching.borrow());
    let _ = out.send(message).await;
    let _ = timeout(Duration::from_secs(2), backend.clear()).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn ringing() -> (Calls, oneshot::Receiver<Response>, watch::Receiver<bool>) {
        let calls = Calls::default();
        let (answer, response) = oneshot::channel();
        let (stop, stopped) = watch::channel(false);
        let mut watch = stopped.clone();
        *calls.0.lock().await = Some(Active {
            id: "current".into(),
            room: "!owner:test".into(),
            state_key: "key".into(),
            membership: "$member".into(),
            answer: Some(answer),
            stop,
            task: tokio::spawn(async move {
                let _ = watch.wait_for(|v| *v).await;
            }),
        });
        (calls, response, stopped)
    }

    #[tokio::test]
    async fn only_one_matching_answer_can_start_media() {
        let (calls, response, stopped) = ringing().await;
        let request =
            json!({"op":"call_answer", "call_id":"current","room_id":"!owner:test","sdp":"answer"});
        for (field, value) in [
            ("call_id", json!("replaced")),
            ("room_id", json!("!other:test")),
            ("sdp", json!("")),
            ("sdp", json!("x".repeat(MAX_SDP + 1))),
        ] {
            let mut invalid = request.clone();
            invalid[field] = value;
            assert!(calls.command(&invalid).await.is_err());
        }
        calls.command(&request).await.unwrap();
        assert!(matches!(response.await.unwrap(), Response::Answer(sdp) if sdp == "answer"));
        assert!(calls.command(&request).await.is_err());
        assert!(!*stopped.borrow());
        calls.stop().await;
        assert!(*stopped.borrow());
        assert!(calls.command(&request).await.is_err());
    }

    #[tokio::test]
    async fn decline_or_hangup_prevents_late_answers() {
        for decline in [false, true] {
            let (calls, response, stopped) = ringing().await;
            let mut request = json!({"op":"call_end","call_id":"current","room_id":"!owner:test","decline":decline});
            calls.command(&request).await.unwrap();
            if decline {
                assert!(matches!(response.await.unwrap(), Response::Decline));
            } else {
                assert!(*stopped.borrow());
            }
            request["op"] = json!("call_answer");
            request["sdp"] = json!("late");
            assert!(calls.command(&request).await.is_err());
            calls.stop().await;
        }
    }
}
