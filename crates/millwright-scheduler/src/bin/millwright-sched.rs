use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use millwright_scheduler::aimd::{
    read_linux_memory_ratio, Aimd, AimdAction, AimdConfig, AimdController, LinuxCpuSampler,
    ResourceSample, SafetyEnvelope,
};
use millwright_scheduler::work_steal::{ClaimDecision, GroupSpec, WorkStealCoordinator};

struct LiveMonitor {
    packed: bool,
    last_growth_completion: u64,
    max_workers: usize,
    aimd: SafetyEnvelope<Aimd>,
    cpu_sampler: LinuxCpuSampler,
    last_shed_at: Option<Instant>,
    warmed_slots: BTreeSet<usize>,
    active_slots: BTreeMap<usize, (String, u32)>,
    seen_workers: BTreeSet<u32>,
    max_worker_seen: Option<u32>,
    stopped: bool,
    dispatches: u64,
    completions: u64,
    violations: Vec<String>,
}

impl LiveMonitor {
    fn new(max_workers: usize) -> Self {
        let max_w = max_workers.max(1);
        let cpu_sampler = LinuxCpuSampler::new();
        let mut cfg = AimdConfig::for_max_workers(max_w);
        cfg.initial_workers = cpu_sampler.initial_workers(max_w);
        Self {
            packed: env::var("MW_PACK_RENDERERS").as_deref() == Ok("1"),
            last_growth_completion: 0,
            max_workers: max_w,
            aimd: AimdController::new(cfg),
            cpu_sampler,
            last_shed_at: None,
            warmed_slots: BTreeSet::new(),
            active_slots: BTreeMap::new(),
            seen_workers: BTreeSet::new(),
            max_worker_seen: None,
            stopped: false,
            dispatches: 0,
            completions: 0,
            violations: Vec::new(),
        }
    }

    fn on_dispatch(
        &mut self,
        slot: usize,
        job_id: String,
        worker_index: Option<u32>,
    ) -> Result<(), String> {
        self.dispatches += 1;
        if self.stopped {
            let msg = format!(
                "I10 live dispatch after stop on slot {} job {}",
                slot, job_id
            );
            self.violations.push(msg.clone());
            return Err(msg);
        }
        if slot >= self.max_workers {
            let msg = format!("I2 live slot {} >= max_workers {}", slot, self.max_workers);
            self.violations.push(msg.clone());
            return Err(msg);
        }
        if let Some((existing_job, _)) = self.active_slots.get(&slot) {
            let msg = format!(
                "I1 double active lease on slot {}: existing={} new={}",
                slot, existing_job, job_id
            );
            self.violations.push(msg.clone());
            return Err(msg);
        }
        let wi = worker_index.unwrap_or(0);
        if let Some(w) = worker_index {
            self.seen_workers.insert(w);
            self.max_worker_seen = Some(self.max_worker_seen.map_or(w, |m| m.max(w)));
        }
        self.active_slots.insert(slot, (job_id, wi));
        Ok(())
    }

    fn on_complete(&mut self, slot: usize, duration_ms: f64) {
        self.completions += 1;
        if self.active_slots.remove(&slot).is_some() && !self.warmed_slots.insert(slot) {
            self.aimd.record_latency_ms(duration_ms);
        }
    }

    #[cfg(test)]
    fn on_sample(&mut self, cpu_ratio: f64, mem_ratio: f64) {
        self.sample(ResourceSample {
            cpu_ratio,
            mem_ratio,
            ..Default::default()
        });
    }
    fn sample(&mut self, sample: ResourceSample) {
        if self.stopped || self.active_slots.is_empty() {
            return;
        }
        let now = Instant::now();
        let cooling = self
            .last_shed_at
            .is_some_and(|t| now.duration_since(t) < Duration::from_millis(1500));
        let decision = self.aimd.step(ResourceSample {
            growth_blocked: self.packed && self.last_growth_completion == self.completions,
            cooling,
            active_slots: self.active_slots.len(),
            ..sample
        });
        if decision.action == AimdAction::Shed {
            self.last_shed_at = Some(now);
        }
        if decision.action == AimdAction::Increase {
            self.last_growth_completion = self.completions;
        }
    }

    fn on_stop(&mut self) {
        self.stopped = true;
    }
}

#[derive(Debug, Clone)]
enum JsonVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(BTreeMap<String, JsonVal>),
}

