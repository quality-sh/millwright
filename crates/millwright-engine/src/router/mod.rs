use anyhow::{ensure, Result};
use futures_util::{SinkExt, StreamExt};
use std::{
    net::SocketAddr,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{
    accept_hdr_async, connect_async,
    tungstenite::handshake::server::{Request, Response},
};
use url::Url;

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
        let mut client = accept_hdr_async(stream, |req: &Request, response: Response| {
            if req.headers().contains_key("origin")
                || req.uri().path() != self.endpoint.path()
                || req.uri().query().is_some()
            {
                return Err(Response::builder().status(403).body(None).unwrap());
            }
            Ok(response)
        })
        .await?;
        let root = &self.roots[self.next.fetch_add(1, Ordering::Relaxed) % self.roots.len()];
        let (mut server, _) = connect_async(root.as_str()).await?;
        loop {
            tokio::select! {
                item=client.next()=>match item{Some(Ok(msg))=>server.send(msg).await?,_=>break},
                item=server.next()=>match item{Some(Ok(msg))=>client.send(msg).await?,_=>break},
            }
        }
        Ok(())
    }
}
