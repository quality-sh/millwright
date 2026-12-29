pub mod browser;
pub mod cdp_shim;
pub mod proxy;
pub mod router;
pub mod state;
use axum::{
    body::Bytes,
    extract::State,
    http::{Method, StatusCode},
    response::Response,
    Router,
};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::Mutex;
use uuid::Uuid;
#[derive(Debug)]
pub struct Fault(pub String, pub String);
pub type Result<T = Value> = std::result::Result<T, Fault>;
impl Fault {
    pub fn new(code: &str) -> Self {
        Self(code.into(), code.into())
    }
    pub fn detail(code: &str, msg: impl ToString) -> Self {
        Self(code.into(), msg.to_string())
    }
    pub fn internal(e: impl ToString) -> Self {
        Self::detail("unknown error", e)
    }
}
fn invalid() -> Fault {
    Fault::new("invalid argument")
}
fn text(v: &Value) -> Result<&str> {
    v.as_str().ok_or_else(invalid)
}