impl JsonVal {
    fn as_str(&self) -> Option<&str> {
        match self {
            JsonVal::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }
    fn as_u64(&self) -> Option<u64> {
        match self {
            JsonVal::Num(n) if *n >= 0.0 && n.fract() == 0.0 => Some(*n as u64),
            _ => None,
        }
    }
    fn as_bool(&self) -> Option<bool> {
        match self {
            JsonVal::Bool(b) => Some(*b),
            _ => None,
        }
    }
    fn as_arr(&self) -> Option<&[JsonVal]> {
        match self {
            JsonVal::Arr(a) => Some(a.as_slice()),
            _ => None,
        }
    }
    fn get(&self, key: &str) -> Option<&JsonVal> {
        match self {
            JsonVal::Obj(m) => m.get(key),
            _ => None,
        }
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
    flat: bool,
}

impl<'a> JsonParser<'a> {
    fn new(s: &'a str) -> Self {
        Self {
            bytes: s.as_bytes(),
            pos: 0,
            flat: false,
        }
    }
    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len()
            && matches!(self.bytes[self.pos], b' ' | b'\t' | b'\r' | b'\n')
        {
            self.pos += 1;
        }
    }
    fn peek(&mut self) -> Option<u8> {
        self.skip_ws();
        self.bytes.get(self.pos).copied()
    }
    fn parse_obj_checked(&mut self) -> Result<JsonVal, String> {
        if self.peek() != Some(b'{') {
            return Err("expected object".into());
        }
        self.parse_obj()
    }
    fn parse_val(&mut self) -> Result<JsonVal, String> {
        match self.peek() {
            Some(b'{' | b'[') if self.flat => Err("nested command".into()),
            Some(b'{') => self.parse_obj(),
            Some(b'[') => self.parse_arr(),
            Some(b'"') => self.parse_str().map(JsonVal::Str),
            Some(b't') => {
                if self.bytes[self.pos..].starts_with(b"true") {
                    self.pos += 4;
                    Ok(JsonVal::Bool(true))
                } else {
                    Err("invalid true".into())
                }
            }
            Some(b'f') => {
                if self.bytes[self.pos..].starts_with(b"false") {
                    self.pos += 5;
                    Ok(JsonVal::Bool(false))
                } else {
                    Err("invalid false".into())
                }
            }
            Some(b'n') => {
                if self.bytes[self.pos..].starts_with(b"null") {
                    self.pos += 4;
                    Ok(JsonVal::Null)
                } else {
                    Err("invalid null".into())
                }
            }
            Some(c) if c.is_ascii_digit() || c == b'-' => self.parse_num(),
            _ => Err("unexpected json token".into()),
        }
    }
    fn parse_str(&mut self) -> Result<String, String> {
        self.skip_ws();
        if self.bytes.get(self.pos) != Some(&b'"') {
            return Err("expected quote".into());
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            self.pos += 1;
            if b < 32 {
                return Err("control character".into());
            }
            if b == b'"' {
                return Ok(out);
            }
            if b == b'\\' {
                if self.pos >= self.bytes.len() {
                    return Err("unterminated escape".into());
                }
                let esc = self.bytes[self.pos];
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        if self.pos + 4 > self.bytes.len() {
                            return Err("short unicode escape".into());
                        }
                        let hex = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
                            .map_err(|_| "bad utf8")?;
                        if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                            return Err("bad hex".into());
                        }
                        let code = u32::from_str_radix(hex, 16).map_err(|_| "bad hex")?;
                        self.pos += 4;
                        if let Some(ch) = char::from_u32(code) {
                            out.push(ch);
                        } else if self.flat {
                            return Err("unsupported surrogate".into());
                        }
                    }
                    _ => return Err("invalid escape".into()),
                }
            } else {
                let start = self.pos - 1;
                let s = std::str::from_utf8(&self.bytes[start..]).map_err(|_| "invalid utf8")?;
                let ch = s.chars().next().ok_or("eof")?;
                out.push(ch);
                self.pos = start + ch.len_utf8();
            }
        }
        Err("unterminated string".into())
    }
    fn parse_num(&mut self) -> Result<JsonVal, String> {
        self.skip_ws();
        let start = self.pos;
        while self.pos < self.bytes.len() {
            let c = self.bytes[self.pos];
            if c.is_ascii_digit() || matches!(c, b'-' | b'+' | b'.' | b'e' | b'E') {
                self.pos += 1;
            } else {
                break;
            }
        }
        let s = std::str::from_utf8(&self.bytes[start..self.pos]).map_err(|_| "bad num")?;
        let unsigned = s.strip_prefix('-').unwrap_or(s);
        let mantissa = unsigned.split(['e', 'E']).next().unwrap();
        if mantissa.starts_with('.')
            || mantissa.ends_with('.')
            || (mantissa.starts_with('0')
                && mantissa.as_bytes().get(1).is_some_and(u8::is_ascii_digit))
        {
            return Err("invalid number".into());
        }
        s.parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())
            .map(JsonVal::Num)
            .ok_or_else(|| "invalid number".into())
    }
    fn parse_arr(&mut self) -> Result<JsonVal, String> {
        self.pos += 1;
        let mut items = Vec::new();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(JsonVal::Arr(items));
        }
        loop {
            items.push(self.parse_val()?);
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(JsonVal::Arr(items));
                }
                _ => return Err("expected , or ]".into()),
            }
        }
    }
    fn parse_obj(&mut self) -> Result<JsonVal, String> {
        self.pos += 1;
        let mut map = BTreeMap::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonVal::Obj(map));
        }
        loop {
            let k = self.parse_str()?;
            if self.peek() != Some(b':') {
                return Err("expected :".into());
            }
            self.pos += 1;
            let v = self.parse_val()?;
            if map.insert(k, v).is_some() {
                return Err("duplicate key".into());
            }
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(JsonVal::Obj(map));
                }
                _ => return Err("expected , or }".into()),
            }
        }
    }
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;

