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
}
