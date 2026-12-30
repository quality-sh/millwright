use crate::{browser, invalid, json, Duration, Result, Value};
use browser::Page;
use tokio::time::{sleep, Instant};

#[derive(Default, Clone, Copy, PartialEq)]
pub enum Pointer {
    #[default]
    Mouse,
    Pen,
    Touch,
}

#[derive(Default)]
pub struct Input {
    next_touch: u32,
    active: Option<String>,
    pointers: std::collections::HashMap<Option<String>, PointerState>,
    pub current: PointerState,
    modifiers: u8,
    held: Vec<char>,
}
#[derive(Default)]
pub struct PointerState {
    device: Pointer,
    properties: PointerProps,
    touch_id: u32,
    touch_target: Option<String>,
    pub position: (f64, f64),
    buttons: u8,

    click: Option<(u8, Instant, (f64, f64), u32)>,
}
#[derive(Default)]
struct PointerProps {
    force: f64,
    twist: Option<u64>,
    tangential: Option<f64>,
    tilt: [Option<i64>; 2],
    radii: [f64; 2],
}
impl PointerProps {
    fn new(a: &Value) -> Self {
        let mut tilt = [a["tiltX"].as_i64(), a["tiltY"].as_i64()];
        if let Some(altitude) = a["altitudeAngle"].as_f64() {
            let azimuth = a["azimuthAngle"].as_f64().unwrap_or_default();
            tilt = [azimuth.cos(), azimuth.sin()].map(|component| {
                Some(if component.abs() < f64::EPSILON * 2. {
                    0
                } else {
                    component.atan2(altitude.tan()).to_degrees().round() as i64
                })
            });
        }
        Self {
            force: a["pressure"].as_f64().unwrap_or(0.5),
            twist: a["twist"].as_u64(),
            tangential: a["tangentialPressure"].as_f64(),
            tilt,
            radii: ["width", "height"].map(|key| a[key].as_f64().unwrap_or(1.) / 2.),
        }
    }
    fn apply(&self, v: &mut Value) {
        v["force"] = json!(self.force);
        if let Some(t) = self.twist {
            v["twist"] = json!(t)
        }
        if let Some(t) = self.tangential {
            v["tangentialPressure"] = json!(t)
        }
        for (key, t) in ["tiltX", "tiltY"].into_iter().zip(self.tilt) {
            if let Some(t) = t {
                v[key] = json!(t)
            }
        }
    }
}
fn key(c: char) -> (String, u32, u8) {
    let n = c as u32;
    let (name, vk, m) = match n {
        0xe000 => ("Unidentified", 0, 0),
        0xe040 => ("ZenkakuHankaku", 244, 0),
        0xe054..=0xe05d => return key(char::from_u32(n - 0x46).unwrap()),
        0xe001 => ("Cancel", 3, 0),
        0xe002 => ("Help", 47, 0),
        0xe003 => ("Backspace", 8, 0),
        0xe004 => ("Tab", 9, 0),
        0xe005 => ("Clear", 12, 0),
        0xe006 | 0xe007 | 10 | 13 => ("Enter", 13, 0),
        0xe008 | 0xe050 => ("Shift", 16, 8),
        0xe009 | 0xe051 => ("Control", 17, 2),
        0xe00a | 0xe052 => ("Alt", 18, 1),
        0xe00b => ("Pause", 19, 0),
        0xe00c => ("Escape", 27, 0),
        0xe00d => (" ", 32, 0),
        0xe00e => ("PageUp", 33, 0),
        0xe00f => ("PageDown", 34, 0),
        0xe010 => ("End", 35, 0),
        0xe011 => ("Home", 36, 0),
        0xe012 => ("ArrowLeft", 37, 0),
        0xe013 => ("ArrowUp", 38, 0),
        0xe014 => ("ArrowRight", 39, 0),
        0xe015 => ("ArrowDown", 40, 0),
        0xe016 => ("Insert", 45, 0),
        0xe017 => ("Delete", 46, 0),
        0xe018 => (";", 186, 0),
        0xe019 => ("=", 187, 0),
        0xe01a..=0xe023 => return ((n - 0xe01a).to_string(), 96 + n - 0xe01a, 0),
        0xe024 => ("*", 106, 0),
        0xe025 => ("+", 107, 0),
        0xe026 => (",", 108, 0),
        0xe027 => ("-", 109, 0),
        0xe028 => (".", 110, 0),
        0xe029 => ("/", 111, 0),
        0xe031..=0xe03c => return (format!("F{}", n - 0xe030), 112 + n - 0xe031, 0),
        0xe03d => ("Meta", 91, 4),
        0xe053 => ("Meta", 92, 4),
        _ => {
            return (
                c.to_string(),
                match c {
                    c if ")!@#$%^&*(".contains(c) => {
                        48 + ")!@#$%^&*(".find(c).unwrap_or_default() as u32
                    }
                    ';' | ':' => 186,
                    '=' | '+' => 187,
                    ',' | '<' => 188,
                    '-' | '_' => 189,
                    '.' | '>' => 190,
                    '/' | '?' => 191,
                    '`' | '~' => 192,
                    '[' | '{' => 219,
                    '\\' | '|' => 220,
                    ']' | '}' => 221,
                    '\'' | '"' => 222,
                    ' ' | 'a'..='z' | 'A'..='Z' | '0'..='9' => c.to_ascii_uppercase() as u32,
                    _ => 0,
                },
                0,
            )
        }
    };
    (name.into(), vk, m)
}

