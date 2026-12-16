//! DST-aware Europe/Amsterdam calendar helpers for Somtoday probe dates.
//!
//! Modern EU daylight-saving rule (identical to Europe/Amsterdam and Friday's
//! existing `src-tauri/src/ai/time.rs`): summer time starts on the last Sunday
//! of March at 01:00 UTC and ends on the last Sunday of October at 01:00 UTC.
//! Offsets are +01:00 (CET) and +02:00 (CEST). Calendar dates are never derived
//! with UTC slicing.

use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, NaiveTime, Utc};

/// ISO week-year + ISO week number.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct IsoWeek {
    pub year: i32,
    pub week: u32,
}

fn last_sunday(year: i32, month: u32) -> NaiveDate {
    let (next_year, next_month) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let first_next = NaiveDate::from_ymd_opt(next_year, next_month, 1).expect("valid month");
    let last_day = first_next - Duration::days(1);
    let back = last_day.weekday().num_days_from_sunday() as i64;
    last_day - Duration::days(back)
}

fn dst_bounds(year: i32) -> (DateTime<Utc>, DateTime<Utc>) {
    let one_utc = NaiveTime::from_hms_opt(1, 0, 0).expect("valid time");
    let start = last_sunday(year, 3).and_time(one_utc).and_utc();
    let end = last_sunday(year, 10).and_time(one_utc).and_utc();
    (start, end)
}

/// Europe/Amsterdam UTC offset in seconds at a UTC instant (+3600 or +7200).
pub fn amsterdam_offset_seconds(utc: DateTime<Utc>) -> i32 {
    let (start, end) = dst_bounds(utc.year());
    if utc >= start && utc < end {
        7200
    } else {
        3600
    }
}

/// Convert a UTC instant to Amsterdam local wall-clock time (naive local).
pub fn amsterdam_local_datetime(utc: DateTime<Utc>) -> NaiveDateTime {
    (utc + Duration::seconds(amsterdam_offset_seconds(utc) as i64)).naive_utc()
}

/// Amsterdam calendar date for a UTC instant.
pub fn amsterdam_date(utc: DateTime<Utc>) -> NaiveDate {
    amsterdam_local_datetime(utc).date()
}

/// ISO week-year and week for a calendar date.
pub fn iso_week_for_date(date: NaiveDate) -> IsoWeek {
    let week = date.iso_week();
    IsoWeek {
        year: week.year(),
        week: week.week(),
    }
}

/// ISO week-year and week for an Amsterdam local date derived from `utc`.
pub fn iso_week_for_utc(utc: DateTime<Utc>) -> IsoWeek {
    iso_week_for_date(amsterdam_date(utc))
}

/// ISO week-year and week for the Amsterdam date shifted by `week_offset`
/// weeks (negative offsets supported).
pub fn iso_week_offset(utc: DateTime<Utc>, week_offset: i32) -> IsoWeek {
    let date = amsterdam_date(utc) + Duration::days(i64::from(week_offset) * 7);
    iso_week_for_date(date)
}

/// Monday of the Monday-based ISO week containing `date`.
pub fn monday_of_week(date: NaiveDate) -> NaiveDate {
    let since_monday = date.weekday().num_days_from_monday() as i64;
    date - Duration::days(since_monday)
}

/// Monday of week `-minus` through Sunday of week `+plus`, relative to the
/// Amsterdam calendar week containing `utc`.
pub fn week_range(utc: DateTime<Utc>, minus: i32, plus: i32) -> (NaiveDate, NaiveDate) {
    let monday = monday_of_week(amsterdam_date(utc));
    let start = monday - Duration::days(i64::from(minus) * 7);
    let end = monday + Duration::days(i64::from(plus) * 7 + 6);
    (start, end)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn utc(y: i32, m: u32, d: u32, h: u32, min: u32, s: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(y, m, d, h, min, s).unwrap()
    }

    #[test]
    fn dst_spring_forward_is_dst_aware() {
        let before = utc(2026, 3, 29, 0, 59, 59);
        let after = utc(2026, 3, 29, 1, 0, 0);
        assert_eq!(amsterdam_offset_seconds(before), 3600);
        assert_eq!(amsterdam_offset_seconds(after), 7200);
        assert_eq!(
            amsterdam_local_datetime(before),
            NaiveDate::from_ymd_opt(2026, 3, 29)
                .unwrap()
                .and_hms_opt(1, 59, 59)
                .unwrap()
        );
        assert_eq!(
            amsterdam_local_datetime(after),
            NaiveDate::from_ymd_opt(2026, 3, 29)
                .unwrap()
                .and_hms_opt(3, 0, 0)
                .unwrap()
        );
    }

    #[test]
    fn dst_fall_back_is_dst_aware() {
        let before = utc(2026, 10, 25, 0, 59, 59);
        let after = utc(2026, 10, 25, 1, 0, 0);
        assert_eq!(amsterdam_offset_seconds(before), 7200);
        assert_eq!(amsterdam_offset_seconds(after), 3600);
        assert_eq!(
            amsterdam_local_datetime(before),
            NaiveDate::from_ymd_opt(2026, 10, 25)
                .unwrap()
                .and_hms_opt(2, 59, 59)
                .unwrap()
        );
        assert_eq!(
            amsterdam_local_datetime(after),
            NaiveDate::from_ymd_opt(2026, 10, 25)
                .unwrap()
                .and_hms_opt(2, 0, 0)
                .unwrap()
        );
    }

    #[test]
    fn new_year_date_and_iso_week_use_amsterdam_local_date() {
        // UTC Sunday 2026-01-04 23:30 -> Amsterdam Monday 2026-01-05 00:30.
        let instant = utc(2026, 1, 4, 23, 30, 0);
        assert_eq!(
            amsterdam_date(instant),
            NaiveDate::from_ymd_opt(2026, 1, 5).unwrap()
        );
        assert_eq!(
            iso_week_for_utc(instant),
            IsoWeek {
                year: 2026,
                week: 2
            }
        );

        // UTC 2025-12-31 23:30 -> Amsterdam 2026-01-01 00:30, ISO 2026-W01.
        let new_year = utc(2025, 12, 31, 23, 30, 0);
        assert_eq!(
            amsterdam_date(new_year),
            NaiveDate::from_ymd_opt(2026, 1, 1).unwrap()
        );
        assert_eq!(
            iso_week_for_utc(new_year),
            IsoWeek {
                year: 2026,
                week: 1
            }
        );

        // Week offsets cross the ISO week-year boundary correctly.
        let dec30 = utc(2025, 12, 30, 12, 0, 0);
        assert_eq!(
            iso_week_offset(dec30, 0),
            IsoWeek {
                year: 2026,
                week: 1
            }
        );
        assert_eq!(
            iso_week_offset(dec30, -1),
            IsoWeek {
                year: 2025,
                week: 52
            }
        );
    }

    #[test]
    fn week_range_is_monday_to_sunday_around_today() {
        // Wednesday 2026-10-21 Amsterdam -> week -4 Monday 2026-09-21,
        // week +4 Sunday 2026-11-22.
        let now = utc(2026, 10, 21, 12, 0, 0);
        let (start, end) = week_range(now, 4, 4);
        assert_eq!(start, NaiveDate::from_ymd_opt(2026, 9, 21).unwrap());
        assert_eq!(end, NaiveDate::from_ymd_opt(2026, 11, 22).unwrap());
        assert_eq!(start.weekday(), chrono::Weekday::Mon);
        assert_eq!(end.weekday(), chrono::Weekday::Sun);
    }
}
