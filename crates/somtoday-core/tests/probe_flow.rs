#![cfg(feature = "mock")]

use std::time::{Duration, Instant};

use chrono::{TimeZone, Utc};
use serde_json::json;
use somtoday_core::amsterdam_time;
use somtoday_core::mock::{MockFixture, MockServer};

fn http_client() -> reqwest::Client {
    magister_core::tls::new_client()
}

async fn probe_client(server: &MockServer) -> somtoday_core::client::ApiClient {
    let token = server.state().mint_access_token();
    let source = std::sync::Arc::new(somtoday_core::client::StaticTokenSource::new(
        token,
        server.base_url(),
    ));
    somtoday_core::client::ApiClient::with_http(http_client(), source)
}

fn now() -> chrono::DateTime<Utc> {
    // Wednesday 2026-10-21 12:00 UTC (14:00 Amsterdam, CEST).
    Utc.with_ymd_and_hms(2026, 10, 21, 12, 0, 0).unwrap()
}

fn install_common_fixtures(server: &MockServer, restricties: serde_json::Value) {
    let state = server.state();
    state.set_fixture(
        "/rest/v1/account/me",
        MockFixture::json(
            200,
            json!({
                "$type": "Account",
                "id": 123456,
                "additionalObjects": {
                    "restricties": { "items": [restricties] }
                }
            }),
        ),
    );
    state.set_fixture(
        "/rest/v1/leerlingen/4242",
        MockFixture::json(
            200,
            json!({"roepnaam": "MARKER_LEERLING", "additionalObjects": {"stamgroep": "2A"}}),
        ),
    );
    state.set_fixture(
        "/rest/v1/leerlingen/verzorger/schoolgegevens",
        MockFixture::json(
            200,
            json!({"items": [{"instellingsnaam": "Fixture College"}]}),
        )
        .with_header("Content-Range", "items 0-0/1"),
    );
    state.set_fixture(
        "/rest/v1/schooljaren/huidig",
        MockFixture::json(200, json!({"naam": "2026/2027"})),
    );
    state.set_fixture(
        "/rest/v1/plaatsingen",
        MockFixture::json(
            206,
            json!({"items": [
                {
                    "UUID": "placement-current-uuid",
                    "huidig": true,
                    "vanafDatum": "2026-08-01"
                },
                {
                    "UUID": "placement-previous-uuid",
                    "huidig": false,
                    "vanafDatum": "2025-08-01"
                }
            ]}),
        )
        .with_header("Content-Range", "items 0-1/2"),
    );
    state.set_fallback_fixture(Some(
        MockFixture::json(200, json!({"items": []})).with_header("Content-Range", "items 0-0/0"),
    ));
}

fn allowed_restricties() -> serde_json::Value {
    json!({
        "leerlingId": 4242,
        "huiswerkBekijkenAan": true,
        "roosterBekijkenAan": true,
        "cijfersBekijkenAan": true
    })
}

fn schedule_week_path(now: chrono::DateTime<Utc>, offset: i32) -> String {
    let iso = amsterdam_time::iso_week_offset(now, offset);
    format!(
        "/rest/v1/afspraakitems/4242/jaar/{}/week/{}",
        iso.year, iso.week
    )
}

fn set_schedule_question_fixture(server: &MockServer, now: chrono::DateTime<Utc>) {
    server.state().set_fixture(
        schedule_week_path(now, 0),
        MockFixture::json(
            200,
            json!({
                "items": [
                    {
                        "$type": "participatie.live.RAfspraakItem",
                        "afspraakItemType": "ROOSTERTOETS",
                        "titel": "MARKER_SCHEDULE_TITEL",
                        "omschrijving": "<p>MARKER_OMSCHRIJVING</p>",
                        "status": "4007",
                        "statusNotifications": [
                            {"status": "4007", "message": "MARKER_STATUS_BERICHT"}
                        ],
                        "wijzigingOmschrijving": "Les vervalt",
                        "password": "MARKER_PASSWORD",
                        "access_token": "MARKER_TOKEN",
                        "code": "MARKER_CODE",
                        "beginDatumTijd": "2026-10-21T08:00:00",
                        "eindDatumTijd": "2026-10-21T09:00:00"
                    }
                ]
            }),
        )
        .with_header("Content-Range", "items 0-0/1"),
    );
}

