pub mod browser;
pub mod cdp_shim;
pub mod cli;
mod process;
pub mod proxy;
pub mod router;
pub mod state;
use serde_json::Value;
#[derive(Debug, thiserror::Error)]
#[error("{0}: {1}")]
pub struct EngineError(pub ErrorCode, pub String);
pub use EngineError as Fault;
pub type Result<T = Value> = std::result::Result<T, Fault>;
impl Fault {
    pub fn new(code: &str) -> Self {
        Self(ErrorCode::parse(code), code.into())
    }
    pub fn detail(code: &str, msg: impl ToString) -> Self {
        Self(ErrorCode::parse(code), msg.to_string())
    }
    pub fn internal(e: impl ToString) -> Self {
        Self::detail("unknown error", e)
    }
}
pub fn invalid() -> Fault {
    Fault::new("invalid argument")
}
pub fn text(v: &Value) -> Result<&str> {
    v.as_str().ok_or_else(invalid)
}

macro_rules! error_codes {
    ($($variant:ident => $wire:literal),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
        pub enum ErrorCode { $(#[serde(rename=$wire)] $variant),+ }
        impl ErrorCode {
            fn parse(value:&str)->Self{match value {$($wire=>Self::$variant,)+ _=>Self::UnknownError}}
            pub fn as_str(self)->&'static str{match self {$(Self::$variant=>$wire,)+}}
        }
    }
}
impl std::fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}
impl PartialEq<&str> for ErrorCode {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}
error_codes! {
UnknownError=>"unknown error",
InvalidArgument=>"invalid argument",
ElementClickIntercepted=>"element click intercepted",
ElementNotInteractable=>"element not interactable",
InvalidCookieDomain=>"invalid cookie domain",
InvalidElementState=>"invalid element state",
InvalidSelector=>"invalid selector",
InvalidSessionId=>"invalid session id",
JavascriptError=>"javascript error",
MoveTargetOutOfBounds=>"move target out of bounds",
NoSuchAlert=>"no such alert",
NoSuchCookie=>"no such cookie",
NoSuchElement=>"no such element",
NoSuchNode=>"no such node",
NoSuchFrame=>"no such frame",
NoSuchShadowRoot=>"no such shadow root",
NoSuchWindow=>"no such window",
ScriptTimeout=>"script timeout",
SessionNotCreated=>"session not created",
StaleElementReference=>"stale element reference",
DetachedShadowRoot=>"detached shadow root",
Timeout=>"timeout",
UnableToSetCookie=>"unable to set cookie",
UnexpectedAlertOpen=>"unexpected alert open",
UnknownCommand=>"unknown command",
UnsupportedOperation=>"unsupported operation",
}
