//! `notify_prefs.json`: written atomically by the app, re-read by the notifier
//! on every tick. Missing/corrupt fields fail closed (grade details hidden).

use serde::Serialize;
use serde_json::Value;
use std::path::Path;

use crate::time::is_night_sleep_active;

pub const PREFS_FILE: &str = "notify_prefs.json";
pub const MIN_INTERVAL_MINUTES: i64 = 15;
pub const MAX_INTERVAL_MINUTES: i64 = 24 * 60;
const MAX_OPENED_IDS: usize = 5000;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prefs {
    pub notify_enabled: bool,
    pub notify_interval_minutes: i64,
    pub notify_messages: bool,
    pub notify_grades: bool,
    pub notify_deadlines: bool,
    pub notify_calendar: bool,
    pub notify_auto_dnd: bool,
    pub notify_night_sleep: bool,
    pub notify_night_sleep_start: i64,
    pub notify_night_sleep_end: i64,
    /// Fail-closed default: true = hide unopened grade values/details.
    pub grade_reveal: bool,
    pub opened_grade_ids: Vec<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            notify_enabled: true,
            notify_interval_minutes: MIN_INTERVAL_MINUTES,
            notify_messages: true,
            notify_grades: true,
            notify_deadlines: true,
            notify_calendar: true,
            notify_auto_dnd: false,
            notify_night_sleep: false,
            notify_night_sleep_start: 22,
            notify_night_sleep_end: 7,
            grade_reveal: true,
            opened_grade_ids: Vec::new(),
            updated_at: None,
        }
    }
}

fn bool_field(v: &Value, key: &str, default: bool) -> bool {
    v.get(key).and_then(Value::as_bool).unwrap_or(default)
}

fn number_field(v: &Value, key: &str, default: i64) -> i64 {
    match v.get(key) {
        Some(Value::Number(n)) => n
            .as_i64()
            .or_else(|| {
                n.as_f64()
                    .filter(|f| f.is_finite())
                    .map(|f| f.trunc() as i64)
            })
            .unwrap_or(default),
        _ => default,
    }
}

fn parse_opened_ids(v: &Value) -> Vec<i64> {
    let Some(arr) = v.get("openedGradeIds").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let n = if let Some(n) = item.as_i64() {
            n
        } else if let Some(f) = item.as_f64() {
            if f.is_finite() {
                f.trunc() as i64
            } else {
                continue;
            }
        } else if let Some(s) = item.as_str() {
            match s.trim().parse::<i64>() {
                Ok(n) => n,
                Err(_) => continue,
            }
        } else {
            continue;
        };
        if n > 0 && !out.contains(&n) {
            out.push(n);
            if out.len() >= MAX_OPENED_IDS {
                break;
            }
        }
    }
    out
}

impl Prefs {
    /// Tolerant parser: never panics on corrupt values; missing/wrong fields
    /// fall back to fail-closed defaults (grade reveal on, nothing opened).
    pub fn from_json(value: &Value) -> Self {
        let base = Prefs::default();
        let enabled = bool_field(value, "notifyEnabled", base.notify_enabled);
        let interval = number_field(value, "notifyIntervalMinutes", base.notify_interval_minutes)
            .clamp(MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES);
        let start = number_field(
            value,
            "notifyNightSleepStart",
            base.notify_night_sleep_start,
        )
        .clamp(0, 23);
        let end =
            number_field(value, "notifyNightSleepEnd", base.notify_night_sleep_end).clamp(0, 23);
        Self {
            notify_enabled: enabled,
            notify_interval_minutes: interval,
            notify_messages: bool_field(value, "notifyMessages", base.notify_messages),
            notify_grades: bool_field(value, "notifyGrades", base.notify_grades),
            notify_deadlines: bool_field(value, "notifyDeadlines", base.notify_deadlines),
            notify_calendar: bool_field(value, "notifyCalendar", base.notify_calendar),
            notify_auto_dnd: bool_field(value, "notifyAutoDnd", base.notify_auto_dnd),
            notify_night_sleep: bool_field(value, "notifyNightSleep", base.notify_night_sleep),
            notify_night_sleep_start: start,
            notify_night_sleep_end: end,
            grade_reveal: bool_field(value, "gradeReveal", true),
            opened_grade_ids: parse_opened_ids(value),
            updated_at: value.get("updatedAt").and_then(Value::as_i64),
        }
    }