fn set_grade_question_fixture(server: &MockServer) {
    server.state().set_fixture(
        "/rest/v1/geldendvoortgangsdossierresultaten/leerling/4242",
        MockFixture::json(
            206,
            json!({
                "items": [
                    {
                        "$type": "resultaten.RGeldendResultaat",
                        "type": "Toetskolom",
                        "formattedResultaat": "7,5",
                        "label": "V",
                        "isLabel": true,
                        "herkansing": "JA",
                        "additionalObjects": {"vaknaam": "MARKER_VAK"},
                        "omschrijving": "MARKER_TOETS_OMSCHRIJVING",
                        "datumInvoerEerstePoging": "2026-10-01T10:00:00Z"
                    }
                ]
            }),
        )
        .with_header("Content-Range", "items 0-0/1"),
    );
}

#[tokio::test]
async fn full_probe_order_once_each_interval_and_mapper_health() {
    let server = MockServer::start().await;
    install_common_fixtures(&server, allowed_restricties());
    set_schedule_question_fixture(&server, now());
    set_grade_question_fixture(&server);
    let client = probe_client(&server).await;

    let mapper_health = vec![somtoday_core::probe::MapperHealth {
        target: "timetable".to_string(),
        received: 1,
        mapped: 1,
        dropped: 0,
        empty_target_fields: vec!["Omschrijving".to_string()],
    }];
    let options = somtoday_core::probe::ProbeOptions {
        now: now(),
        min_interval: Duration::from_millis(2),
        mapper_health: mapper_health.clone(),
    };
    let started = Instant::now();
    let report = somtoday_core::probe::run_probe(&client, "4242", options).await;
    let elapsed = started.elapsed();

    // 1 account + 4 basics + 9 weeks + 1 legacy + 12 homework + 1 grades
    // + 2 overview + 1 averages + 3 trailing = 34 planned entries.
    assert_eq!(report.requests.len(), 34);
    assert!(report.requests.iter().all(|r| r.method == "GET"));
    assert_eq!(report.requests[0].domain, "account");
    assert_eq!(report.requests[1].domain, "student");
    assert_eq!(report.requests[2].domain, "school_data");
    assert_eq!(report.requests[3].domain, "school_year");
    assert_eq!(report.requests[4].domain, "placements");
    assert_eq!(report.requests[5].domain, "timetable_week");
    assert_eq!(report.requests[14].domain, "timetable_legacy");
    assert_eq!(report.requests[15].domain, "homework_afspraak");
    assert_eq!(report.requests[16].domain, "homework_dag");
    assert_eq!(report.requests[17].domain, "homework_week");
    assert_eq!(report.requests[27].domain, "grades_latest");
    assert_eq!(report.requests[28].domain, "grade_overview_current");
    assert_eq!(report.requests[29].domain, "grade_overview_previous");
    assert_eq!(report.requests[30].domain, "subject_averages");
    assert_eq!(report.requests[31].domain, "conversations");
    assert_eq!(report.requests[32].domain, "absence");
    assert_eq!(report.requests[33].domain, "holidays");

    // Every planned GET was actually sent once (account/me is explicit route,
    // all others hit the fallback fixture).
    let logged = server.state().requests();
    assert_eq!(logged.len(), 34);
    assert_eq!(logged[0].path, "/rest/v1/account/me");
    assert_eq!(
        logged[0].query,
        vec![("additional".to_string(), "restricties".to_string())]
    );
    assert_eq!(logged[1].path, "/rest/v1/leerlingen/4242");
    assert_eq!(logged[4].path, "/rest/v1/plaatsingen");
    assert!(logged[4]
        .query
        .contains(&("leerling".to_string(), "4242".to_string())));
    assert!(logged[4]
        .query
        .contains(&("additional".to_string(), "vestiging".to_string())));
    // Week timetable paths are ISO week-year/week around Amsterdam today.
    assert_eq!(
        logged[5].path,
        format!(
            "/rest/v1/afspraakitems/4242/jaar/{}/week/{}",
            amsterdam_time::iso_week_offset(now(), -4).year,
            amsterdam_time::iso_week_offset(now(), -4).week
        )
    );
    assert!(logged[5]
        .query
        .contains(&("additional".to_string(), "docentAfkortingen".to_string())));
    assert!(logged[5].range.as_deref() == Some("items=0-99"));
    // Legacy range: Monday week -4 .. Sunday week +4, sort asc-beginDatumTijd.
    let legacy = &logged[14];
    assert_eq!(legacy.path, "/rest/v1/afspraken");
    assert!(legacy
        .query
        .contains(&("begindatum".to_string(), "2026-09-21".to_string())));
    assert!(legacy
        .query
        .contains(&("einddatum".to_string(), "2026-11-22".to_string())));
    assert!(legacy
        .query
        .contains(&("sort".to_string(), "asc-beginDatumTijd".to_string())));
    assert_eq!(
        logged
            .iter()
            .filter(|req| req.path == "/rest/v1/afspraken")
            .count(),
        1
    );
    // Homework uses jaarWeek and weeknummer with the required filter/additionals.
    let homework = &logged[15];
    assert!(homework
        .query
        .contains(&("jaarWeek".to_string(), "2026~42".to_string())));
    assert!(homework.query.contains(&(
        "geenDifferentiatieOfGedifferentieerdVoorLeerling".to_string(),
        "4242".to_string()
    )));
    assert!(homework
        .query
        .contains(&("additional".to_string(), "studiewijzerId".to_string())));
    let homework_week = &logged[17];
    assert!(homework_week
        .query
        .contains(&("weeknummer".to_string(), "42".to_string())));
    assert!(!homework_week.query.iter().any(|(key, _)| key == "jaarWeek"));
    // Latest grades query and range.
    let grades = &logged[27];
    assert_eq!(
        grades.path,
        "/rest/v1/geldendvoortgangsdossierresultaten/leerling/4242"
    );
    assert_eq!(
        grades
            .query
            .iter()
            .filter(|(key, value)| key == "type" && !value.is_empty())
            .count(),
        4
    );
    assert!(grades.query.contains(&(
        "sort".to_string(),
        "desc-geldendResultaatCijferInvoer".to_string()
    )));
    // Overview current + previous placements, averages current placement.
    assert!(logged[28].query.contains(&(
        "plaatsing".to_string(),
        "placement-current-uuid".to_string()
    )));
    assert!(logged[29].query.contains(&(
        "plaatsing".to_string(),
        "placement-previous-uuid".to_string()
    )));
    assert_eq!(
        logged[30].path,
        "/rest/v1/vakkeuzes/plaatsing/placement-current-uuid/vakgemiddelden"
    );
    // Conversations query/absence/holidays.
    assert!(logged[31]
        .query
        .contains(&("alle".to_string(), "true".to_string())));
    for additional in [
        "verzondenDoorGebruiker",
        "verzenderCorrespondent",
        "ontvangerCorrespondenten",
        "aantalExtraOntvangers",
        "actiefVoorGebruiker",
    ] {
        assert!(logged[31]
            .query
            .contains(&("additional".to_string(), additional.to_string())));
    }
    assert_eq!(
        logged[32].path,
        "/rest/v1/leerlingen/4242/registratieOverzicht"
    );
    assert!(logged[32]
        .query
        .contains(&("periode".to_string(), "SCHOOLJAAR".to_string())));
    assert_eq!(logged[33].path, "/rest/v1/vakanties/leerling/4242");
    // List requests carry platinum Accept + range; bare requests too.
    assert!(logged
        .iter()
        .all(|req| req.accept.as_deref()
            == Some("application/vnd.topicus.platinum+json; charset=utf-8")));

    assert!(report.requests.iter().all(|request| request.ok));
    assert_eq!(report.requests[4].content_range_total, Some(2));
    assert_eq!(report.requests[4].count, Some(2));
    assert_eq!(
        report.requests[0].path_template,
        "/rest/v1/account/me?additional=restricties"
    );
    assert!(!report.requests[0].path_template.contains("4242"));
    assert!(report.requests[1]
        .path_template
        .contains("/leerlingen/{student}"));
    assert!(report.requests[28]
        .path_template
        .contains("plaatsing={placement}"));
    assert!(report.requests[28]
        .path_template
        .contains("/cijferoverzicht/{student}"));

    // Serialized sanitized probe content: allowed values, patterns and the
    // wijzigingOmschrijving verval flag, with every marker/code/password/token
    // value absent from the whole serialized report.
    let schedule = &report.requests[9];
    assert_eq!(schedule.domain, "timetable_week");
    assert_eq!(schedule.note.as_deref(), Some("week_offset=0"));
    assert_eq!(
        schedule.allowed_values.get("items[].afspraakItemType"),
        Some(&vec!["ROOSTERTOETS".to_string()])
    );
    assert_eq!(
        schedule
            .allowed_values
            .get("items[].statusNotifications[].status"),
        Some(&vec!["4007".to_string()])
    );
    assert_eq!(
        schedule
            .contains_verval
            .get("items[].wijzigingOmschrijving"),
        Some(&true)
    );
    assert!(!schedule
        .patterns
        .contains_key("items[].wijzigingOmschrijving"));
    assert!(schedule
        .json_paths
        .iter()
        .any(|stat| stat.path == "items[].titel" && stat.types == vec!["string"]));
    let grades = &report.requests[27];
    assert_eq!(
        grades.patterns.get("items[].formattedResultaat"),
        Some(&vec!["9,9".to_string()])
    );
    assert_eq!(
        grades.patterns.get("items[].label"),
        Some(&vec!["a".to_string()])
    );
    assert_eq!(
        grades.patterns.get("items[].datumInvoerEerstePoging"),
        Some(&vec!["9999-99-99a99:99:99a".to_string()])
    );
    assert_eq!(
        grades.allowed_values.get("items[].isLabel"),
        Some(&vec!["true".to_string()])
    );

    // No ids/UUIDs/raw marker values leak in any path template or report.
    let serialized = serde_json::to_string(&report).unwrap();
    for marker in [
        "4242",
        "placement-current-uuid",
        "placement-previous-uuid",
        "MARKER_LEERLING",
        "MARKER_VAK",
        "MARKER_SCHEDULE_TITEL",
        "MARKER_OMSCHRIJVING",
        "MARKER_STATUS_BERICHT",
        "MARKER_TOETS_OMSCHRIJVING",
        "MARKER_PASSWORD",
        "MARKER_TOKEN",
        "MARKER_CODE",
        "7,5",
        "2026-10-01",
        "Les vervalt",
    ] {
        assert!(!serialized.contains(marker), "probe report leaked {marker}");
    }
    for request in &report.requests {
        assert!(!request.path_template.contains("4242"));
        assert!(!request.path_template.contains("placement-current-uuid"));
        assert!(!request.path_template.contains("placement-previous-uuid"));
        assert!(!request.path_template.contains("2026-"));
        assert!(!request.path_template.contains("2025-"));
    }

    // Min interval applied between actual requests (33 gaps * 2 ms).
    assert!(
        elapsed >= Duration::from_millis(50),
        "elapsed {elapsed:?}, interval not applied"
    );

    // Mapper health passed through and serializes.
    assert_eq!(report.mapper_health, mapper_health);
    let health_json = serde_json::to_value(&report).unwrap();
    assert_eq!(
        health_json["mapper_health"][0]["empty_target_fields"],
        json!(["Omschrijving"])
    );

    // Questions heuristic results.
    assert_eq!(report.questions.cancelled_lesson_shown, Some(true));
    assert_eq!(report.questions.test_shown, Some(true));
    assert_eq!(report.questions.letter_grade_shown, Some(true));
    assert_eq!(report.questions.retake_shown, Some(true));
}