struct ServerState {
    coord: Mutex<WorkStealCoordinator>,
    auth_token: Option<String>,
    history_file: Option<String>,
    history_write_lock: Mutex<()>,
}

impl ServerState {
    fn persist_history(&self, history: &BTreeMap<String, u64>) {
        let Some(ref path) = self.history_file else {
            return;
        };
        let _guard = self.history_write_lock.lock().unwrap();
        let mut body = String::from("{");
        for (idx, (k, v)) in history.iter().enumerate() {
            if idx > 0 {
                body.push(',');
            }
            body.push_str(&json_escape(k));
            body.push(':');
            body.push_str(&v.to_string());
        }
        body.push('}');
        let tmp = format!("{path}.{}.tmp", std::process::id());
        if fs::write(&tmp, body).is_ok() {
            let _ = fs::rename(&tmp, path);
        }
    }
}

fn write_http_response(stream: &mut TcpStream, status: u16, reason: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

// @provenance rule: rule_mw_ws_bearer_auth
fn handle_http_connection(mut stream: TcpStream, state: Arc<ServerState>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });

    let mut req_line = String::new();
    if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
        return;
    }
    let parts: Vec<&str> = req_line.split_whitespace().collect();
    if parts.len() < 2 {
        write_http_response(
            &mut stream,
            400,
            "Bad Request",
            "{\"error\":\"bad_request\"}",
        );
        return;
    }
    let method = parts[0];
    let raw_path = parts[1].split('?').next().unwrap_or(parts[1]);

    let mut content_len: usize = 0;
    let mut auth_header: Option<String> = None;
    loop {
        let mut hline = String::new();
        if reader.read_line(&mut hline).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = hline.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let kl = k.trim().to_ascii_lowercase();
            if kl == "content-length" {
                content_len = v.trim().parse::<usize>().unwrap_or(0);
            } else if kl == "authorization" {
                auth_header = Some(v.trim().to_string());
            }
        }
    }

    if content_len > MAX_HTTP_BODY_BYTES {
        write_http_response(
            &mut stream,
            413,
            "Payload Too Large",
            "{\"error\":\"body_too_large\"}",
        );
        return;
    }

    if let Some(ref expected_token) = state.auth_token {
        let expected_hdr = format!("Bearer {expected_token}");
        let ok = auth_header
            .as_deref()
            .map(|h| constant_time_eq(h.as_bytes(), expected_hdr.as_bytes()))
            .unwrap_or(false);
        if !ok && raw_path != "/health" {
            write_http_response(
                &mut stream,
                401,
                "Unauthorized",
                "{\"error\":\"unauthorized\"}",
            );
            return;
        }
    }

    let mut body_buf = vec![0u8; content_len];
    if content_len > 0 && reader.read_exact(&mut body_buf).is_err() {
        write_http_response(
            &mut stream,
            400,
            "Bad Request",
            "{\"error\":\"incomplete_body\"}",
        );
        return;
    }
    let body_str = String::from_utf8_lossy(&body_buf);

    if method == "GET" && raw_path == "/health" {
        write_http_response(&mut stream, 200, "OK", "{\"ok\":true}");
        return;
    }

    let segs: Vec<&str> = raw_path.trim_start_matches('/').split('/').collect();
    if segs.len() != 4 || segs[0] != "v1" || segs[1] != "runs" || segs[2].is_empty() {
        write_http_response(&mut stream, 404, "Not Found", "{\"error\":\"not_found\"}");
        return;
    }
    let run_id = segs[2];
    let action = segs[3];
    let now_ms = now_epoch_ms();

    if method == "GET" && action == "status" {
        let snap = state.coord.lock().unwrap().snapshot_run(run_id, now_ms);
        let mut runners_json = String::from("{");
        for (idx, (rid, rstats)) in snap.runners.iter().enumerate() {
            if idx > 0 {
                runners_json.push(',');
            }
            runners_json.push_str(&format!(
                "{}:{{\"claimed\":{},\"completed\":{},\"failed_tests\":{},\"total_duration_ms\":{}}}",
                json_escape(rid),
                rstats.claimed,
                rstats.completed,
                rstats.failed_tests,
                rstats.total_duration_ms
            ));
        }
        runners_json.push('}');
        let out = format!(
            "{{\"total\":{},\"pending\":{},\"leased\":{},\"completed\":{},\"reclaimed\":{},\"stale_rejected\":{},\"total_failures\":{},\"max_failures\":{},\"stopped\":{},\"runners\":{}}}",
            snap.total,
            snap.pending,
            snap.leased,
            snap.completed,
            snap.reclaimed,
            snap.stale_rejected,
            snap.total_failures,
            snap.max_failures,
            snap.stopped,
            runners_json
        );
        write_http_response(&mut stream, 200, "OK", &out);
        return;
    }

    if method != "POST" {
        write_http_response(
            &mut stream,
            405,
            "Method Not Allowed",
            "{\"error\":\"method_not_allowed\"}",
        );
        return;
    }

    let parsed = match JsonParser::new(&body_str).parse_val() {
        Ok(v) => v,
        Err(e) => {
            write_http_response(
                &mut stream,
                400,
                "Bad Request",
                &format!("{{\"error\":{}}}", json_escape(&e)),
            );
            return;
        }
    };

    match action {
        "register" => {
            let max_failures = parsed
                .get("max_failures")
                .and_then(JsonVal::as_u64)
                .unwrap_or(0);
            let mut specs = Vec::new();
            if let Some(arr) = parsed.get("groups").and_then(JsonVal::as_arr) {
                for item in arr {
                    if let Some(key) = item.get("key").and_then(JsonVal::as_str) {
                        let worker_hash = item
                            .get("worker_hash")
                            .and_then(JsonVal::as_str)
                            .unwrap_or("")
                            .to_string();
                        let estimated_ms = item
                            .get("estimated_ms")
                            .and_then(JsonVal::as_u64)
                            .unwrap_or(1000);
                        specs.push(GroupSpec {
                            key: key.to_string(),
                            worker_hash,
                            estimated_ms,
                        });
                    }
                }
            }
            let snap =
                state
                    .coord
                    .lock()
                    .unwrap()
                    .register_groups(run_id, &specs, max_failures, now_ms);
            let out = format!(
                "{{\"ok\":true,\"total\":{},\"pending\":{},\"leased\":{},\"completed\":{}}}",
                snap.total, snap.pending, snap.leased, snap.completed
            );
            write_http_response(&mut stream, 200, "OK", &out);
        }
        "claim" => {
            let runner_id = parsed
                .get("runner_id")
                .and_then(JsonVal::as_str)
                .unwrap_or("runner");
            let wait_for_reclaim = parsed
                .get("wait_for_reclaim")
                .and_then(JsonVal::as_bool)
                .unwrap_or(false);
            let mut pref = Vec::new();
            if let Some(arr) = parsed
                .get("preferred_worker_hashes")
                .and_then(JsonVal::as_arr)
            {
                for item in arr {
                    if let Some(h) = item.as_str() {
                        pref.push(h.to_string());
                    }
                }
            }
            let decision = state.coord.lock().unwrap().claim(
                run_id,
                runner_id,
                &pref,
                wait_for_reclaim,
                now_ms,
            );
            let out = match decision {
                ClaimDecision::Run {
                    group_key,
                    lease_id,
                    estimated_ms,
                    attempts,
                } => format!(
                    "{{\"action\":\"run\",\"group_key\":{},\"lease_id\":{},\"estimated_ms\":{},\"attempts\":{}}}",
                    json_escape(&group_key),
                    lease_id,
                    estimated_ms,
                    attempts
                ),
                ClaimDecision::Wait { retry_after_ms } => {
                    format!("{{\"action\":\"wait\",\"retry_after_ms\":{retry_after_ms}}}")
                }
                ClaimDecision::Done => "{\"action\":\"done\"}".to_string(),
                ClaimDecision::Stop { reason } => {
                    format!("{{\"action\":\"stop\",\"reason\":{}}}", json_escape(&reason))
                }
            };
            write_http_response(&mut stream, 200, "OK", &out);
        }
        "heartbeat" => {
            let runner_id = parsed
                .get("runner_id")
                .and_then(JsonVal::as_str)
                .unwrap_or("runner");
            let mut lease_ids = Vec::new();
            if let Some(arr) = parsed.get("lease_ids").and_then(JsonVal::as_arr) {
                for item in arr {
                    if let Some(id) = item.as_u64() {
                        lease_ids.push(id);
                    }
                }
            }
            let (renewed, stop) = state
                .coord
                .lock()
                .unwrap()
                .heartbeat(run_id, runner_id, &lease_ids, now_ms);
            write_http_response(
                &mut stream,
                200,
                "OK",
                &format!("{{\"ok\":true,\"renewed\":{renewed},\"stop\":{stop}}}"),
            );
        }
        "release" | "complete" => {
            let runner_id = parsed
                .get("runner_id")
                .and_then(JsonVal::as_str)
                .unwrap_or("runner");
            let lease_id = parsed
                .get("lease_id")
                .and_then(JsonVal::as_u64)
                .unwrap_or(0);
            let group_key = parsed
                .get("group_key")
                .and_then(JsonVal::as_str)
                .unwrap_or("");
            if action == "release" {
                let accepted = state
                    .coord
                    .lock()
                    .unwrap()
                    .release(run_id, runner_id, lease_id, group_key, now_ms);
                write_http_response(
                    &mut stream,
                    200,
                    "OK",
                    &format!("{{\"accepted\":{accepted}}}"),
                );
                return;
            }
            let duration_ms = parsed
                .get("duration_ms")
                .and_then(JsonVal::as_u64)
                .unwrap_or(1);
            let failed_count = parsed
                .get("failed_count")
                .and_then(JsonVal::as_u64)
                .unwrap_or(0);

            let (res, hist_copy) = {
                let mut guard = state.coord.lock().unwrap();
                let res = guard.complete(
                    run_id,
                    runner_id,
                    lease_id,
                    group_key,
                    duration_ms,
                    failed_count,
                    now_ms,
                );
                let hist = if res.accepted && state.history_file.is_some() {
                    Some(guard.history_ms.clone())
                } else {
                    None
                };
                (res, hist)
            };
            if let Some(hist) = hist_copy {
                state.persist_history(&hist);
            }
            let reason_field = match res.reason {
                Some(r) => format!(",\"reason\":{}", json_escape(&r)),
                None => String::new(),
            };
            write_http_response(
                &mut stream,
                200,
                "OK",
                &format!(
                    "{{\"accepted\":{},\"stop\":{}{}}}",
                    res.accepted, res.stop, reason_field
                ),
            );
        }
        _ => {
            write_http_response(&mut stream, 404, "Not Found", "{\"error\":\"not_found\"}");
        }
    }
}