fn physical(c: char, name: &str, vk: u32) -> (String, u8) {
    let n = c as u32;
    let pad = match n {
        0xe007 => return ("NumpadEnter".into(), 1),
        0xe018 => return (String::new(), 0),
        0xe01a..=0xe023 => return (format!("Numpad{}", n - 0xe01a), 3),
        0xe024..=0xe029 => {
            ["Multiply", "Add", "Comma", "Subtract", "Decimal", "Divide"][(n - 0xe024) as usize]
        }
        0xe054..=0xe05d => {
            ["9", "3", "1", "7", "4", "8", "6", "2", "0", "Decimal"][(n - 0xe054) as usize]
        }
        0xe008..=0xe00a | 0xe03d => return (format!("{name}Left"), 1),
        0xe050..=0xe053 => return (format!("{name}Right"), 2),
        _ => {
            return (
                match vk {
                    65..=90 => format!("Key{}", vk as u8 as char),
                    48..=57 => format!("Digit{}", vk as u8 as char),
                    32 => "Space".into(),
                    186 => "Semicolon".into(),
                    187 => "Equal".into(),
                    188 => "Comma".into(),
                    189 => "Minus".into(),
                    190 => "Period".into(),
                    191 => "Slash".into(),
                    192 => "Backquote".into(),
                    219 => "BracketLeft".into(),
                    220 => "Backslash".into(),
                    221 => "BracketRight".into(),
                    222 => "Quote".into(),
                    0 | 244 => String::new(),
                    _ => name.into(),
                },
                0,
            )
        }
    };
    (format!("Numpad{pad}"), 3)
}

