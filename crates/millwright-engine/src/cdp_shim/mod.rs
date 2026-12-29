mod pipe;
pub use pipe::run;
mod codec;
mod paint;
use codec::{decode, encode};
use paint::BrowserBeginFrameScheduler;
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn protocol_envelopes() {
        let msg = json!({"id":-1000000,"params":{"items":[true,null,1.125,"λ","😀"]}});
        let wire = encode(&msg).unwrap();
        assert_eq!(&wire[..3], &[0xd8, 24, 0x5a]);
        assert_eq!(wire[7], 0xbf);
        assert_eq!(decode(&wire).unwrap(), msg);
        assert_eq!(decode(&[0xd6, 0x43, 0, 1, 255]).unwrap(), "AAH/");
    }

    #[test]
    fn a_frame_cannot_block_another_targets_debugger_resume() {
        let mut scheduler = BrowserBeginFrameScheduler::default();
        scheduler.event(&json!({"method":"Target.attachedToTarget","params":{"sessionId":"b","waitingForDebugger":true,"targetInfo":{"type":"page"}}}));
        assert!(!scheduler.active());
        scheduler.queue(json!({"sessionId":"a","method":"Page.captureScreenshot","id":1}));
        assert_eq!(
            scheduler.next().unwrap()["method"],
            "HeadlessExperimental.beginFrame"
        );
        let resume = json!({"sessionId":"b","method":"Runtime.runIfWaitingForDebugger","id":2});
        assert_eq!(scheduler.queue(resume.clone()), Some(resume));
        assert!(scheduler.active());
    }

    #[test]
    fn serialized_detach() {
        let mut scheduler = BrowserBeginFrameScheduler::default();
        for (session, method) in [
            ("a", "Page.captureScreenshot"),
            ("b", "Page.startScreencast"),
        ] {
            scheduler.queue(json!({"id":1,"sessionId":session,"method":method}));
        }
        let first = scheduler.next().unwrap();
        assert_eq!(first["sessionId"], "a");
        assert!(scheduler.next().is_none());
        scheduler.detach("b");
        scheduler.complete(first["id"].as_i64().unwrap());
        assert_eq!(
            scheduler.next().unwrap()["method"],
            "Page.captureScreenshot"
        );
        assert!(scheduler.next().is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn external_frame_uses_same_viz_slot_and_pacing_stops() {
        let mut scheduler = BrowserBeginFrameScheduler::default();
        scheduler.event(&json!({"method":"Target.attachedToTarget","params":{"sessionId":"a","targetInfo":{"type":"page"}}}));
        scheduler
            .queue(json!({"sessionId":"a","method":"HeadlessExperimental.beginFrame","id":17}));
        scheduler.queue(json!({"sessionId":"b","method":"DOM.getBoxModel","id":18}));
        assert_eq!(scheduler.next().unwrap()["id"], 17);
        assert!(scheduler.next().is_none());
        scheduler.event(&json!({"sessionId":"a","id":17,"result":{}}));
        for _ in 0..2 {
            let frame = scheduler.next().unwrap();
            assert_eq!(frame["method"], "HeadlessExperimental.beginFrame");
            assert_eq!(frame["params"]["noDisplayUpdates"], false);
            assert!(scheduler.next().is_none());
            scheduler.complete(frame["id"].as_i64().unwrap());
        }
        assert_eq!(scheduler.next().unwrap()["id"], 18);
        for _ in 0..5 {
            tokio::time::advance(std::time::Duration::from_millis(16)).await;
            scheduler.tick();
            if let Some(frame) = scheduler.next() {
                scheduler.complete(frame["id"].as_i64().unwrap());
            }
        }
        assert!(!scheduler.active());
        assert!(scheduler.next().is_none());
    }
}