fn run_serve_mode(args: &[String]) {
    let mut bind_addr = String::from("127.0.0.1:7700");
    let mut lease_ttl_ms: u64 = 30_000;
    let mut auth_token = env::var("MILLWRIGHT_COORD_TOKEN")
        .ok()
        .filter(|s| !s.is_empty());
    let mut history_file: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--bind" if i + 1 < args.len() => {
                bind_addr = args[i + 1].clone();
                i += 2;
            }
            "--lease-ttl-ms" if i + 1 < args.len() => {
                lease_ttl_ms = args[i + 1].parse::<u64>().unwrap_or(30_000);
                i += 2;
            }
            "--auth-token" if i + 1 < args.len() => {
                auth_token = Some(args[i + 1].clone());
                i += 2;
            }
            "--history-file" if i + 1 < args.len() => {
                history_file = Some(args[i + 1].clone());
                i += 2;
            }
            other if other.starts_with("--bind=") => {
                bind_addr = other.split_once('=').unwrap().1.to_string();
                i += 1;
            }
            other if other.starts_with("--lease-ttl-ms=") => {
                lease_ttl_ms = other
                    .split_once('=')
                    .unwrap()
                    .1
                    .parse::<u64>()
                    .unwrap_or(30_000);
                i += 1;
            }
            other if other.starts_with("--auth-token=") => {
                auth_token = Some(other.split_once('=').unwrap().1.to_string());
                i += 1;
            }
            other if other.starts_with("--history-file=") => {
                history_file = Some(other.split_once('=').unwrap().1.to_string());
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }

    let mut coord = WorkStealCoordinator::new(lease_ttl_ms);
    if let Some(ref hf) = history_file {
        if let Ok(raw) = fs::read_to_string(hf) {
            if let Ok(JsonVal::Obj(map)) = JsonParser::new(&raw).parse_val() {
                let mut hist = BTreeMap::new();
                for (k, v) in map {
                    if let Some(n) = v.as_u64() {
                        hist.insert(k, n);
                    }
                }
                coord.load_history(hist);
            }
        }
    }

    let listener = TcpListener::bind(&bind_addr).unwrap_or_else(|e| {
        eprintln!("[millwright-sched] failed to bind {bind_addr}: {e}");
        std::process::exit(1);
    });
    let local_addr = listener.local_addr().unwrap();
    println!("{{\"listening\":\"http://{local_addr}\"}}");
    let _ = io::stdout().flush();

    let state = Arc::new(ServerState {
        coord: Mutex::new(coord),
        auth_token,
        history_file,
        history_write_lock: Mutex::new(()),
    });

    for incoming in listener.incoming() {
        let Ok(stream) = incoming else { continue };
        let st = Arc::clone(&state);
        thread::spawn(move || handle_http_connection(stream, st));
    }
}

