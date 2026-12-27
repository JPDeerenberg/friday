//! Local synthetic Somtoday mock for STOP B/C rehearsals (never shipped).
//!
//! Run with (feature `mock` only):
//!   cargo run --manifest-path crates/somtoday-core/Cargo.toml \
//!     --features mock --bin somtoday-mock
//!
//! Environment:
//! - `SOMTODAY_MOCK_PORT` (default 4722, loopback only)
//! - `SOMTODAY_MOCK_LOGIN_MODE`: one-step (default), two-step, sso-only, sso-page
//! - `SOMTODAY_MOCK_FAIL`: comma-separated `account,calendar,grades,messages,absences,schoolyears,placements`
//!   (synthetic 500/403 response for that domain only; `SOMTODAY_MOCK_FAIL_STATUS=403` for 403)
//!
//! Synthetic credentials: username `fixture.leerling`, password `fixture-password-marker`.
//! All data is invented; no real student data is present.

use std::future::pending;

use chrono::{Datelike, Duration, NaiveDate, Utc, Weekday};
use serde_json::{json, Value};

use somtoday_core::amsterdam_time::{amsterdam_date, iso_week_for_date, monday_of_week};
use somtoday_core::mock::{LoginMode, MockConfig, MockFixture, MockServer, MockState};

const STUDENT_ID: i64 = 1000001;

fn fixture(name: &str) -> Value {
    let raw = match name {
        "account_me" => include_str!("../../../../shared/somtoday-fixtures/account_me.json"),
        "student" => include_str!("../../../../shared/somtoday-fixtures/student.json"),
        "schoolgegevens" => {
            include_str!("../../../../shared/somtoday-fixtures/schoolgegevens.json")
        }
        "placements" => include_str!("../../../../shared/somtoday-fixtures/placements.json"),
        "schoolyear_current" => {
            include_str!("../../../../shared/somtoday-fixtures/schoolyear_current.json")
        }
        "grades" => include_str!("../../../../shared/somtoday-fixtures/grades.json"),
        "averages" => include_str!("../../../../shared/somtoday-fixtures/averages.json"),
        "messages" => include_str!("../../../../shared/somtoday-fixtures/messages.json"),
        "absences" => include_str!("../../../../shared/somtoday-fixtures/absences.json"),
        "holidays" => include_str!("../../../../shared/somtoday-fixtures/holidays.json"),
        "calendar" => include_str!("../../../../shared/somtoday-fixtures/calendar.json"),
        "homework" => include_str!("../../../../shared/somtoday-fixtures/homework.json"),
        _ => "{}",
    };
    serde_json::from_str(raw).unwrap_or_else(|_| json!({}))
}

fn login_mode() -> LoginMode {
    match std::env::var("SOMTODAY_MOCK_LOGIN_MODE")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
        .replace('_', "-")
        .as_str()
    {
        "two-step" | "twostep" => LoginMode::TwoStep,
        "sso-only" | "ssoonly" => LoginMode::SsoOnly,
        "sso-page" | "ssopage" => LoginMode::SsoPage,
        _ => LoginMode::OneStep,
    }
}

fn offset_suffix(date: NaiveDate) -> &'static str {
    // Approximate modern EU summer time for synthetic timestamps (Mar–Oct).
    if (3..=10).contains(&date.month()) {
        "+02:00"
    } else {
        "+01:00"
    }
}

fn local_iso(date: NaiveDate, hour: u32, minute: u32) -> String {
    format!(
        "{}T{:02}:{:02}:00{}",
        date.format("%Y-%m-%d"),
        hour,
        minute,
        offset_suffix(date)
    )
}

fn calendar_fixture_for_week(year: i32, week: u32) -> Option<Value> {
    let monday = NaiveDate::from_isoywd_opt(year, week, Weekday::Mon)?;
    let mut items = Vec::new();
    let subjects = [
        (
            "Wiskunde B",
            "wisB",
            "vak-wiskunde-b",
            "B2.14",
            "A. Voorbeeld",
        ),
        (
            "Nederlands",
            "ne",
            "vak-nederlands",
            "A1.06",
            "D. Voorbeeld",
        ),
        ("Engels", "en", "vak-engels", "A1.08", "E. Voorbeeld"),
        (
            "Natuurkunde",
            "nat",
            "vak-natuurkunde",
            "P0.11",
            "B. Voorbeeld",
        ),
        (
            "Geschiedenis",
            "ges",
            "vak-geschiedenis",
            "A2.11",
            "C. Voorbeeld",
        ),
    ];
    for day in 0..5u64 {
        let date = monday + Duration::days(day as i64);
        for (slot, (subject, abbr, uuid, room, teacher)) in subjects.iter().enumerate().take(3) {
            let (hour, minute) = match slot {
                0 => (8, 30),
                1 => (9, 25),
                _ => (10, 30),
            };
            let end_minute = minute + 50;
            let end_hour = hour + end_minute / 60;
            let end_min = end_minute % 60;
            let begin = local_iso(date, hour, minute);
            let end = local_iso(date, end_hour, end_min);
            let mut item = json!({
                "uniqueIdentifier": format!("mock-{year}-{week}-{day}-{slot}"),
                "beginDatumTijd": begin,
                "eindDatumTijd": end,
                "beginLesuur": slot + 1,
                "eindLesuur": slot + 1,
                "titel": subject,
                "omschrijving": format!("<p>{subject} — synthetische les.</p>"),
                "locatie": room,
                "vak": {"naam": subject, "afkorting": abbr, "UUID": uuid},
                "docentNamen": [teacher],
                "afspraakItemType": if slot == 2 && day == 1 { "ROOSTERTOETS" } else { "ROOSTER" },
                "status": "ACTIEF"
            });
            if day == 2 && slot == 1 {
                item["status"] = json!("4007");
                item["statusNotifications"] = json!([{"status": "4007", "message": "Uitgevallen"}]);
            }
            items.push(item);
        }
    }
    Some(json!({"items": items}))
}

