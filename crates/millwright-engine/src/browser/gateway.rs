use super::{json, Message, Page, SinkExt, StreamExt, Value};
use axum::{body::Body, extract::Request, http::StatusCode, response::Response};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hyper_util::rt::TokioIo;
use subtle::ConstantTimeEq;
use tokio_tungstenite::{
    connect_async,
    tungstenite::{handshake::server::create_response, protocol::Role},
    WebSocketStream,
};

pub struct Ticket([u8; 32]);
impl Default for Ticket {
    fn default() -> Self {
        Self(rand::random())
    }
}
impl Ticket {
    pub fn encoded(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.0)
    }
    pub fn upgrade(
        &self,
        token: &str,
        page: &Page,
        mut req: Request,
    ) -> std::result::Result<Response, StatusCode> {
        if page.packed() || !bool::from(self.encoded().as_bytes().ct_eq(token.as_bytes())) {
            return Err(StatusCode::FORBIDDEN);
        }
        let upgrade = hyper::upgrade::on(&mut req);
        let response = create_response(&req.map(|_| ())).map_err(|_| StatusCode::BAD_REQUEST)?;
        let base = page
            .cdp
            .endpoint
            .split_once("/devtools/")
            .ok_or(StatusCode::SERVICE_UNAVAILABLE)?
            .0;
        let url = format!("{base}/devtools/page/{}", page.handle);
        tokio::spawn(async move {
            let Ok(stream) = upgrade.await else { return };
            let mut client =
                WebSocketStream::from_raw_socket(TokioIo::new(stream), Role::Server, None).await;
            let Ok((mut chrome, _)) = connect_async(url).await else {
                return;
            };
            loop {
                tokio::select! {
                    msg=client.next()=>{
                        let body = match msg {
                            Some(Ok(Message::Text(body))) => body,
                            Some(Ok(Message::Ping(data))) => {
                                if client.send(Message::Pong(data)).await.is_err() { break }
                                continue
                            }
                            Some(Ok(Message::Pong(_))) => continue,
                            _ => break,
                        };
                        let Ok(v)=serde_json::from_str::<Value>(&body) else{break};
                        if !allowed(&v){
                            let error=json!({"id":v["id"],"error":{"code":-32601,"message":"Command not available"}});
                            if client.send(Message::Text(error.to_string().into())).await.is_err(){break}
                        }else if chrome.send(Message::Text(v.to_string().into())).await.is_err(){break}
                    }
                    msg=chrome.next()=>{
                        let body = match msg {
                            Some(Ok(Message::Text(body))) => body,
                            Some(Ok(Message::Ping(data))) => {
                                if chrome.send(Message::Pong(data)).await.is_err() { break }
                                continue
                            }
                            Some(Ok(Message::Pong(_))) => continue,
                            _ => break,
                        };
                        if client.send(Message::Text(body)).await.is_err(){break}
                    }
                }
            }
        });
        Ok(response.map(|_| Body::empty()))
    }
}
fn allowed(v: &Value) -> bool {
    v["id"].is_u64()
        && v.get("sessionId").is_none()
        && matches!(
            v["method"].as_str(),
            Some(
                "Runtime.evaluate"
                    | "Runtime.enable"
                    | "Runtime.disable"
                    | "Runtime.getProperties"
                    | "Runtime.releaseObject"
                    | "Page.enable"
                    | "Page.disable"
                    | "Page.getFrameTree"
                    | "Page.getLayoutMetrics"
                    | "Page.captureScreenshot"
                    | "Network.enable"
                    | "Network.disable"
                    | "Network.getResponseBody"
                    | "DOM.enable"
                    | "DOM.getDocument"
                    | "DOM.querySelector"
                    | "DOM.querySelectorAll"
                    | "Log.enable"
                    | "Performance.getMetrics"
            )
        )
}
#[test]
fn rejects_routing_and_privileged_domains() {
    for method in [
        "Target.attachToTarget",
        "Browser.close",
        "Network.setBlockedURLs",
        "Storage.getCookies",
    ] {
        assert!(!allowed(&json!({"id":1,"method":method})));
    }
    assert!(!allowed(
        &json!({"id":1,"method":"Runtime.evaluate","sessionId":"other"})
    ));
}