#[tokio::test]
async fn probe_restrictions_skip_domains_and_record_restricted_entries() {
    let server = MockServer::start().await;
    install_common_fixtures(
        &server,
        json!({
            "leerlingId": 4242,
            "huiswerkBekijkenAan": false,
            "roosterBekijkenAan": false,
            "cijfersBekijkenAan": false
        }),
    );
    let client = probe_client(&server).await;
    let options = somtoday_core::probe::ProbeOptions {
        now: now(),
        min_interval: Duration::ZERO,
        mapper_health: Vec::new(),
    };
    let report = somtoday_core::probe::run_probe(&client, "4242", options).await;

    assert_eq!(report.requests.len(), 34);
    let restricted_domains = [
        "timetable_week",
        "timetable_legacy",
        "homework_afspraak",
        "homework_dag",
        "homework_week",
        "grades_latest",
        "grade_overview_current",
        "grade_overview_previous",
        "subject_averages",
    ];
    for request in &report.requests {
        if restricted_domains.contains(&request.domain.as_str()) {
            assert_eq!(request.skipped_reason.as_deref(), Some("restricted"));
            assert!(!request.ok);
            assert_eq!(request.status, None);
        }
    }
    assert_eq!(
        report
            .requests
            .iter()
            .filter(|request| request.skipped_reason.as_deref() == Some("restricted"))
            .count(),
        9 + 1 + 12 + 4
    );
    let logged = server.state().requests();
    assert_eq!(logged.len(), 8);
    assert!(!logged
        .iter()
        .any(|request| request.path.contains("afspraak")
            || request.path.contains("studiewijzer")
            || request.path.contains("geldend")
            || request.path.contains("vakkeuzes")));
    assert_eq!(
        report.questions,
        somtoday_core::probe::ProbeQuestions::default()
    );
    assert!(report.metadata.overall_available);
}