fn parse_command(line: &str) -> Result<JsonVal, String> {
    let mut parser = JsonParser::new(line);
    parser.flat = true;
    let value = parser.parse_obj_checked()?;
    if parser.peek().is_some() {
        return Err("trailing data".into());
    }
    let integer = |key| {
        value
            .get(key)
            .and_then(JsonVal::as_u64)
            .filter(|n| *n <= u32::MAX as u64)
    };
    let Some(cmd) = value.get("cmd").and_then(JsonVal::as_str) else {
        return Err("missing cmd".into());
    };
    let allowed: &[&str] = match cmd {
        "sample" => &[
            "status_429",
            "status_5xx",
            "upstream_errors",
            "upstream_ttfb_p95_ms",
        ],
        "init" => &["workers"],
        "admit" => &["active"],
        "dispatch" => &["slot", "job", "worker_index"],
        "complete" => &["slot", "duration_ms"],
        _ => &[],
    };
    if let JsonVal::Obj(fields) = &value {
        if fields
            .keys()
            .any(|k| k != "cmd" && !allowed.contains(&k.as_str()))
        {
            return Err("unknown field".into());
        }
    }
    let valid = match cmd {
        "init" => integer("workers").is_some_and(|n| n > 0),
        "admit" => value.get("active").is_none() || integer("active").is_some(),
        "dispatch" => {
            integer("slot").is_some()
                && value
                    .get("job")
                    .and_then(JsonVal::as_str)
                    .is_some_and(|s| !s.is_empty())
                && (value.get("worker_index").is_none() || integer("worker_index").is_some())
        }
        "complete" => {
            integer("slot").is_some()
                && matches!(value.get("duration_ms"), Some(JsonVal::Num(n)) if *n >= 0.0)
        }
        "sample" => allowed
            .iter()
            .all(|k| value.get(k).is_none() || integer(k).is_some()),
        "stats" | "stop" | "quit" => true,
        _ => false,
    };
    if valid {
        Ok(value)
    } else {
        Err("invalid command".into())
    }
}