fn homework_fixture_for_week(year: i32, week: u32) -> Value {
    let Some(monday) = NaiveDate::from_isoywd_opt(year, week, Weekday::Mon) else {
        return json!({"items": []});
    };
    let date = monday + Duration::days(1);
    json!({
        "items": [{
            "links": [{"id": 6100 + (week as i64), "rel": "self", "type": "studiewijzer.RSWIAfspraakToekenning"}],
            "datumTijd": local_iso(date, 9, 25),
            "lesgroep": {"naam": "h4b", "vak": {"UUID": "vak-nederlands", "naam": "Nederlands", "afkorting": "ne"}},
            "studiewijzerItem": {
                "links": [{"id": 7100 + (week as i64), "rel": "self"}],
                "onderwerp": "Synthetisch huiswerk",
                "huiswerkType": "HUISWERK",
                "omschrijving": "<p>Maak de oefenopgaven uit het mockboek.</p>",
                "inlevermomenten": [{
                    "startGeldigheid": local_iso(date, 9, 25),
                    "eindGeldigheid": local_iso(date + Duration::days(2), 23, 59),
                    "inleveringenAantal": 0,
                    "inleveringenVerwacht": 1
                }]
            },
            "additionalObjects": {
                "leerlingen": {"items": [{"links": [{"id": STUDENT_ID, "rel": "self"}]}]},
                "leerlingenMetInleveringStatus": {"items": [{"leerlingId": STUDENT_ID, "status": "HEROPEND"}]}
            }
        }]
    })
}

fn fail_fixture(status: u16, path: &str) -> MockFixture {
    if status == 403 {
        MockFixture::json(
            403,
            json!({"error": "forbidden", "message": "synthetic forbidden"}),
        )
    } else {
        MockFixture::json(
            500,
            json!({"error": "server_error", "message": format!("synthetic failure for {path}")}),
        )
    }
}