#[tokio::test]
async fn probe_403_body_and_404_are_unavailable_but_other_domains_continue() {
    let server = MockServer::start().await;
    install_common_fixtures(&server, allowed_restricties());
    // Account/me unavailable with a 403 body: restrictions unknown, continue.
    server.state().set_fixture(
        "/rest/v1/account/me",
        MockFixture::json(403, json!({"error": "forbidden", "marker": "MARKER_BODY"})),
    );
    // First week of the timetable domain is unavailable: skip rest of domain.
    server.state().set_fixture(
        schedule_week_path(now(), -4),
        MockFixture::json(403, json!({"error": "forbidden"})),
    );
    // Legacy 404 empty body: unavailable, skip only its own domain.
    server
        .state()
        .set_fixture("/rest/v1/afspraken", MockFixture::empty(404));

    let client = probe_client(&server).await;
    let report = somtoday_core::probe::run_probe(
        &client,
        "4242",
        somtoday_core::probe::ProbeOptions {
            now: now(),
            min_interval: Duration::ZERO,
            mapper_health: Vec::new(),
        },
    )
    .await;

    let account = &report.requests[0];
    assert!(!account.ok);
    assert!(!account.available);
    assert_eq!(account.status, Some(403));
    assert_eq!(
        account.error_class.as_deref(),
        Some("api_not_available_http_403")
    );
    // Unknown restrictions => all domains still planned/attempted.
    let first_week = &report.requests[5];
    assert_eq!(first_week.status, Some(403));
    assert!(!first_week.available);
    assert_eq!(
        first_week.path_template,
        "/rest/v1/afspraakitems/{student}/jaar/{iso_year}/week/{iso_week}?additional=docentAfkortingen"
    );
    for request in &report.requests[6..14] {
        assert_eq!(request.domain, "timetable_week");
        assert_eq!(
            request.skipped_reason.as_deref(),
            Some("domain_unavailable")
        );
        assert_eq!(request.status, None);
    }
    let legacy = &report.requests[14];
    assert_eq!(legacy.status, Some(404));
    assert_eq!(
        legacy.error_class.as_deref(),
        Some("api_not_available_http_404")
    );
    // Rest continues: homework, grades, conversations, absence, holidays.
    assert!(report.requests[15].ok);
    assert!(report.requests[27].ok);
    assert!(report.requests[31].ok);
    assert!(report.requests[33].ok);
    let logged = server.state().requests();
    // Account + 1 attempted week + legacy + 12 homework + grades + 2 overview
    // + averages + 3 trailing + 4 initial basics = 1 failed account + student
    // + school_data + school_year + placements = 5, then 1 week, legacy, and
    // all remaining domains.
    assert!(!logged
        .iter()
        .any(|request| request.path == schedule_week_path(now(), -3)));
    assert!(logged
        .iter()
        .any(|request| request.path == "/rest/v1/afspraken"));
    assert!(logged.iter().any(|request| request
        .path
        .contains("studiewijzeritemafspraaktoekenningen")));
    let serialized = serde_json::to_string(&report).unwrap();
    assert!(!serialized.contains("MARKER_BODY"));
    assert!(!serialized.contains("4242"));
    assert!(!serialized.contains("placement-current-uuid"));
}