    /// Re-read every tick. Missing/corrupt file -> fail-closed defaults.
    pub fn load(data_dir: &Path) -> Self {
        let path = data_dir.join(PREFS_FILE);
        match std::fs::read_to_string(&path) {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(value) if value.is_object() => Self::from_json(&value),
                _ => {
                    log::warn!("notify_prefs.json onleesbaar; veilige standaardwaarden gebruikt");
                    Self::default()
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Self::default(),
            Err(_) => {
                log::warn!("notify_prefs.json kon niet worden gelezen; standaardwaarden gebruikt");
                Self::default()
            }
        }
    }

    pub fn effective_interval_minutes(&self) -> i64 {
        self.notify_interval_minutes
            .clamp(MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES)
    }

    pub fn interval_ms(&self) -> u64 {
        (self.effective_interval_minutes() as u64) * 60_000
    }

    pub fn night_sleep_active(&self, amsterdam_hour: i64) -> bool {
        is_night_sleep_active(
            self.notify_night_sleep,
            self.notify_night_sleep_start,
            self.notify_night_sleep_end,
            amsterdam_hour,
        )
    }

    pub fn category_enabled(&self, event_type: &str) -> bool {
        match event_type {
            "message" => self.notify_messages,
            "grade" => self.notify_grades,
            "deadline" => self.notify_deadlines,
            "calendar" => self.notify_calendar,
            "test" | "auth" => true,
            _ => false,
        }
    }

    pub fn to_json(&self) -> Value {
        serde_json::to_value(self).unwrap_or_else(|_| Value::Object(Default::default()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "friday-notifier-prefs-{}-{}",
            std::process::id(),
            name
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn defaults_are_fail_closed_and_floor_15() {
        let p = Prefs::default();
        assert!(p.grade_reveal);
        assert!(p.opened_grade_ids.is_empty());
        assert_eq!(p.effective_interval_minutes(), 15);
        assert!(p.notify_enabled);
        assert!(p.category_enabled("grade"));
        assert!(!p.night_sleep_active(12));
    }

    #[test]
    fn parser_clamps_interval_and_hours() {
        let p = Prefs::from_json(&serde_json::json!({
            "notifyIntervalMinutes": 5,
            "notifyNightSleepStart": 99,
            "notifyNightSleepEnd": -4,
            "notifyNightSleep": true,
            "openedGradeIds": [3, "4", 3, -1, "x"],
            "gradeReveal": false
        }));
        assert_eq!(p.notify_interval_minutes, 15);
        assert_eq!(p.notify_night_sleep_start, 23);
        assert_eq!(p.notify_night_sleep_end, 0);
        assert_eq!(p.opened_grade_ids, vec![3, 4]);
        assert!(!p.grade_reveal);
        // start 23, end 0: [23,24) active, hour 0 excluded (end exclusive).
        assert!(p.night_sleep_active(23));
        assert!(!p.night_sleep_active(0));
    }

    #[test]
    fn missing_or_corrupt_prefs_do_not_panic_and_hide_grades() {
        let dir = temp_dir("corrupt");
        let loaded = Prefs::load(&dir);
        assert_eq!(loaded, Prefs::default());
        std::fs::write(dir.join(PREFS_FILE), "not json {{{").unwrap();
        let loaded = Prefs::load(&dir);
        assert_eq!(loaded, Prefs::default());
        assert!(loaded.grade_reveal);
        std::fs::write(dir.join(PREFS_FILE), "[]").unwrap();
        assert_eq!(Prefs::load(&dir), Prefs::default());
        // Wrong types fall back per field, still fail-closed.
        std::fs::write(
            dir.join(PREFS_FILE),
            r#"{"gradeReveal":"ja","notifyMessages":false,"openedGradeIds":"x"}"#,
        )
        .unwrap();
        let loaded = Prefs::load(&dir);
        assert!(loaded.grade_reveal);
        assert!(!loaded.notify_messages);
        assert!(loaded.opened_grade_ids.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn round_trips_prefs_written_by_app_shape() {
        let dir = temp_dir("roundtrip");
        let prefs = Prefs {
            notify_enabled: false,
            notify_interval_minutes: 30,
            notify_messages: false,
            notify_grades: true,
            notify_deadlines: false,
            notify_calendar: true,
            notify_auto_dnd: true,
            notify_night_sleep: true,
            notify_night_sleep_start: 21,
            notify_night_sleep_end: 8,
            grade_reveal: true,
            opened_grade_ids: vec![10, 11],
            updated_at: Some(1234),
        };
        std::fs::write(
            dir.join(PREFS_FILE),
            serde_json::to_string(&prefs.to_json()).unwrap(),
        )
        .unwrap();
        let loaded = Prefs::load(&dir);
        assert_eq!(loaded, prefs);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
