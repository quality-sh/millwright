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
    device: Pointer,
    properties: Value,
    touch_target: Option<String>,
    pub position: (f64, f64),
    buttons: u8,
    modifiers: u8,
    held: Vec<char>,
    click: Option<(u8, Instant, (f64, f64), u32)>,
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
                    '@' => 50,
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
    pub fn pointer(&mut self, device: Pointer, action: &Value) {
        self.device = device;
        let mut properties = json!({"force":action["pressure"].as_f64().unwrap_or(0.5)});
        for key in ["twist", "tangentialPressure", "tiltX", "tiltY"] {
            if let Some(v) = action.get(key) {
                properties[key] = v.clone()
            }
        }
        if let Some(altitude) = action["altitudeAngle"].as_f64() {
            let azimuth = action["azimuthAngle"].as_f64().unwrap_or_default();
            for (key, component) in [("tiltX", azimuth.cos()), ("tiltY", azimuth.sin())] {
                properties[key] =
                    json!(component.atan2(altitude.tan()).to_degrees().round() as i64);
            }
        }
        if device == Pointer::Touch {
            properties["radiusX"] = json!(action["width"].as_f64().unwrap_or(1.) / 2.);
            properties["radiusY"] = json!(action["height"].as_f64().unwrap_or(1.) / 2.);
        }
        self.properties = properties;
    }
    async fn touch(&mut self, p: &Page, kind: &str) -> Result {
        let touching = self.touch_target.as_deref() == Some(&p.handle);
        let event = match kind {
            "mousePressed" if !touching => "touchStart",
            "mouseMoved" if touching => "touchMove",
            "mouseReleased" if touching => "touchEnd",
            "pointerCancel" if touching => "touchCancel",
            _ => return Ok(Value::Null),
        };
        let active = matches!(event, "touchStart" | "touchMove");
        let mut points = Vec::new();
        if active {
            let mut point = self.properties.clone();
            point["x"] = json!(self.position.0);
            point["y"] = json!(self.position.1);
            points.push(point);
        }
        p.call(
            "Input.dispatchTouchEvent",
            json!({"type":event,"touchPoints":points,"modifiers":self.modifiers}),
        )
        .await?;
        self.touch_target = active.then(|| p.handle.clone());
        Ok(Value::Null)
    }
    pub async fn mouse(
        &mut self,
        p: &Page,
        kind: &str,
        button: u8,
        delta: Option<(f64, f64)>,
    ) -> Result {
        if self.device == Pointer::Touch {
            return self.touch(p, kind).await;
        }
        let (x, y) = self.position;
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
            self.buttons |= mask;
            count = 1;
            if let Some((prev, t, pos, n)) = self.click {
                if prev == button
                    && t.elapsed() < Duration::from_millis(500)
                    && pos == self.position
                {
                    count = n + 1;
                }
            }
            self.click = Some((button, Instant::now(), self.position, count));
        } else if kind == "mouseReleased" {
            self.buttons &= !mask;
            count = self.click.map_or(1, |c| c.3);
        }
        let mut data = json!({"type":kind,"button":if count==0{"none"}else{name},"buttons":self.buttons,"clickCount":count,
            "x":x,"y":y,"modifiers":self.modifiers});
        if self.device == Pointer::Pen {
            data["pointerType"] = json!("pen");
            if self.buttons != 0 {
                data.as_object_mut()
                    .unwrap()
                    .extend(self.properties.as_object().unwrap().clone());
            }
        }
        if let Some((dx, dy)) = delta {
            data["deltaX"] = json!(dx);
            data["deltaY"] = json!(dy);
        }
        p.call("Input.dispatchMouseEvent", data).await?;
        Ok(Value::Null)
    }
    pub async fn release(&mut self, p: &Page) -> Result {
        if self.touch_target.is_some() {
            self.touch(p, "pointerCancel").await?;
        }
        for (button, mask) in [1, 4, 2, 8, 16].into_iter().enumerate() {
            if self.buttons & mask != 0 {
                self.mouse(p, "mouseReleased", button as u8, None).await?;
            }
        }
        self.release_keys(p).await?;
        *self = Self::default();
        Ok(Value::Null)
    }
    pub async fn move_to(&mut self, p: &Page, end: (f64, f64), ms: u64) -> Result {
        let (x, y) = self.position;
        let steps = ms.div_ceil(16).max(1);
        for i in 1..=steps {
            let f = i as f64 / steps as f64;
            self.position = (x + (end.0 - x) * f, y + (end.1 - y) * f);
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
    fn printable_keys_do_not_navigate() {
        for c in ' '..='~' {
            assert!(!(33..=40).contains(&key(c).1));
        }
        assert_eq!(key('\u{e014}').1, 39);
        assert_eq!(key('\u{e03c}').1, 123);
    }
}