#[tokio::test]
async fn probe_token_rejection_stops_remaining_and_records_skips() {
    let server = MockServer::start().await;
    install_common_fixtures(&server, allowed_restricties());
    let source = std::sync::Arc::new(somtoday_core::client::StaticTokenSource::with_rotation(
        "not-issued-access",
        "also-not-issued",
        server.base_url(),
    ));
    let client = somtoday_core::client::ApiClient::with_http(http_client(), source);
    let report = somtoday_core::probe::run_probe(
        &client,
        "4242",
        somtoday_core::probe::ProbeOptions {
            now: now(),
            min_interval: Duration::ZERO,
            mapper_health: Vec::new(),
        },
    )
    .await;
    assert_eq!(report.requests.len(), 34);
    let first = &report.requests[0];
    assert!(!first.ok);
    assert_eq!(first.status, Some(401));
    assert_eq!(
        first.error_class.as_deref(),
        Some("token_rejected_http_401")
    );
    for request in &report.requests[1..] {
        assert_eq!(request.skipped_reason.as_deref(), Some("token_rejected"));
        assert_eq!(request.status, None);
    }
    assert!(!report.metadata.overall_available);
    assert_eq!(
        report.metadata.error_class.as_deref(),
        Some("token_rejected_http_401")
    );
    // Client retried once after its single refresh attempt.
    assert_eq!(server.state().requests().len(), 2);
}

