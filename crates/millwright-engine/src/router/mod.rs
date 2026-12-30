use anyhow::{ensure, Result};
use futures_util::{SinkExt, StreamExt};
use std::{
    net::SocketAddr,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};
use subtle::ConstantTimeEq;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::{protocol::WebSocketConfig, Error, Message};
use tokio_tungstenite::{
    accept_hdr_async_with_config, connect_async_with_config,
    tungstenite::handshake::server::{Request, Response},
};
use url::Url;
pub(crate) fn config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_frame_size(None)
        .max_message_size(Some(256 << 20))
}
async fn pump(
    mut source: impl futures_util::Stream<Item = Result<Message, Error>> + Unpin,
    mut sink: impl futures_util::Sink<Message, Error = Error> + Unpin,
) -> Result<()> {
    let (tx, mut rx) = tokio::sync::mpsc::channel(16);
    let read = async move {
        while let Some(msg) = source.next().await {
            tx.send(msg).await?;
        }
        Ok::<_, anyhow::Error>(())
    };
    let write = async move {
        while let Some(msg) = rx.recv().await {
            sink.send(msg?).await?;
        }
        Ok::<_, anyhow::Error>(())
    };
    tokio::try_join!(read, write)?;
    Ok(())
}

pub struct Router {
    roots: Vec<Url>,
    next: AtomicUsize,
    listener: TcpListener,
    endpoint: Url,
}
impl Router {
    pub async fn bind(roots: Vec<Url>) -> Result<Self> {
        ensure!(!roots.is_empty(), "supply launchServer wsEndpoint URLs");
        for root in &roots {
            ensure!(
                root.scheme() == "ws"
                    && matches!(root.host(),Some(url::Host::Ipv4(ip)) if ip.is_loopback())
                    && root.port_or_known_default().is_some(),
                "expected ws://127.0.0.1:port/path"
            );
        }
        let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await?;
        let secret = rand::random::<[u8; 32]>()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let endpoint = Url::parse(&format!("ws://{}/{secret}", listener.local_addr()?))?;
        Ok(Self {
            roots,
            next: 0.into(),
            listener,
            endpoint,
        })
    }
    pub fn endpoint(&self) -> &Url {
        &self.endpoint
    }
    pub async fn serve(self) -> Result<()> {
        let router = Arc::new(self);
        loop {
            let (stream, _) = router.listener.accept().await?;
            let r = router.clone();
            tokio::spawn(async move {
                let _ = r.relay(stream).await;
            });
        }
    }
    async fn relay(&self, stream: TcpStream) -> Result<()> {
        stream.set_nodelay(true)?;
        let client = accept_hdr_async_with_config(
            stream,
            |req: &Request, response: Response| {
                if req.headers().contains_key("origin")
                    || !bool::from(
                        req.uri()
                            .path()
                            .as_bytes()
                            .ct_eq(self.endpoint.path().as_bytes()),
                    )
                    || req.uri().query().is_some()
                {
                    return Err(Response::builder().status(403).body(None).unwrap());
                }
                Ok(response)
            },
            Some(config()),
        )
        .await?;
        let root = &self.roots[self.next.fetch_add(1, Ordering::Relaxed) % self.roots.len()];
        let (server, _) = connect_async_with_config(root.as_str(), Some(config()), true).await?;
        let (to_client, from_client) = client.split();
        let (to_server, from_server) = server.split();
        tokio::select! { result=pump(from_client,to_server)=>result,result=pump(from_server,to_client)=>result }
    }
}
