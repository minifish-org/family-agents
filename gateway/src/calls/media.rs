//! Bridge the authenticated caller's microphone to Realtime. Raw frames live
//! for one capture operation, and neither peer uses a system audio device.
use super::{
    backend::CallRoom,
    peer::{Peer, RATE},
};
use anyhow::{Context, Result, bail, ensure};
use futures_util::StreamExt;
use libwebrtc::{audio_stream::native::NativeAudioStream, prelude::AudioFrame};
use matrix_rtc_call::{CallIntent, CallJoinOptions, CallKind, CallStatus, JoinOptions, RtcClient};
use matrix_rtc_call_sdk::{CallEvent, LiveKitAttachOptions, LiveKitAttachment, attach_livekit};
use matrix_rtc_core::{LiveKitTransport, RoomOptions, compat::MembershipFormat};
use matrix_rtc_transport::{
    FrameEncryptionState, MediaStreamKind, PublishOptions, TransportConnection,
};
use std::{sync::Arc, time::Duration};
use tokio::{sync::watch, time::timeout};

const MIC: MediaStreamKind = MediaStreamKind::Microphone;

pub async fn run(
    backend: Arc<CallRoom>,
    peer: Peer,
    output: NativeAudioStream,
    mut stop: watch::Receiver<bool>,
) -> Result<()> {
    let client = RtcClient::new(backend.clone());
    let join = async {
        let room = client
            .room(
                backend.id(),
                RoomOptions {
                    format: MembershipFormat::RoomState,
                },
            )
            .await?;
        room.seeded().await;
        let call = room
            .join_call(CallJoinOptions {
                join: JoinOptions::application("m.call")
                    .transport(LiveKitTransport::service(&backend.service))
                    .degraded_lifetime_ms(90_000),
                kind: CallKind::Direct { ring: None },
                intent: Some(CallIntent::Audio),
                reactions: None,
            })
            .await?;
        Ok::<_, anyhow::Error>((room, call))
    };
    let (room, call) = tokio::select! {
        biased;
        _ = stop.wait_for(|s| *s) => return Ok(()),
        joined = timeout(Duration::from_secs(12), join) => joined??,
    };

    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()?;
    let attach = attach_livekit(
        &call,
        room.backend().clone(),
        LiveKitAttachOptions {
            http: Some(http),
            auto_subscribe: true,
            stability: Default::default(),
            own_reconnect_budget: Some(Duration::from_secs(8)),
            sfu_fallback: false,
            allow_livekit_get_token: false,
        },
    );
    let mut attached = None;
    let mut status = call.subscribe_status();
    let media = async {
        let live = timeout(Duration::from_secs(15), attach).await??;
        ensure!(live.media.own_connection.is_some(), "No LiveKit connection");
        live.media.engine.set_receive_video(false);
        let live = attached.insert(live);
        bridge(&backend, live, &peer, output).await
    };
    let result = tokio::select! {
        biased;
        _ = stop.wait_for(|s| *s) => Ok(()),
        _ = status.wait_for(|s| matches!(s, CallStatus::Ended { .. })) => Ok(()),
        _ = peer.disconnected() => Err(anyhow::anyhow!("Voice peer disconnected")),
        result = media => result,
    };
    backend.retire();
    drop(peer);
    let _ = timeout(Duration::from_secs(3), async {
        let _ = call.leave(Default::default()).await;
        if let Some(live) = attached {
            live.media.engine.shutdown().await;
            if let Some(connection) = live.media.own_connection {
                let _ = connection.close().await;
            }
        }
    })
    .await;
    result
}

async fn bridge(
    room: &CallRoom,
    live: &LiveKitAttachment,
    peer: &Peer,
    mut output: NativeAudioStream,
) -> Result<()> {
    let engine = &live.media.engine;
    let caller = format!("{}:{}", room.config.owner_id, room.ring.device);
    let mut events = engine.subscribe_events();
    let mut unverified = engine.subscribe_unverified_participants();
    let mut input = timeout(Duration::from_secs(20), async {
        loop {
            if live.key_bridge.key_for(&caller).is_some()
                && let Some(track) = engine.remote_track(&caller, MIC)
                && let Some(frames) = track.audio_frames()
            {
                return Ok::<_, anyhow::Error>(frames);
            }
            match events.recv().await? {
                CallEvent::UnknownParticipant { .. } | CallEvent::ParticipantLeft { .. } => {
                    bail!("Unexpected call participant")
                }
                _ => {}
            }
        }
    })
    .await??;
    room.check().await?;
    ensure!(
        unverified.borrow().is_empty(),
        "Unexpected call participant"
    );
    let mic = engine.publish(PublishOptions::microphone()).await?;
    let to_codex = async {
        while let Some(frame) = input.next().await {
            ensure!(
                frame.sample_rate == RATE
                    && frame.num_channels == 1
                    && frame.samples_per_channel == RATE / 100,
                "Invalid microphone format"
            );
            peer.input
                .capture_frame(&AudioFrame {
                    data: frame.data.into(),
                    sample_rate: frame.sample_rate,
                    num_channels: frame.num_channels,
                    samples_per_channel: frame.samples_per_channel,
                })
                .await?;
        }
        bail!("Caller audio stopped")
    };
    let to_matrix = async {
        while let Some(frame) = output.next().await {
            mic.capture_audio(matrix_rtc_transport::AudioFrame {
                data: frame.data.into_owned(),
                sample_rate: frame.sample_rate,
                num_channels: frame.num_channels,
                samples_per_channel: frame.samples_per_channel,
            })
            .await?;
        }
        bail!("Voice output stopped")
    };
    let guard = async {
        loop {
            match events.recv().await.context("Lost call state")? {
                CallEvent::UnknownParticipant { .. } | CallEvent::ParticipantLeft { .. } => {
                    return Ok(());
                }
                CallEvent::StreamStopped {
                    member_id,
                    kind: MIC,
                } if member_id == caller => return Ok(()),
                CallEvent::FrameEncryptionState { state, .. }
                    if state != FrameEncryptionState::Ok =>
                {
                    bail!("Media encryption failed")
                }
                _ => {}
            }
        }
    };
    tokio::select! {
        biased;
        _ = unverified.wait_for(|participants| !participants.is_empty()) => Ok(()),
        result = guard => result,
        result = to_codex => result,
        result = to_matrix => result,
    }
}