#[tokio::test]
async fn probe_previous_placement_missing_and_placements_unavailable_skip_entries() {
    // Missing previous placement only.
    let server = MockServer::start().await;
    install_common_fixtures(&server, allowed_restricties());
    server.state().set_fixture(
        "/rest/v1/plaatsingen",
        MockFixture::json(
            200,
            json!({"items": [{"UUID": "only-current-uuid", "huidig": true}]}),
        ),
    );
    let client = probe_client(&server).await;
    let report = somtoday_core::probe::run_probe(
        &client,
        "4242",
        somtoday_core::probe::ProbeOptions {
            now: now(),
            min_interval: Duration::ZERO,
            mapper_health: Vec::new(),
        },
    )
    .await;
    assert!(report.requests[28].ok);
    assert_eq!(
        report.requests[29].skipped_reason.as_deref(),
        Some("no_previous_placement")
    );
    assert_eq!(report.requests[29].status, None);
    assert!(report.requests[30].ok);
    let logged = server.state().requests();
    let overviews: Vec<_> = logged
        .iter()
        .filter(|request| request.path.contains("cijferoverzicht"))
        .collect();
    assert_eq!(overviews.len(), 1);
    assert_eq!(
        overviews[0].query,
        vec![("plaatsing".to_string(), "only-current-uuid".to_string())]
    );

    // Placements unavailable => both overviews + averages skipped.
    let server = MockServer::start().await;
    install_common_fixtures(&server, allowed_restricties());
    server.state().set_fixture(
        "/rest/v1/plaatsingen",
        MockFixture::json(403, json!({"error": "forbidden"})),
    );
    let client = probe_client(&server).await;
    let report = somtoday_core::probe::run_probe(
        &client,
        "4242",
        somtoday_core::probe::ProbeOptions {
            now: now(),
            min_interval: Duration::ZERO,
            mapper_health: Vec::new(),
        },
    )
    .await;
    assert!(!report.requests[4].ok);
    for request in &report.requests[28..31] {
        assert_eq!(
            request.skipped_reason.as_deref(),
            Some("placements_unavailable")
        );
    }
    assert!(report.requests[31].ok);
    assert!(!server
        .state()
        .requests()
        .iter()
        .any(|request| request.path.contains("cijferoverzicht")
            || request.path.contains("vakgemiddelden")));
}

#[tokio::test]
async fn probe_run_with_login_attaches_safe_trace() {
    let server = MockServer::start().await;
    install_common_fixtures(&server, allowed_restricties());
    let client = probe_client(&server).await;
    let mut trace = somtoday_core::probe::LoginTrace::default();
    trace.finish_success();
    let report = somtoday_core::probe::run_probe_with_login(
        &client,
        "4242",
        somtoday_core::probe::ProbeOptions {
            now: now(),
            min_interval: Duration::ZERO,
            mapper_health: Vec::new(),
        },
        trace,
    )
    .await;
    assert!(report.login.success);
    let parsed: somtoday_core::probe::ProbeReport =
        serde_json::from_str(&serde_json::to_string(&report).unwrap()).unwrap();
    assert_eq!(parsed, report);
}

#[tokio::test]
async fn probe_questions_false_when_observed_without_features() {
    let server = MockServer::start().await;
    install_common_fixtures(&server, allowed_restricties());
    // Schedule/grades endpoints fall back to empty items: observed, no hits.
    let client = probe_client(&server).await;
    let report = somtoday_core::probe::run_probe(
        &client,
        "4242",
        somtoday_core::probe::ProbeOptions {
            now: now(),
            min_interval: Duration::ZERO,
            mapper_health: Vec::new(),
        },
    )
    .await;
    assert_eq!(report.questions.cancelled_lesson_shown, Some(false));
    assert_eq!(report.questions.test_shown, Some(false));
    assert_eq!(report.questions.letter_grade_shown, Some(false));
    assert_eq!(report.questions.retake_shown, Some(false));
}