fn run_stdio_coprocess() {
    let trace_path = env::var("MILLWRIGHT_SCHED_TRACE").ok();
    let mut trace_file = trace_path
        .as_ref()
        .and_then(|p| OpenOptions::new().create(true).append(true).open(p).ok());

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    let mut monitor = LiveMonitor::new(4);

    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else { break };
        let trimmed = line.trim_matches([' ', '\t', '\r']);
        if trimmed.is_empty() {
            continue;
        }
        if let Some(tf) = trace_file.as_mut() {
            let _ = writeln!(tf, "{}", trimmed);
        }

        let Ok(command) = parse_command(trimmed) else {
            let _ = writeln!(out, "{{\"ok\":false,\"error\":\"invalid_command\"}}");
            let _ = out.flush();
            continue;
        };
        let integer = |key| command.get(key).and_then(JsonVal::as_u64);
        let cmd = command.get("cmd").and_then(JsonVal::as_str).unwrap();
        match cmd {
            "init" => {
                let max_workers = integer("workers").unwrap() as usize;
                monitor = LiveMonitor::new(max_workers);
                let mem = read_linux_memory_ratio();
                let _ = writeln!(
                    out,
                    "{{\"ok\":true,\"target_workers\":{},\"mem_ratio\":{:.4}}}",
                    monitor.aimd.target_workers(),
                    mem
                );
            }
            "admit" => {
                let active = integer("active")
                    .map(|v| v as usize)
                    .unwrap_or_else(|| monitor.active_slots.len());
                let mem = read_linux_memory_ratio();
                let target = monitor.aimd.target_workers();
                let allow = !monitor.stopped && active < target;
                let _ = writeln!(
                    out,
                    "{{\"ok\":true,\"allow\":{},\"target_workers\":{},\"active\":{},\"mem_ratio\":{:.4}}}",
                    allow, target, active, mem
                );
            }
            "dispatch" => {
                let slot = integer("slot").unwrap() as usize;
                let job_id = command
                    .get("job")
                    .and_then(JsonVal::as_str)
                    .unwrap()
                    .to_string();
                let worker_index = integer("worker_index").map(|v| v as u32);
                match monitor.on_dispatch(slot, job_id, worker_index) {
                    Ok(()) => {
                        let _ = writeln!(
                            out,
                            "{{\"ok\":true,\"target_workers\":{}}}",
                            monitor.aimd.target_workers()
                        );
                    }
                    Err(err) => {
                        let _ =
                            writeln!(out, "{{\"ok\":false,\"violation\":{}}}", json_escape(&err));
                    }
                }
            }
            "complete" => {
                let slot = integer("slot").unwrap() as usize;
                let Some(&JsonVal::Num(duration_ms)) = command.get("duration_ms") else {
                    unreachable!()
                };
                monitor.on_complete(slot, duration_ms);
                let _ = writeln!(out, "{{\"ok\":true}}");
            }
            "sample" => {
                let cpu = monitor.cpu_sampler.sample();
                let mem = read_linux_memory_ratio();
                monitor.sample(ResourceSample {
                    cpu_ratio: cpu,
                    mem_ratio: mem,
                    status_429: integer("status_429"),
                    status_5xx: integer("status_5xx"),
                    upstream_errors: integer("upstream_errors"),
                    upstream_ttfb_p95_ms: integer("upstream_ttfb_p95_ms"),
                    ..Default::default()
                });
                let target = monitor.aimd.target_workers();
                let lat_ratio = monitor.aimd.latency_ratio();
                let _ = writeln!(
                    out,
                    "{{\"ok\":true,\"target_workers\":{},\"mem_ratio\":{:.4},\"cpu_ratio\":{:.4},\"latency_ratio\":{:.3},\"active\":{}}}",
                    target, mem, cpu, lat_ratio,monitor.active_slots.len()
                );
            }
            "stop" => {
                monitor.on_stop();
                let _ = writeln!(out, "{{\"ok\":true}}");
            }
            "stats" => {
                let _ = writeln!(
                    out,
                    "{{\"ok\":true,\"dispatches\":{},\"completions\":{},\"active\":{},\"target_workers\":{},\"shed_events\":{},\"increase_events\":{},\"violations\":{}}}",
                    monitor.dispatches,
                    monitor.completions,
                    monitor.active_slots.len(),
                    monitor.aimd.target_workers(),
                    monitor.aimd.shed_events,
                    monitor.aimd.increase_events,
                    monitor.violations.len()
                );
            }
            "quit" => {
                let _ = writeln!(out, "{{\"ok\":true}}");
                let _ = out.flush();
                break;
            }
            _ => {
                let _ = writeln!(out, "{{\"ok\":false,\"error\":\"unknown_cmd\"}}");
            }
        }
        let _ = out.flush();
    }
}

