use crate::{invalid, references, text, HashMap, Result, Value};
pub const MAX: i64 = 9_007_199_254_740_991;

pub fn integer(v: &Value, min: i64, max: i64) -> Result<i64> {
    let n = v.as_f64().ok_or_else(invalid)?;
    if n.fract() != 0. || n < min as f64 || n > max as f64 {
        return Err(invalid());
    }
    Ok(n as i64)
}

fn pointer(a: &Value) -> Result<()> {
    for (key, min, max) in [("tiltX", -90, 90), ("tiltY", -90, 90), ("twist", 0, 359)] {
        if let Some(v) = a.get(key) {
            integer(v, min, max)?;
        }
    }
    for (key, min, max) in [
        ("width", 0., f64::MAX),
        ("height", 0., f64::MAX),
        ("pressure", 0., 1.),
        ("tangentialPressure", -1., 1.),
        ("altitudeAngle", 0., std::f64::consts::FRAC_PI_2),
        ("azimuthAngle", 0., std::f64::consts::TAU),
    ] {
        if let Some(v) = a.get(key) {
            if v.as_f64().is_none_or(|n| !(min..=max).contains(&n)) {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

fn movement(a: &Value, wheel: bool) -> Result<()> {
    if let Some(origin) = a.get("origin") {
        if origin != "viewport" && (wheel || origin != "pointer") {
            text(&origin[references::ELEMENT])?;
        }
    }
    if wheel {
        for k in ["x", "y", "deltaX", "deltaY"] {
            integer(&a[k], -MAX, MAX)?;
        }
    } else {
        for k in ["x", "y"] {
            if a[k].as_f64().is_none_or(|v| v.abs() > MAX as f64) {
                return Err(invalid());
            }
        }
        pointer(a)?
    }
    Ok(())
}

fn action(kind: &str, a: &Value) -> Result<()> {
    let op = text(&a["type"])?;
    if matches!(op, "pause" | "pointerMove" | "scroll") {
        if let Some(v) = a.get("duration") {
            integer(v, 0, MAX)?;
        }
    }
    match (kind, op) {
        (_, "pause") => Ok(()),
        ("key", "keyDown" | "keyUp") if text(&a["value"])?.chars().count() == 1 => Ok(()),
        ("pointer", "pointerDown" | "pointerUp") => {
            integer(&a["button"], 0, 4)?;
            pointer(a)
        }
        ("pointer", "pointerMove") => movement(a, false),
        ("pointer", "pointerCancel") => Ok(()),
        ("wheel", "scroll") => movement(a, true),
        _ => Err(invalid()),
    }
}

pub fn validate(sources: &[Value], known: &mut HashMap<String, String>) -> Result<()> {
    let mut next = known.clone();
    for s in sources {
        let id = text(&s["id"])?;
        let kind = text(&s["type"])?;
        let device = match kind {
            "none" | "key" | "wheel" => kind,
            "pointer" => {
                let params = s
                    .get("parameters")
                    .map(|v| v.as_object().ok_or_else(invalid))
                    .transpose()?;
                let t = params
                    .and_then(|o| o.get("pointerType"))
                    .map(text)
                    .transpose()?
                    .unwrap_or("mouse");
                if !matches!(t, "mouse" | "pen" | "touch") {
                    return Err(invalid());
                }
                t
            }
            _ => return Err(invalid()),
        };
        if next
            .insert(id.into(), device.into())
            .is_some_and(|old| old != device)
        {
            return Err(invalid());
        }
        for a in s["actions"].as_array().ok_or_else(invalid)? {
            action(kind, a)?;
        }
    }
    *known = next;
    Ok(())
}
