//! The media endpoint for the native Codex WebRTC session. Only SDP crosses stdio.
use anyhow::{Context, Result, ensure};
use libwebrtc::{
    audio_source::native::NativeAudioSource, audio_stream::native::NativeAudioStream,
    peer_connection_factory::native::PeerConnectionFactoryExt, prelude::*,
};
use tokio::sync::watch;

pub const RATE: u32 = 48_000;
pub const MAX_SDP: usize = 64 * 1024;

pub struct Peer {
    connection: PeerConnection,
    _factory: PeerConnectionFactory,
    _events: DataChannel,
    pub input: NativeAudioSource,
    state: watch::Receiver<PeerConnectionState>,
}

impl Peer {
    pub fn new() -> Result<Self> {
        let factory = PeerConnectionFactory::default();
        let mut config = RtcConfiguration::default();
        config.continual_gathering_policy = ContinualGatheringPolicy::GatherOnce;
        let connection = factory.create_peer_connection(config)?;
        let (tx, state) = watch::channel(PeerConnectionState::New);
        connection.on_connection_state_change(Some(Box::new(move |s| {
            tx.send_replace(s);
        })));
        let input = NativeAudioSource::new(Default::default(), RATE, 1, 0);
        let track = factory.create_audio_track(&uuid::Uuid::new_v4().to_string(), input.clone());
        connection.add_track(
            MediaStreamTrack::Audio(track),
            &[uuid::Uuid::new_v4().to_string()],
        )?;
        let events = connection.create_data_channel("oai-events", Default::default())?;
        Ok(Self {
            connection,
            _factory: factory,
            _events: events,
            input,
            state,
        })
    }

    pub async fn offer(&self) -> Result<String> {
        // The Realtime API is a single offer/answer exchange. The remote ICE-lite
        // peer supplies its candidates in the answer and we initiate connectivity.
        let description = self
            .connection
            .create_offer(OfferOptions {
                offer_to_receive_audio: true,
                ..Default::default()
            })
            .await?;
        let sdp = description.to_string();
        ensure!(sdp.len() <= MAX_SDP, "Offer too large");
        self.connection.set_local_description(description).await?;
        Ok(sdp)
    }

    pub async fn answer(&self, sdp: &str) -> Result<NativeAudioStream> {
        ensure!(sdp.len() <= MAX_SDP, "Answer too large");
        let answer = SessionDescription::parse(sdp, SdpType::Answer)
            .map_err(|_| anyhow::anyhow!("Invalid voice answer"))?;
        self.connection.set_remote_description(answer).await?;
        let track = self
            .connection
            .receivers()
            .into_iter()
            .find_map(|rx| match rx.track()? {
                MediaStreamTrack::Audio(track) => Some(track),
                _ => None,
            })
            .context("No voice track")?;
        Ok(NativeAudioStream::new(track, RATE as i32, 1))
    }

    pub async fn connected(&self) -> Result<()> {
        let mut state = self.state.clone();
        let ready = state
            .wait_for(|s| {
                !matches!(
                    s,
                    PeerConnectionState::New | PeerConnectionState::Connecting
                )
            })
            .await?;
        ensure!(
            *ready == PeerConnectionState::Connected,
            "Voice connection failed"
        );
        Ok(())
    }

    pub async fn disconnected(&self) {
        let mut state = self.state.clone();
        let _ = state
            .wait_for(|s| {
                matches!(
                    s,
                    PeerConnectionState::Closed
                        | PeerConnectionState::Failed
                        | PeerConnectionState::Disconnected
                )
            })
            .await;
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.connection.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt;
    use std::time::Duration;
    use tokio::time::timeout;

    async fn audible(mut frames: NativeAudioStream) -> Result<()> {
        while let Some(frame) = frames.next().await {
            ensure!(frame.sample_rate == RATE && frame.num_channels == 1);
            if frame.data.iter().any(|sample| sample.unsigned_abs() > 500) {
                return Ok(());
            }
        }
        anyhow::bail!("Missing Opus audio")
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn audio_only_round_trip() -> Result<()> {
        timeout(Duration::from_secs(12), async {
            let a = Peer::new()?;
            let b = Peer::new()?;
            let sdp = a.offer().await?;
            ensure!(sdp.contains("m=audio") && sdp.contains("a=sendrecv") && !sdp.contains("m=video"));
            let offer = SessionDescription::parse(&sdp, SdpType::Offer).unwrap();
            b.connection.set_remote_description(offer).await?;
            let answer = b.connection.create_answer(Default::default()).await?;
            b.connection.set_local_description(answer).await?;
            while b.connection.ice_gathering_state() != IceGatheringState::Complete {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let a_recv = a.answer(&b.connection.current_local_description().unwrap().to_string()).await?;
            let Some(MediaStreamTrack::Audio(track)) = b.connection.receivers()[0].track() else {
                anyhow::bail!("Missing caller audio");
            };
            let b_recv = NativeAudioStream::new(track, RATE as i32, 1);
            tokio::try_join!(a.connected(), b.connected())?;
            let feed = async {
                let mut frame = AudioFrame::new(RATE, 1, 480);
                for (i, sample) in frame.data.to_mut().iter_mut().enumerate() {
                    *sample = if i % 60 < 30 { 5000 } else { -5000 };
                }
                for _ in 1..400 {
                    a.input.capture_frame(&frame).await?;
                    b.input.capture_frame(&frame).await?;
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                Err::<(), anyhow::Error>(anyhow::anyhow!("No audio"))
            };
            tokio::select! {
                res = feed => res,
                res = async { tokio::try_join!(audible(a_recv), audible(b_recv)) } => res.map(|_| ()),
            }
        }).await?
    }
}
