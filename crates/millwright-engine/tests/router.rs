use futures_util::{SinkExt, StreamExt};
use millwright_engine::router::Router;
use tokio::net::TcpListener;
use tokio_tungstenite::{
    accept_async, connect_async,
    tungstenite::{client::IntoClientRequest, Error, Message},
};

#[tokio::test]
async fn refused_upgrades_do_not_consume_a_root() {
    let mut roots = vec![];
    for name in ["left", "right"] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        roots.push(
            format!("ws://{}/root", listener.local_addr().unwrap())
                .parse()
                .unwrap(),
        );
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let mut socket = accept_async(stream).await.unwrap();
                socket.send(Message::text(name)).await.unwrap();
                socket.close(None).await.unwrap();
            }
        });
    }
    let router = Router::bind(roots).await.unwrap();
    let url = router.endpoint().clone();
    assert_eq!(url.path().len(), 65);
    let task = tokio::spawn(router.serve());
    let mut hostile = url.as_str().into_client_request().unwrap();
    hostile
        .headers_mut()
        .insert("origin", "null".parse().unwrap());
    for request in [
        hostile,
        url.join("/json")
            .unwrap()
            .as_str()
            .into_client_request()
            .unwrap(),
    ] {
        assert!(matches!(connect_async(request).await,Err(Error::Http(res)) if res.status()==403));
    }
    for name in ["left", "right", "left"] {
        let (mut socket, _) = connect_async(url.as_str()).await.unwrap();
        assert_eq!(socket.next().await.unwrap().unwrap(), Message::text(name));
    }
    task.abort();
}