#[test]
fn packed_warmup_needs_completed_work_before_growth() {
    let initial = LinuxCpuSampler::new().initial_workers(usize::MAX);
    let mut monitor = LiveMonitor::new(initial + 8);
    monitor.packed = true;
    for slot in 0..initial {
        monitor.on_dispatch(slot, slot.to_string(), None).unwrap();
    }
    for _ in 0..50 {
        monitor.on_sample(0.1, 0.2);
    }
    assert_eq!(monitor.aimd.target_workers(), initial);
    monitor.on_complete(0, 100.);
    monitor.on_dispatch(0, "second".into(), None).unwrap();
    monitor.on_sample(0.1, 0.2);
    monitor.on_dispatch(initial, "extra".into(), None).unwrap();
    monitor.on_sample(0.1, 0.2);
    assert_eq!(monitor.aimd.target_workers(), initial + 1);
    monitor.on_sample(0.1, 0.9);
    assert_eq!(monitor.aimd.target_workers(), initial.div_ceil(2));
}
#[test]
fn io_bound_ramps_without_completions() {
    let initial = LinuxCpuSampler::new().initial_workers(usize::MAX);
    let mut monitor = LiveMonitor::new(initial + 4);
    monitor.packed = false;
    for slot in 0..initial {
        monitor.on_dispatch(slot, slot.to_string(), None).unwrap();
    }
    for slot in initial..initial + 4 {
        monitor.on_sample(0.2, 0.3);
        assert_eq!(monitor.aimd.target_workers(), slot + 1);
        monitor.on_dispatch(slot, slot.to_string(), None).unwrap();
    }
}