impl Input {
    pub async fn key(&mut self, p: &Page, c: char, down: bool) -> Result {
        let (mut name, vk, m) = key(c);
        let repeat = self.held.contains(&c);
        if !down && !repeat {
            return Ok(Value::Null);
        }
        if down {
            self.modifiers |= m;
            if !repeat {
                self.held.push(c);
            }
        } else {
            self.held.retain(|k| *k != c);
            self.modifiers = self.held.iter().fold(0, |mask, c| mask | key(*c).2);
        }
        if self.modifiers & 8 != 0 && name.len() == 1 {
            let plain = "`1234567890-=[]\\;',./";
            name = if let Some(i) = plain.find(&name) {
                char::from("~!@#$%^&*()_+{}|:\"<>?".as_bytes()[i]).to_string()
            } else {
                name.to_uppercase()
            };
        }
        let text = if !down || self.modifiers & 7 != 0 {
            ""
        } else if vk == 13 {
            "\r"
        } else if name.chars().count() == 1 {
            &name
        } else {
            ""
        };
        let (code, location) = physical(c, &name, vk);
        p.call(
            "Input.dispatchKeyEvent",
            json!({"type":if !down{"keyUp"}else if text.is_empty(){"rawKeyDown"}else{"keyDown"},
            "key":name,"code":code,"autoRepeat":repeat&&down,"modifiers":self.modifiers,
            "windowsVirtualKeyCode":vk,"text":text,"location":location,"isKeypad":location==3}),
        )
        .await
    }
    async fn release_keys(&mut self, p: &Page) -> Result {
        while let Some(c) = self.held.last().copied() {
            self.key(p, c, false).await?;
        }
        Ok(Value::Null)
    }
    pub async fn type_text(&mut self, p: &Page, text: &str) -> Result {
        for c in text.chars() {
            if c == '\u{e000}' {
                self.release_keys(p).await?;
                continue;
            }
            if key(c).2 != 0 {
                self.key(p, c, !self.held.contains(&c)).await?;
                continue;
            }
            let shift = c.is_ascii_uppercase() && self.modifiers & 8 == 0;
            if shift {
                self.key(p, '\u{e008}', true).await?;
            }
            self.key(p, c, true).await?;
            if p.dialog().is_some() {
                self.held.clear();
                self.modifiers = 0;
                return Ok(Value::Null);
            }
            self.key(p, c, false).await?;
            if shift {
                self.key(p, '\u{e008}', false).await?;
            }
        }
        self.release_keys(p).await
    }
    pub fn begin_sequence(&mut self) {
        for pointer in self
            .pointers
            .values_mut()
            .chain(std::iter::once(&mut self.current))
        {
            if pointer.buttons == 0 {
                pointer.click = None;
            }
        }
    }
    fn select(&mut self, id: Option<String>) {
        if self.active != id {
            let next = self.pointers.remove(&id).unwrap_or_default();
            self.pointers.insert(
                std::mem::replace(&mut self.active, id),
                std::mem::replace(&mut self.current, next),
            );
        }
    }
    pub fn pointer(&mut self, id: Option<&str>, device: Pointer, action: &Value) {
        self.select(id.map(str::to_owned));
        self.current.device = device;
        self.current.properties = PointerProps::new(action);
    }
    async fn touch(&mut self, p: &Page, kind: &str) -> Result {
        let touching = self.current.touch_target.as_deref() == Some(&p.handle);
        let event = match kind {
            "mousePressed" if !touching => "touchStart",
            "mouseMoved" if touching => "touchMove",
            "mouseReleased" if touching => "touchEnd",
            "pointerCancel" if touching => "touchCancel",
            _ => return Ok(Value::Null),
        };
        let active = matches!(event, "touchStart" | "touchMove");
        if event == "touchStart" {
            if !self
                .pointers
                .values()
                .any(|pointer| pointer.touch_target.as_deref() == Some(&p.handle))
            {
                self.next_touch = 0;
            }
            self.current.touch_id = self.next_touch;
            self.next_touch += 1;
        }
        let mut points = Vec::new();
        if active {
            for pointer in self
                .pointers
                .values()
                .filter(|s| s.touch_target.as_deref() == Some(&p.handle))
                .chain(std::iter::once(&self.current))
            {
                let mut point = json!({"id":pointer.touch_id,"radiusX":pointer.properties.radii[0],"radiusY":pointer.properties.radii[1],"x":pointer.position.0,"y":pointer.position.1});
                pointer.properties.apply(&mut point);
                points.push(point);
            }
            points.sort_by_key(|pt| pt["id"].as_u64());
            if let [point] = points.as_mut_slice() {
                point.as_object_mut().ok_or_else(invalid)?.remove("id");
            }
        }
        p.call(
            "Input.dispatchTouchEvent",
            json!({"type":event,"touchPoints":points,"modifiers":self.modifiers}),
        )
        .await?;
        if !active {
            for pointer in self
                .pointers
                .values_mut()
                .filter(|s| s.touch_target.as_deref() == Some(&p.handle))
            {
                pointer.touch_target = None;
            }
        }
        self.current.touch_target = active.then(|| p.handle.clone());
        Ok(Value::Null)
    }
    pub async fn mouse(
        &mut self,
        p: &Page,
        kind: &str,
        button: u8,
        delta: Option<(f64, f64)>,
    ) -> Result {
        if self.current.device == Pointer::Touch {
            return self.touch(p, kind).await;
        }
        let (x, y) = self.current.position;
        let (name, mask) = match button {
            0 => ("left", 1),
            1 => ("middle", 4),
            2 => ("right", 2),
            3 => ("back", 8),
            4 => ("forward", 16),
            _ => return Err(invalid()),
        };
        let mut count = 0;
        if kind == "mousePressed" {
            self.current.buttons |= mask;
            count = 1;
            if let Some((prev, t, pos, n)) = self.current.click {
                if prev == button
                    && t.elapsed() < Duration::from_millis(500)
                    && pos == self.current.position
                {
                    count = n + 1;
                }
            }
            self.current.click = Some((button, Instant::now(), self.current.position, count));
        } else if kind == "mouseReleased" {
            self.current.buttons &= !mask;
            count = self.current.click.map_or(1, |c| c.3);
        }
        let mut data = json!({"type":kind,"button":if count==0{"none"}else{name},"buttons":self.current.buttons,"clickCount":count,
            "x":x,"y":y,"modifiers":self.modifiers});
        if self.current.device == Pointer::Pen {
            data["pointerType"] = json!("pen");
            if self.current.buttons != 0 {
                self.current.properties.apply(&mut data);
            }
        }
        if let Some((dx, dy)) = delta {
            data["deltaX"] = json!(dx);
            data["deltaY"] = json!(dy);
        }
        p.call("Input.dispatchMouseEvent", data).await?;
        Ok(Value::Null)
    }
    pub async fn cancel(&mut self, p: &Page) -> Result {
        if self.current.touch_target.is_some() {
            self.touch(p, "pointerCancel").await?;
        }
        for (button, mask) in [1, 4, 2, 8, 16].into_iter().enumerate() {
            if self.current.buttons & mask != 0 {
                self.mouse(p, "mouseReleased", button as u8, None).await?;
            }
        }
        Ok(Value::Null)
    }
    pub async fn release(&mut self, p: &Page) -> Result {
        self.cancel(p).await?;
        for id in self.pointers.keys().cloned().collect::<Vec<_>>() {
            self.select(id);
            self.cancel(p).await?;
        }
        self.release_keys(p).await?;
        *self = Self::default();
        Ok(Value::Null)
    }
    pub async fn move_to(&mut self, p: &Page, end: (f64, f64), ms: u64) -> Result {
        let (x, y) = self.current.position;
        let steps = ms.div_ceil(16).max(1);
        for i in 1..=steps {
            let f = i as f64 / steps as f64;
            self.current.position = (x + (end.0 - x) * f, y + (end.1 - y) * f);
            self.mouse(p, "mouseMoved", 0, None).await?;
            if i < steps {
                sleep(Duration::from_millis(ms / steps)).await;
            }
        }
        Ok(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    use super::{key, physical};
    #[test]
    fn keypad_and_right_modifiers() {
        for (c, code, location) in [
            ('!', "Digit1", 0),
            ('?', "Slash", 0),
            ('_', "Minus", 0),
            ('\u{e007}', "NumpadEnter", 1),
            ('\u{e018}', "", 0),
            ('\u{e051}', "ControlRight", 2),
            ('\u{e05d}', "NumpadDecimal", 3),
            ('\u{e009}', "ControlLeft", 1),
        ] {
            let (name, vk, _) = key(c);
            assert_eq!(physical(c, &name, vk), (code.into(), location));
        }
    }
    #[test]
    fn independent_pointers() {
        let mut i = super::Input::default();
        for id in ["a", "b", "a"] {
            i.pointer(
                Some(id),
                super::Pointer::Pen,
                &super::json!({"altitudeAngle":0,"azimuthAngle":std::f64::consts::FRAC_PI_2}),
            );
            assert_eq!(i.current.properties.tilt, [Some(0), Some(90)]);
            if id == "b" {
                assert_eq!(i.current.position, (0., 0.));
            } else {
                i.current.position.0 += 1.;
            }
        }
        assert_eq!(i.current.position.0, 2.);
    }
    #[test]
    fn printable_keys_do_not_navigate() {
        for c in ' '..='~' {
            assert!(!(33..=40).contains(&key(c).1));
        }
        assert_eq!(key('\u{e014}').1, 39);
        assert_eq!(key('\u{e03c}').1, 123);
    }
}