fn load_fixtures(state: &MockState, fail_domains: &[String], fail_status: u16) {
    let mut account = fixture("account_me");
    // The shared drift fixture deliberately disables cijfers; rehearsal needs
    // all in-scope pages populated. Keep one restriction available via env-less
    // default override here (synthetic only).
    if let Some(item) = account
        .pointer_mut("/additionalObjects/restricties/items/0")
        .and_then(Value::as_object_mut)
    {
        item.insert("cijfersBekijkenAan".to_string(), json!(true));
    }
    let account = MockFixture::json(200, account);
    state.set_fixture(
        "/rest/v1/account/me?additional=restricties",
        account.clone(),
    );
    state.set_fixture("/rest/v1/account/me", account);

    let set = |path: &str, body: Value| state.set_fixture(path, MockFixture::json(200, body));
    set(
        &format!("/rest/v1/leerlingen/{STUDENT_ID}"),
        fixture("student"),
    );
    set(
        "/rest/v1/leerlingen/verzorger/schoolgegevens",
        fixture("schoolgegevens"),
    );
    set("/rest/v1/schooljaren/huidig", fixture("schoolyear_current"));
    set("/rest/v1/plaatsingen", fixture("placements"));
    set(
        "/rest/v1/vakkeuzes/plaatsing/placement-uuid-2026/vakgemiddelden",
        fixture("averages"),
    );
    set(
        &format!("/rest/v1/geldendvoortgangsdossierresultaten/leerling/{STUDENT_ID}"),
        fixture("grades"),
    );
    set("/rest/v1/boodschappen/conversaties", fixture("messages"));
    set(
        &format!("/rest/v1/leerlingen/{STUDENT_ID}/registratieOverzicht"),
        fixture("absences"),
    );
    set(
        &format!("/rest/v1/vakanties/leerling/{STUDENT_ID}"),
        fixture("holidays"),
    );
    set("/rest/v1/afspraken", fixture("calendar"));

    // Generate the current week +/- 8 weeks so the app shows synthetic lessons
    // regardless of the rehearsal date (no fixed stale dates).
    let today = amsterdam_date(Utc::now());
    let monday = monday_of_week(today);
    for offset in -8..=8i64 {
        let date = monday + Duration::days(offset * 7);
        let iso = iso_week_for_date(date);
        let path = format!(
            "/rest/v1/afspraakitems/{STUDENT_ID}/jaar/{}/week/{}",
            iso.year, iso.week
        );
        let body =
            calendar_fixture_for_week(iso.year, iso.week).unwrap_or_else(|| json!({"items": []}));
        state.set_fixture(path, MockFixture::json(200, body));
        let homework = homework_fixture_for_week(iso.year, iso.week);
        let jaar_week = format!("{}~{}", iso.year, iso.week);
        let week_number = iso.week.to_string();
        let mut query = format!("geenDifferentiatieOfGedifferentieerdVoorLeerling={STUDENT_ID}");
        for additional in [
            "leerlingen",
            "swigemaaktVinkjes",
            "lesgroep",
            "leerlingenMetInleveringStatus",
            "leerlingProjectgroep",
            "studiewijzerId",
        ] {
            query.push_str("&additional=");
            query.push_str(additional);
        }
        let encoded_jaar_week = jaar_week.replace('~', "%7E");
        for endpoint in [
            "studiewijzeritemafspraaktoekenningen",
            "studiewijzeritemdagtoekenningen",
        ] {
            let body = if endpoint == "studiewijzeritemafspraaktoekenningen" {
                homework.clone()
            } else {
                json!({"items": []})
            };
            for encoded in [jaar_week.as_str(), encoded_jaar_week.as_str()] {
                state.set_fixture(
                    format!("/rest/v1/{endpoint}?{query}&jaarWeek={encoded}"),
                    MockFixture::json(200, body.clone()),
                );
            }
        }
        state.set_fixture(
            format!("/rest/v1/studiewijzeritemweektoekenningen?{query}&weeknummer={week_number}"),
            MockFixture::json(200, json!({"items": []})),
        );
    }

    // Synthetic failure injection per domain (leaves others healthy).
    for domain in fail_domains {
        match domain.as_str() {
            "account" => {
                state.set_fixture(
                    "/rest/v1/account/me",
                    fail_fixture(fail_status, "/rest/v1/account/me"),
                );
            }
            "schoolyears" => {
                state.set_fixture(
                    "/rest/v1/schooljaren/huidig",
                    fail_fixture(fail_status, "/rest/v1/schooljaren/huidig"),
                );
            }
            "placements" => {
                state.set_fixture(
                    "/rest/v1/plaatsingen",
                    fail_fixture(fail_status, "/rest/v1/plaatsingen"),
                );
            }
            "grades" => {
                state.set_fixture(
                    &format!("/rest/v1/geldendvoortgangsdossierresultaten/leerling/{STUDENT_ID}"),
                    fail_fixture(fail_status, "grades"),
                );
            }
            "messages" => {
                state.set_fixture(
                    "/rest/v1/boodschappen/conversaties",
                    fail_fixture(fail_status, "messages"),
                );
            }
            "absences" => {
                state.set_fixture(
                    &format!("/rest/v1/leerlingen/{STUDENT_ID}/registratieOverzicht"),
                    fail_fixture(fail_status, "absences"),
                );
            }
            "calendar" => {
                for offset in -8..=8i64 {
                    let date = monday + Duration::days(offset * 7);
                    let iso = iso_week_for_date(date);
                    let path = format!(
                        "/rest/v1/afspraakitems/{STUDENT_ID}/jaar/{}/week/{}",
                        iso.year, iso.week
                    );
                    state.set_fixture(path, fail_fixture(fail_status, "calendar"));
                }
                state.set_fixture("/rest/v1/afspraken", fail_fixture(fail_status, "calendar"));
            }
            _ => {}
        }
    }
}

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("SOMTODAY_MOCK_PORT")
        .ok()
        .and_then(|value| value.trim().parse().ok())
        .unwrap_or(4722);
    let fail_status: u16 = std::env::var("SOMTODAY_MOCK_FAIL_STATUS")
        .ok()
        .and_then(|value| value.trim().parse().ok())
        .filter(|value| *value == 403 || *value == 500)
        .unwrap_or(500);
    let fail_domains: Vec<String> = std::env::var("SOMTODAY_MOCK_FAIL")
        .unwrap_or_default()
        .split(',')
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .collect();

    let config = MockConfig {
        login_mode: login_mode(),
        leerlingen_id: Some(json!(STUDENT_ID)),
        ..MockConfig::default()
    };
    let server = MockServer::start_on(port, config).await;
    load_fixtures(&server.state(), &fail_domains, fail_status);
    let base = server.base_url().to_string();
    println!("somtoday-mock listening on {base}");
    println!("login mode: {:?}", login_mode());
    println!("synthetic login: fixture.leerling / fixture-password-marker");
    println!("set SOMTODAY_MOCK_URL={base} for web-api/app processes");
    if !fail_domains.is_empty() {
        println!(
            "failing domains ({fail_status}): {}",
            fail_domains.join(",")
        );
    }
    // Keep the server task alive until the process is stopped.
    let _server = server;
    pending::<()>().await;
}