#[test]
fn slow_start_respects_capacity() {
    let cpus = LinuxCpuSampler::new().initial_workers(usize::MAX);
    assert_eq!(LiveMonitor::new(8 * cpus).aimd.target_workers(), cpus);
    assert_eq!(LiveMonitor::new(1).aimd.target_workers(), 1);
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("serve") {
        run_serve_mode(&args[1..]);
    } else {
        run_stdio_coprocess();
    }
}

#[test]
fn cooldown_blocks_growth_but_never_memory_emergencies() {
    let mut m = LiveMonitor::new(16);
    m.aimd = AimdController::new(AimdConfig {
        cpu_shed: 0.9,
        mem_shed: 0.7,
        ..AimdConfig::for_max_workers(16)
    });
    m.packed = false;
    for slot in 0..16 {
        m.on_dispatch(slot, slot.to_string(), None).unwrap();
    }
    for (cpu, mem, target) in [
        (0.92, 0.1, 15),
        (1., 0.1, 15),
        (0.1, 0.1, 15),
        (1., 0.71, 7),
        (1., f64::NAN, 3),
    ] {
        m.on_sample(cpu, mem);
        assert_eq!(m.aimd.target_workers(), target);
    }
    m.last_shed_at = None;
    m.on_sample(0.1, 0.1);
    assert_eq!(m.aimd.target_workers(), 4);
}
#[test]
fn strict_command_frames() {
    assert!(parse_command(r#"{"cmd":"sample","status_429":1,"status_5xx":2,"upstream_errors":4,"upstream_ttfb_p95_ms":42}"#).is_ok());
    for bad in [
        r#"{"cmd":"sample","status_429":-1}"#,
        r#"{"cmd":"sample","upstream_errors":1.5}"#,
        r#"{"cmd":"sample","cpu_ratio":0}"#,
        r#"{"cmd":"quit","extra":1}"#,
        r#"{"cmd":"init","workers":0}"#,
        r#"{"cmd":"init","workers":01}"#,
        r#"{"cmd":"sample"} trailing"#,
        r#"{"cmd":"quit","cmd":"stats"}"#,
        r#"{"nested":{"cmd":"quit"}}"#,
        r#"{"cmd":"dispatch","slot":1.5,"job":"x"}"#,
        r#"{"cmd":"complete","duration_ms":1e999,"slot":0}"#,
        r#"{"cmd":"dispatch"}"#,
    ] {
        assert!(parse_command(bad).is_err(), "{bad}");
    }
    assert!(parse_command(r#"{ "cmd" : "dispatch", "job":"a\"b", "slot":0 }"#).is_ok());
}
