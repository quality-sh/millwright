mod pipe;
pub use pipe::run;
mod codec;
mod events;
mod paint;
use codec::{decode, encode};
use paint::BrowserBeginFrameScheduler;
#[cfg(test)]
mod tests {
    use super::{decode, encode, BrowserBeginFrameScheduler};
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
        assert_eq!(scheduler.queue(resume.clone()).unwrap().message, resume);
        assert!(scheduler.active());
    }

    // @provenance verification: examples
    // @provenance rule: rule_mw_render_capture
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
#[cfg(test)]
mod regression {
    use super::{decode, encode, BrowserBeginFrameScheduler as Scheduler};
    use serde_json::{json, Value};
    use tokio::time::{advance, Duration};
    fn cmd(s: &str, method: &str, id: i64) -> Value {
        json!({"sessionId":s,"method":method,"id":id})
    }
    #[test]
    fn binary_post_preserves_tagged_bytes_and_skips_invalid_text() {
        let mut wire = vec![0x9f, 0x79, 1, 0];
        wire.extend(0..=255);
        wire.extend([0xd6, 0x43, 0, 128, 255, 0xff]);
        assert_eq!(
            decode(&wire).unwrap(),
            json!([(0..128).map(char::from).collect::<String>(), "AID/"])
        );
    }
    #[test]
    fn deep_notification_is_dropped() {
        let mut wire = b"\xbf\x66method\x69Page.test".to_vec();
        wire.extend(b"\x66params\xd8\x18\x5a");
        wire.extend(641u32.to_be_bytes());
        wire.extend([0x9f; 320]);
        wire.push(0);
        wire.extend([0xff; 321]);
        assert!(super::codec::transcode(&wire).unwrap().is_none());
    }
    #[test]
    fn fullscreen_transition_needs_display_until_reply() {
        let mut q = Scheduler::default();
        q.event(&json!({"method":"Target.attachedToTarget","params":{"sessionId":"a","targetInfo":{"type":"page"}}}));
        for (id, params, skip) in [
            (
                1,
                json!({"arguments":[{"value":"() => panel.requestFullscreen()"}]}),
                false,
            ),
            (
                2,
                json!({"arguments":[{"value":"() => document.fullscreenElement"}]}),
                true,
            ),
            (
                3,
                json!({"functionDeclaration":"() => document.exitFullscreen()"}),
                false,
            ),
        ] {
            q.queue(
                json!({"sessionId":"a","id":id,"method":"Runtime.callFunctionOn","params":params}),
            );
            q.tick();
            let frame = q.next().unwrap();
            assert_eq!(frame["params"]["noDisplayUpdates"], skip);
            q.complete(frame["id"].as_i64().unwrap());
            q.complete(id);
        }
    }
    #[test]
    fn internal_ids_do_not_keep_pacing_alive() {
        let mut q = Scheduler::default();
        q.event(&json!({"method":"Target.attachedToTarget","params":{"sessionId":"a","targetInfo":{"type":"page"}}}));
        q.queue(cmd("a", "Runtime.evaluate", -1000000));
        for _ in 0..4 {
            q.tick();
            let frame = q.next().unwrap();
            q.complete(frame["id"].as_i64().unwrap());
        }
        assert!(!q.active());
    }
    #[test]
    fn deep_result_returns_session_error() {
        let mut wire = b"\xbf\x62id\x01\x66result\xd8\x18\x5a".to_vec();
        wire.extend(641u32.to_be_bytes());
        wire.extend([0x9f; 320]);
        wire.push(0);
        wire.extend([0xff; 320]);
        wire.extend(b"\x69sessionId\x61a\xff");
        let reply = decode(&wire).unwrap();
        assert_eq!(reply["id"], 1);
        assert_eq!(reply["sessionId"], "a");
        assert_eq!(reply["error"]["code"], -32000);
        assert!(reply["error"]["message"]
            .as_str()
            .unwrap()
            .contains("CBOR: stack limit exceeded"));
        assert!(reply.get("result").is_none());
    }
    // @provenance verification: examples
    // @provenance rule: rule_mw_render_callbacks
    #[test]
    fn navigation_burst_skips_display_until_capture() {
        let mut q = Scheduler::default();
        for sid in ["a", "b", "c", "d"] {
            q.event(&json!({"method":"Target.attachedToTarget","params":{"sessionId":sid,"targetInfo":{"type":"page"}}}));
            q.queue(cmd(sid, "Page.navigate", 1));
            q.tick();
            let burst = q.next().unwrap();
            assert_eq!(burst["params"]["noDisplayUpdates"], true);
            q.queue(cmd(sid, "Page.captureScreenshot", 2));
            q.event(&json!({"id":burst["id"],"result":{"hasDamage":false}}));
            let barrier = q.next().unwrap();
            assert_eq!(barrier["params"]["noDisplayUpdates"], false);
            q.event(&json!({"id":barrier["id"],"result":{"hasDamage":true}}));
            assert_eq!(q.next().unwrap()["id"], 2);
            q.tick();
            let readback = q.next().unwrap();
            assert_eq!(readback["params"]["noDisplayUpdates"], false);
            q.complete(readback["id"].as_i64().unwrap());
            q.complete(2);
            q.tick();
            assert_eq!(q.next().unwrap()["params"]["noDisplayUpdates"], true);
            q.detach(sid);
        }
    }
    // @provenance verification: examples
    // @provenance rule: rule_mw_render_input
    #[test]
    fn wheel_waits_for_display_commit() {
        let mut q = Scheduler::default();
        q.event(&json!({"method":"Target.attachedToTarget","params":{"sessionId":"a","targetInfo":{"type":"page"}}}));
        q.queue(json!({"sessionId":"a","id":7,"method":"Input.dispatchMouseEvent","params":{"type":"mouseWheel"}}));
        let frame = q.next().unwrap();
        q.complete(frame["id"].as_i64().unwrap());
        assert_eq!(q.next().unwrap()["id"], 7);
        q.tick();
        assert_eq!(q.next().unwrap()["params"]["noDisplayUpdates"], false);
    }
    // @provenance verification: examples
    // @provenance rule: rule_mw_render_input
    #[test]
    fn navigation_does_not_cancel_pending_stability_check() {
        let mut q = Scheduler::default();
        q.event(&json!({"method":"Target.attachedToTarget","params":{"sessionId":"a","targetInfo":{"type":"page"}}}));
        q.queue(cmd("a", "Runtime.callFunctionOn", 7));
        q.event(&json!({"sessionId":"a","method":"Page.frameNavigated","params":{"frame":{"id":"top","url":"about:blank"},"type":"Navigation"}}));
        for _ in 0..5 {
            q.tick();
            let frame = q.next().unwrap();
            q.complete(frame["id"].as_i64().unwrap());
        }
        q.complete(7);
        assert!(!q.active());
    }
    #[test]
    fn string16_keys() {
        assert_eq!(
            decode(&[
                0xbf, 0x42, 0xbb, 3, 0x44, 0x3d, 0xd8, 0, 0xde, 0x46, 0xe5, 0x65, 0x2c, 0x67, 0x9e,
                0x8a, 1, 0xff
            ])
            .unwrap(),
            json!({"λ":"😀","日本語":1})
        );
    }
    #[test]
    fn malformed() {
        for frame in [&[0x41, 1][..], &[0xc2, 1], &[0xd8, 24, 0x42, 1, 2]] {
            assert!(decode(frame).is_err());
        }
    }
    #[test]
    fn depth() {
        let mut v = json!(1);
        for _ in 0..100 {
            v = json!([v]);
        }
        assert_eq!(decode(&encode(&v).unwrap()).unwrap(), v);
    }
    #[test]
    fn dialog_during_capture() {
        let mut q = Scheduler::default();
        q.queue(cmd("a", "Page.captureScreenshot", 1));
        let frame = q.next().unwrap();
        for name in [
            "Page.handleJavaScriptDialog",
            "Debugger.resume",
            "Page.stopLoading",
            "Runtime.runIfWaitingForDebugger",
        ] {
            assert!(q.queue(cmd("a", name, 2)).is_some());
        }
        q.event(&json!({"id":frame["id"]}));
        assert_eq!(q.next().unwrap()["id"], 1);
    }
    // @provenance verification: examples
    // @provenance rule: rule_mw_render_callbacks
    #[tokio::test(start_paused = true)]
    async fn slow_animation_keeps_the_browser_frame_slot_until_ack() {
        let mut q = Scheduler::default();
        q.event(&json!({"method":"Target.attachedToTarget","params":{"sessionId":"a","targetInfo":{"type":"page"}}}));
        q.tick();
        let frame = q.next().unwrap();
        q.queue(cmd("b", "HeadlessExperimental.beginFrame", 2));
        advance(Duration::from_secs(10)).await;
        q.tick();
        assert!(q.next().is_none());
        q.complete(frame["id"].as_i64().unwrap());
        assert_eq!(q.next().unwrap()["id"], 2);
        advance(Duration::from_secs(10)).await;
        q.tick();
        assert!(q.next().is_none());
        q.complete(2);
        assert_eq!(q.next().unwrap()["sessionId"], "a");
    }
    #[tokio::test(start_paused = true)]
    async fn watchdog_and_busy_reply_do_not_release_capture() {
        let mut q = Scheduler::default();
        q.queue(cmd("a", "Page.captureScreenshot", 3));
        let first = q.next().unwrap();
        advance(Duration::from_millis(501)).await;
        q.tick();
        assert!(q.next().is_none());
        q.event(
            &json!({"id":first["id"],"error":{"code":-32000,"message":"Another frame is pending"}}),
        );
        assert!(q.next().is_none());
        q.tick();
        let retry = q.next().unwrap();
        assert_eq!(retry["method"], "HeadlessExperimental.beginFrame");
        q.event(
            &json!({"id":retry["id"],"error":{"code":-32000,"message":"Another frame is pending"}}),
        );
        q.complete(first["id"].as_i64().unwrap());
        assert!(q.next().is_none());
        q.tick();
        let flush = q.next().unwrap();
        assert_eq!(flush["params"]["noDisplayUpdates"], false);
        q.complete(flush["id"].as_i64().unwrap());
        assert_eq!(q.next().unwrap()["id"], 3);
    }
    #[tokio::test(start_paused = true)]
    async fn stalled_target_yields() {
        let mut q = Scheduler::default();
        q.queue(cmd("a", "Page.captureScreenshot", 1));
        let first = q.next().unwrap();
        advance(Duration::from_secs(2)).await;
        q.tick();
        assert_eq!(q.queue(cmd("b", "Runtime.evaluate", 2)).unwrap()["id"], 2);
        q.queue(cmd("b", "Page.captureScreenshot", 3));
        assert!(q.next().is_none());
        q.detach("a");
        let next = q.next().unwrap();
        assert_eq!(next["sessionId"], "b");
        q.complete(first["id"].as_i64().unwrap());
        assert!(q.next().is_none());
        q.complete(next["id"].as_i64().unwrap());
        assert_eq!(q.next().unwrap()["id"], 3);
    }
    #[test]
    fn busy_frame_holds_siblings_until_its_target_is_ready() {
        for method in ["Page.captureScreenshot", "HeadlessExperimental.beginFrame"] {
            let mut q = Scheduler::default();
            q.queue(cmd("a", method, 1));
            q.queue(cmd("b", "Page.captureScreenshot", 2));
            let first = q.next().unwrap();
            q.reply(first["id"].as_i64().unwrap(), true);
            assert!(q.next().is_none());
            q.tick();
            let probe = q.next().unwrap();
            assert_eq!(probe["sessionId"], "a");
            assert!(probe["id"].as_i64().unwrap() <= -1000000);
            q.complete(probe["id"].as_i64().unwrap());
            if method == "Page.captureScreenshot" {
                assert_eq!(q.next().unwrap()["id"], 1);
            }
            assert_eq!(q.next().unwrap()["sessionId"], "b");
        }
    }
    #[test]
    fn detach_waits_for_its_frame_but_close_can_interrupt_a_barrier() {
        let mut q = Scheduler::default();
        q.queue(cmd("page", "HeadlessExperimental.beginFrame", 1));
        q.next().unwrap();
        let detach =
            json!({"method":"Target.detachFromTarget","params":{"sessionId":"page"},"id":2});
        assert!(q.queue(detach.clone()).is_none());
        q.queue(cmd("b", "Page.captureScreenshot", 3));
        assert!(q.next().is_none());
        q.complete(1);
        assert_eq!(q.next().unwrap().message, detach);
        q.next().unwrap();
        assert_eq!(q.queue(cmd("b", "Page.close", 4)).unwrap()["id"], 4);
    }
    #[test]
    fn detaching_a_parent_releases_descendant_work() {
        let mut q = Scheduler::default();
        for (parent, child) in [("a", "child"), ("child", "leaf")] {
            q.event(
                &json!({"method":"Target.attachedToTarget","sessionId":parent,
                "params":{"sessionId":child,"targetInfo":{"type":"iframe"}}}),
            );
        }
        q.queue(cmd("leaf", "DOM.getBoxModel", 1));
        let first = q.next().unwrap();
        q.queue(cmd("b", "Page.captureScreenshot", 2));
        q.detach("a");
        assert_eq!(q.next().unwrap()["sessionId"], "b");
        q.complete(first["id"].as_i64().unwrap());
        assert!(q.next().is_none());
    }
    #[tokio::test(start_paused = true)]
    async fn finite_animation() {
        let mut q = Scheduler::default();
        q.event(&json!({"method":"Target.attachedToTarget","params":{"sessionId":"a","targetInfo":{"type":"page"}}}));
        q.event(&json!({"method":"Animation.animationStarted","sessionId":"a","params":{"animation":{"id":"one","source":{"duration":100}}}}));
        for _ in 0..12 {
            advance(Duration::from_millis(20)).await;
            q.tick();
            if let Some(frame) = q.next() {
                q.complete(frame["id"].as_i64().unwrap());
            }
        }
        assert!(!q.active());
        q.event(&json!({"method":"Network.requestWillBeSent","sessionId":"a","params":{"requestId":"old"}}));
        q.event(&json!({"method":"Page.frameNavigated","sessionId":"a","params":{"frame":{"id":"new"}}}));
        for _ in 0..5 {
            q.tick();
            if let Some(frame) = q.next() {
                q.complete(frame["id"].as_i64().unwrap());
            }
        }
        assert!(!q.active());
    }
}
