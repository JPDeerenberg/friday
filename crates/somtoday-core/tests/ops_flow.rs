#![cfg(feature = "mock")]

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};
use somtoday_core::client::{ApiClient, StaticTokenSource};
use somtoday_core::map::stable_id;
use somtoday_core::mock::{MockFixture, MockServer};
use somtoday_core::ops::dispatch;

const STUDENT: &str = "4242";

fn fixture(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../shared/somtoday-fixtures")
        .join(name);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("read fixture {}: {error}", path.display()));
    serde_json::from_str(&text)
        .unwrap_or_else(|error| panic!("parse fixture {}: {error}", path.display()))
}

fn http_client() -> reqwest::Client {
    magister_core::tls::new_client()
}

fn ops_client(server: &MockServer) -> (ApiClient, String) {
    let token = server.state().mint_access_token();
    let source = Arc::new(StaticTokenSource::new(token.clone(), server.base_url()));
    (ApiClient::with_http(http_client(), source), token)
}

fn set_json(server: &MockServer, path: &str, body: Value) {
    server
        .state()
        .set_fixture(path, MockFixture::json(200, body));
}

#[tokio::test]
async fn account_maps_student_and_school_and_keeps_best_effort_fallbacks() {
    let server = MockServer::start().await;
    set_json(&server, "/rest/v1/account/me", fixture("account_me.json"));
    set_json(&server, "/rest/v1/leerlingen/4242", fixture("student.json"));
    set_json(
        &server,
        "/rest/v1/leerlingen/verzorger/schoolgegevens",
        fixture("schoolgegevens.json"),
    );
    let (client, _) = ops_client(&server);

    let value = dispatch(&client, STUDENT, "account", &json!({}))
        .await
        .expect("account maps");
    assert_eq!(value["UuId"], "account-uuid-0001");
    assert_eq!(value["Persoon"]["Roepnaam"], "Fien");
    assert_eq!(value["Persoon"]["Achternaam"], "Voorbeeld");
    assert_eq!(value["Groep"][0]["Naam"], "h4b");

    let requests = server.state().requests();
    assert!(requests.iter().all(|r| r.method == "GET"));
    assert!(requests.iter().any(|r| {
        r.path == "/rest/v1/account/me"
            && r.query
                .contains(&("additional".into(), "restricties".into()))
    }));
    assert!(requests.iter().any(|r| {
        r.path == "/rest/v1/leerlingen/4242"
            && r.query.contains(&("additional".into(), "stamgroep".into()))
    }));
    assert!(requests
        .iter()
        .any(|r| r.path == "/rest/v1/leerlingen/verzorger/schoolgegevens"));

    // Student + school unavailable: account still maps from account/me alone.
    server.state().clear_fixtures();
    set_json(&server, "/rest/v1/account/me", fixture("account_me.json"));
    server.state().set_fixture(
        "/rest/v1/leerlingen/4242",
        MockFixture::json(403, json!({"marker": "FORBIDDEN_MARKER"})),
    );
    server.state().set_fixture(
        "/rest/v1/leerlingen/verzorger/schoolgegevens",
        MockFixture::empty(404),
    );
    server.state().clear_requests();
    let fallback = dispatch(&client, STUDENT, "account", &json!({}))
        .await
        .expect("account survives best-effort failures");
    assert_eq!(fallback["UuId"], "account-uuid-0001");
    assert!(fallback["Persoon"].is_object());
    assert!(!fallback.to_string().contains("FORBIDDEN_MARKER"));
}

#[tokio::test]
async fn schoolyears_ids_match_mapper_and_grades_resolves_placement_and_averages() {
    let server = MockServer::start().await;
    set_json(
        &server,
        "/rest/v1/schooljaren/huidig",
        fixture("schoolyear_current.json"),
    );
    set_json(&server, "/rest/v1/plaatsingen", fixture("placements.json"));
    set_json(
        &server,
        "/rest/v1/geldendvoortgangsdossierresultaten/leerling/4242",
        fixture("grades.json"),
    );
    set_json(
        &server,
        "/rest/v1/vakkeuzes/plaatsing/placement-uuid-2026/vakgemiddelden",
        fixture("averages.json"),
    );
    let (client, _) = ops_client(&server);

    let schoolyears = dispatch(&client, STUDENT, "schoolyears", &json!({}))
        .await
        .expect("schoolyears map");
    let rows = schoolyears.as_array().expect("schoolyear array");
    assert_eq!(rows.len(), 2);
    let current_id = stable_id("placement-uuid-2026");
    let current = rows
        .iter()
        .find(|row| row["id"] == json!(current_id))
        .expect("stable placement hash id");
    assert_eq!(current["lesperiode"]["code"], "2026/2027");
    assert_eq!(current["begin"], "2026-08-01");
    assert_eq!(current["einde"], "2027-07-31");

    server.state().clear_requests();
    let grades = dispatch(
        &client,
        STUDENT,
        "grades",
        &json!({"schoolyearId": current_id, "peildatum": "2026-12-16"}),
    )
    .await
    .expect("grades map");
    let grade_rows = grades.as_array().expect("grade array");
    assert!(grade_rows
        .iter()
        .any(|row| row["CijferKolom"]["KolomSoort"] == 2));
    assert!(grade_rows
        .iter()
        .any(|row| row["Vak"]["Omschrijving"] == "Wiskunde B"));
    assert!(grade_rows
        .iter()
        .any(|row| row["CijferStr"] == "7,5" && row["Weging"] == 2.0));

    let requests = server.state().requests();
    assert!(requests.iter().all(|r| r.method == "GET"));
    let results_request = requests
        .iter()
        .find(|r| r.path == "/rest/v1/geldendvoortgangsdossierresultaten/leerling/4242")
        .expect("results GET");
    for kind in [
        "Toetskolom",
        "Deeltoetskolom",
        "Werkstukcijferkolom",
        "Advieskolom",
    ] {
        assert!(results_request
            .query
            .contains(&("type".into(), kind.into())));
    }
    for additional in [
        "vaknaam",
        "resultaatkolom",
        "naamalternatiefniveau",
        "vakuuid",
        "lichtinguuid",
    ] {
        assert!(results_request
            .query
            .contains(&("additional".into(), additional.into())));
    }
    assert!(results_request
        .query
        .contains(&("plaatsing".into(), "placement-uuid-2026".into())));
    assert!(results_request
        .query
        .contains(&("sort".into(), "desc-geldendResultaatCijferInvoer".into())));
    assert_eq!(results_request.range.as_deref(), Some("items=0-99"));
    assert!(requests.iter().any(|r| {
        r.path == "/rest/v1/plaatsingen"
            && r.query.contains(&("leerling".into(), STUDENT.into()))
            && r.query.contains(&("additional".into(), "vestiging".into()))
    }));
    assert!(requests
        .iter()
        .any(|r| r.path == "/rest/v1/vakkeuzes/plaatsing/placement-uuid-2026/vakgemiddelden"));

    // Unknown schoolyear is a safe 404 before fetching grades.
    server.state().clear_requests();
    let missing = dispatch(&client, STUDENT, "grades", &json!({"schoolyearId": 12345}))
        .await
        .expect_err("unknown schoolyear");
    assert_eq!(missing.class(), "not_found");
    assert_eq!(missing.status(), 404);
    assert!(!server
        .state()
        .requests()
        .iter()
        .any(|r| r.path.contains("geldendvoortgangsdossier")));
}

#[tokio::test]
async fn grades_without_averages_still_returns_grades() {
    let server = MockServer::start().await;
    set_json(&server, "/rest/v1/plaatsingen", fixture("placements.json"));
    set_json(
        &server,
        "/rest/v1/geldendvoortgangsdossierresultaten/leerling/4242",
        fixture("grades.json"),
    );
    server.state().set_fixture(
        "/rest/v1/vakkeuzes/plaatsing/placement-uuid-2026/vakgemiddelden",
        MockFixture::json(403, json!({"error": "not available"})),
    );
    let (client, _) = ops_client(&server);
    let id = stable_id("placement-uuid-2026");
    let grades = dispatch(&client, STUDENT, "grades", &json!({"schoolyearId": id}))
        .await
        .expect("grades without averages");
    let rows = grades.as_array().expect("array");
    assert!(!rows.is_empty());
    assert!(!rows.iter().any(|row| row["CijferKolom"]["KolomSoort"] == 2));
}

#[tokio::test]
async fn recent_grades_newest_first_and_capped() {
    let server = MockServer::start().await;
    set_json(
        &server,
        "/rest/v1/geldendvoortgangsdossierresultaten/leerling/4242",
        fixture("grades.json"),
    );
    let (client, _) = ops_client(&server);
    let recent = dispatch(&client, STUDENT, "recent_grades", &json!({"top": 2}))
        .await
        .expect("recent grades");
    let rows = recent.as_array().expect("array");
    assert_eq!(rows.len(), 2);
    let dates: Vec<&str> = rows
        .iter()
        .map(|row| row["DatumIngevoerd"].as_str().unwrap_or(""))
        .collect();
    assert!(dates.iter().all(|date| !date.is_empty()));
    assert!(dates.windows(2).all(|pair| pair[0] >= pair[1]));
    assert_eq!(dates[0], "2026-11-15T10:00:00+01:00");

    let recent_request = server
        .state()
        .requests()
        .into_iter()
        .find(|r| r.path == "/rest/v1/geldendvoortgangsdossierresultaten/leerling/4242")
        .expect("recent grades GET");
    assert!(!recent_request
        .query
        .iter()
        .any(|(key, _)| key == "plaatsing"));

    let zero = dispatch(&client, STUDENT, "recent_grades", &json!({"top": 0}))
        .await
        .expect("zero top");
    assert_eq!(zero, json!([]));
    let bad = dispatch(&client, STUDENT, "recent_grades", &json!({"top": -1}))
        .await
        .expect_err("negative top");
    assert_eq!(bad.class(), "invalid_args");
}

#[tokio::test]
async fn calendar_weeks_homework_absences_and_range_filter() {
    let server = MockServer::start().await;
    set_json(
        &server,
        "/rest/v1/afspraakitems/4242/jaar/2026/week/37",
        fixture("calendar.json"),
    );
    for endpoint in [
        "studiewijzeritemafspraaktoekenningen",
        "studiewijzeritemdagtoekenningen",
        "studiewijzeritemweektoekenningen",
    ] {
        set_json(
            &server,
            &format!("/rest/v1/{endpoint}"),
            fixture("homework.json"),
        );
    }
    set_json(
        &server,
        "/rest/v1/leerlingen/4242/registratieOverzicht",
        fixture("absences.json"),
    );
    let (client, _) = ops_client(&server);

    let calendar = dispatch(
        &client,
        STUDENT,
        "calendar",
        &json!({"start": "2026-09-07", "end": "2026-09-13"}),
    )
    .await
    .expect("calendar maps");
    let events = calendar.as_array().expect("events array");
    assert!(!events.is_empty());

    // Every event lies inside the inclusive requested window.
    for event in events {
        let start = event["Start"].as_str().unwrap_or("");
        let date = &start[..10];
        assert!(
            ("2026-09-07"..="2026-09-13").contains(&date),
            "unexpected event date {date}"
        );
    }

    // Merged homework on the matching Wiskunde B lesson.
    let math = events
        .iter()
        .find(|event| event["Omschrijving"] == "Wiskunde B")
        .expect("math lesson present");
    assert_eq!(math["InfoType"], 1);
    assert!(math["Inhoud"]
        .as_str()
        .unwrap_or("")
        .contains("Maak opgaven 1 t/m 12."));

    // Absence 1209 matches event afspraak-item-0003 by stable id.
    let event_id = stable_id("afspraak-item-0003");
    let with_absence = events
        .iter()
        .find(|event| event["Id"] == json!(event_id))
        .expect("event with absence");
    assert_eq!(
        with_absence["merged_absence"]["Omschrijving"],
        "Afwezig bij topografietoets"
    );

    // Events outside the range (Nov 7) and dateless events are filtered out.
    assert!(!events.iter().any(|event| event["Omschrijving"] == "Frans"));
    let dateless_id = stable_id("afspraak-item-0006");
    assert!(!events.iter().any(|event| event["Id"] == json!(dateless_id)));

    let requests = server.state().requests();
    assert!(requests.iter().all(|r| r.method == "GET"));
    assert!(requests.iter().any(|r| {
        r.path == "/rest/v1/afspraakitems/4242/jaar/2026/week/37"
            && r.query
                .contains(&("additional".into(), "docentAfkortingen".into()))
    }));
    let hw = requests
        .iter()
        .find(|r| r.path == "/rest/v1/studiewijzeritemafspraaktoekenningen")
        .expect("homework request");
    assert!(hw.query.contains(&("jaarWeek".into(), "2026~37".into())));
    assert!(hw.query.contains(&(
        "geenDifferentiatieOfGedifferentieerdVoorLeerling".into(),
        STUDENT.into()
    )));
    for additional in [
        "leerlingen",
        "swigemaaktVinkjes",
        "lesgroep",
        "leerlingenMetInleveringStatus",
        "leerlingProjectgroep",
        "studiewijzerId",
    ] {
        assert!(hw.query.contains(&("additional".into(), additional.into())));
    }
    let week_hw = requests
        .iter()
        .find(|r| r.path == "/rest/v1/studiewijzeritemweektoekenningen")
        .expect("week homework request");
    assert!(week_hw.query.contains(&("weeknummer".into(), "37".into())));
    assert!(requests.iter().any(|r| {
        r.path == "/rest/v1/leerlingen/4242/registratieOverzicht"
            && r.query.contains(&("periode".into(), "SCHOOLJAAR".into()))
    }));

    // Invalid range/missing dates fail before network.
    server.state().clear_requests();
    let missing = dispatch(&client, STUDENT, "calendar", &json!({}))
        .await
        .expect_err("missing dates");
    assert_eq!(missing.status(), 400);
    assert!(server.state().requests().is_empty());
    let bad = dispatch(
        &client,
        STUDENT,
        "calendar",
        &json!({"start": "2026-09-13", "end": "2026-09-07"}),
    )
    .await
    .expect_err("reversed dates");
    assert_eq!(bad.class(), "invalid_args");
}

#[tokio::test]
async fn calendar_handles_year_boundary_weeks_and_absences_unavailable() {
    let server = MockServer::start().await;
    let state = server.state();
    state.set_fixture(
        "/rest/v1/leerlingen/4242/registratieOverzicht",
        MockFixture::json(403, json!({"error": "disabled"})),
    );
    state.set_fallback_fixture(Some(
        MockFixture::json(200, json!({"items": []})).with_header("Content-Range", "items 0-0/0"),
    ));
    let (client, _) = ops_client(&server);
    // 2026-12-28 (Mon) .. 2027-01-03 (Sun): ISO 2026-W53.
    let calendar = dispatch(
        &client,
        STUDENT,
        "calendar",
        &json!({"start": "2026-12-28", "end": "2027-01-03"}),
    )
    .await
    .expect("calendar without absences");
    assert_eq!(calendar, json!([]));
    let requests = server.state().requests();
    assert!(requests
        .iter()
        .any(|r| r.path == "/rest/v1/afspraakitems/4242/jaar/2026/week/53"));
    assert!(requests.iter().all(|r| r.method == "GET"));
}

#[tokio::test]
async fn absences_maps_and_filters_overlapping_range() {
    let server = MockServer::start().await;
    set_json(
        &server,
        "/rest/v1/leerlingen/4242/registratieOverzicht",
        fixture("absences.json"),
    );
    let (client, _) = ops_client(&server);
    let all = dispatch(&client, STUDENT, "absences", &json!({}))
        .await
        .expect("absences");
    let all_rows = all.as_array().expect("array");
    assert!(all_rows.len() >= 7);

    server.state().clear_requests();
    let filtered = dispatch(
        &client,
        STUDENT,
        "absences",
        &json!({"van": "2026-11-04", "tot": "2026-11-05"}),
    )
    .await
    .expect("filtered absences");
    let rows = filtered.as_array().expect("array");
    assert!(!rows.is_empty());
    for row in rows {
        let start = row["Start"].as_str().unwrap_or("");
        assert!(("2026-11-04"..="2026-11-05").contains(&&start[..10]));
    }
    assert!(rows
        .iter()
        .any(|row| row["Omschrijving"] == "Uit de klas gestuurd"));
    assert!(server.state().requests().iter().all(|r| {
        r.method == "GET"
            && r.path == "/rest/v1/leerlingen/4242/registratieOverzicht"
            && r.query.contains(&("periode".into(), "SCHOOLJAAR".into()))
    }));

    let bad = dispatch(&client, STUDENT, "absences", &json!({"van": "04-11-2026"}))
        .await
        .expect_err("bad date");
    assert_eq!(bad.class(), "invalid_args");
}

#[tokio::test]
async fn message_folders_messages_filters_pagination_and_detail() {
    let server = MockServer::start().await;
    set_json(
        &server,
        "/rest/v1/boodschappen/conversaties",
        fixture("messages.json"),
    );
    let (client, _) = ops_client(&server);

    let folders = dispatch(&client, STUDENT, "message_folders", &json!({}))
        .await
        .expect("folders");
    let folder_rows = folders.as_array().expect("folders array");
    assert_eq!(folder_rows.len(), 2);
    assert_eq!(folder_rows[0]["id"], 1);
    assert_eq!(folder_rows[0]["naam"], "Postvak IN");
    assert_eq!(folder_rows[0]["aantalOngelezen"], 1);
    assert_eq!(
        folder_rows[0]["links"]["berichten"]["href"],
        "somtoday:berichten/1"
    );
    assert_eq!(folder_rows[1]["id"], 2);
    assert_eq!(folder_rows[1]["naam"], "Verzonden");
    assert_eq!(
        folder_rows[1]["links"]["berichten"]["href"],
        "somtoday:berichten/2"
    );

    let inbox = dispatch(&client, STUDENT, "messages", &json!({}))
        .await
        .expect("inbox messages");
    let inbox_rows = inbox.as_array().expect("array");
    assert_eq!(inbox_rows.len(), 2);
    assert!(inbox_rows.iter().all(|row| row["mapId"] == 1));
    assert_eq!(inbox_rows[0]["id"], 1);
    assert_eq!(inbox_rows[0]["onderwerp"], "Ouderavond");
    assert!(!inbox.to_string().contains("alert("));
    assert!(!inbox.to_string().contains("script"));

    let sent = dispatch(
        &client,
        STUDENT,
        "messages",
        &json!({"link": "somtoday:berichten/2"}),
    )
    .await
    .expect("sent via link");
    let sent_rows = sent.as_array().expect("array");
    assert_eq!(sent_rows.len(), 1);
    assert_eq!(sent_rows[0]["id"], 77);
    assert_eq!(sent_rows[0]["mapId"], 2);

    let sent_map = dispatch(
        &client,
        STUDENT,
        "messages",
        &json!({"link": "berichten/mappen/2/berichten"}),
    )
    .await
    .expect("sent via map link");
    assert_eq!(sent_map.as_array().unwrap().len(), 1);

    let search_subject = dispatch(
        &client,
        STUDENT,
        "messages",
        &json!({"folderId": "1", "query": "OUDERAVOND"}),
    )
    .await
    .expect("search subject");
    assert_eq!(search_subject.as_array().unwrap().len(), 1);
    assert_eq!(search_subject[0]["id"], 1);

    let search_sender = dispatch(&client, STUDENT, "messages", &json!({"query": "mentor"}))
        .await
        .expect("search sender");
    assert_eq!(search_sender.as_array().unwrap().len(), 1);
    let search_recipient = dispatch(&client, STUDENT, "messages", &json!({"query": "fien"}))
        .await
        .expect("search recipient");
    assert_eq!(search_recipient.as_array().unwrap().len(), 1);
    let search_content = dispatch(
        &client,
        STUDENT,
        "messages",
        &json!({"folderId": 2, "query": "dank u wel"}),
    )
    .await
    .expect("search content");
    assert_eq!(search_content.as_array().unwrap().len(), 1);

    let page = dispatch(
        &client,
        STUDENT,
        "messages",
        &json!({"folderId": 1, "top": 1, "skip": 1}),
    )
    .await
    .expect("pagination");
    assert_eq!(page.as_array().unwrap().len(), 1);
    assert_eq!(page[0]["id"], 88);

    let detail_self = dispatch(
        &client,
        STUDENT,
        "message",
        &json!({"selfLink": "berichten/berichten/1"}),
    )
    .await
    .expect("detail by self link");
    assert_eq!(detail_self["id"], 1);
    assert_eq!(detail_self["onderwerp"], "Ouderavond");
    assert_eq!(
        detail_self["links"]["self"]["href"],
        "berichten/berichten/1"
    );

    let detail_id = dispatch(&client, STUDENT, "message", &json!({"id": 77}))
        .await
        .expect("detail by id");
    assert_eq!(detail_id["id"], 77);
    assert_eq!(detail_id["mapId"], 2);

    let missing = dispatch(
        &client,
        STUDENT,
        "message",
        &json!({"selfLink": "berichten/berichten/9999"}),
    )
    .await
    .expect_err("missing message");
    assert_eq!(missing.class(), "not_found");
    assert_eq!(missing.status(), 404);

    // Read-only guarantee: only GETs to the conversations endpoint, never a
    // mark-as-read/write endpoint.
    let requests = server.state().requests();
    assert!(!requests.is_empty());
    assert!(requests.iter().all(|r| r.method == "GET"));
    assert!(requests
        .iter()
        .all(|r| r.path == "/rest/v1/boodschappen/conversaties"));
    assert_eq!(
        requests[0].query,
        vec![
            (
                "additional".to_string(),
                "verzondenDoorGebruiker".to_string()
            ),
            (
                "additional".to_string(),
                "verzenderCorrespondent".to_string()
            ),
            (
                "additional".to_string(),
                "ontvangerCorrespondenten".to_string()
            ),
            (
                "additional".to_string(),
                "aantalExtraOntvangers".to_string()
            ),
            ("additional".to_string(), "actiefVoorGebruiker".to_string()),
            ("alle".to_string(), "true".to_string()),
        ]
    );
}

#[tokio::test]
async fn message_folders_best_effort_when_unavailable() {
    let server = MockServer::start().await;
    server.state().set_fixture(
        "/rest/v1/boodschappen/conversaties",
        MockFixture::json(403, json!({"error": "disabled"})),
    );
    let (client, _) = ops_client(&server);
    let folders = dispatch(&client, STUDENT, "message_folders", &json!({}))
        .await
        .expect("folders fallback");
    let rows = folders.as_array().expect("array");
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["aantalOngelezen"], 0);
}

#[tokio::test]
async fn unknown_op_invalid_args_and_error_mapping_are_secret_free() {
    let server = MockServer::start().await;
    let (client, token) = ops_client(&server);

    let unsupported = dispatch(&client, STUDENT, "delete_everything", &json!({}))
        .await
        .expect_err("unsupported op");
    assert_eq!(unsupported.class(), "unsupported_op");
    assert_eq!(unsupported.status(), 400);
    assert!(server.state().requests().is_empty());

    let invalid = dispatch(&client, STUDENT, "account", &json!("not-an-object"))
        .await
        .expect_err("invalid args");
    assert_eq!(invalid.class(), "invalid_args");
    assert_eq!(invalid.status(), 400);
    assert!(server.state().requests().is_empty());

    let bad_student = dispatch(&client, "../4242", "account", &json!({}))
        .await
        .expect_err("invalid student");
    assert_eq!(bad_student.status(), 400);
    assert!(server.state().requests().is_empty());

    // 403 with a body = not available, classified 403, body never leaks.
    server.state().set_fixture(
        "/rest/v1/account/me",
        MockFixture::json(403, json!({"error": "MARKER_FORBIDDEN_BODY"})),
    );
    let unavailable = dispatch(&client, STUDENT, "account", &json!({}))
        .await
        .expect_err("not available");
    assert_eq!(unavailable.class(), "not_available");
    assert_eq!(unavailable.status(), 403);
    let debug = format!("{unavailable:?} {unavailable}");
    assert!(!debug.contains("MARKER_FORBIDDEN_BODY"));
    assert!(!debug.contains(&token));

    // 404 = not available with 404 status.
    server
        .state()
        .set_fixture("/rest/v1/account/me", MockFixture::empty(404));
    let missing = dispatch(&client, STUDENT, "account", &json!({}))
        .await
        .expect_err("404");
    assert_eq!(missing.class(), "not_available");
    assert_eq!(missing.status(), 404);

    // 401 after one refresh retry = token rejected, safe 401.
    server.state().set_fixture(
        "/rest/v1/account/me",
        MockFixture::text(401, "MARKER_UNAUTHORIZED_BODY"),
    );
    server.state().clear_requests();
    let rejected = dispatch(&client, STUDENT, "account", &json!({}))
        .await
        .expect_err("token rejected");
    assert_eq!(rejected.class(), "token_rejected");
    assert_eq!(rejected.status(), 401);
    let rendered = format!("{rejected:?} {rejected}");
    assert!(!rendered.contains("MARKER_UNAUTHORIZED_BODY"));
    assert!(!rendered.contains(&token));
    // Initial request + one retry after refresh, nothing more.
    assert_eq!(server.state().requests().len(), 2);

    // 500 = transient 502 after bounded retries, safe.
    server.state().set_fixture(
        "/rest/v1/account/me",
        MockFixture::json(500, json!({"x": "MARKER_500"})),
    );
    server.state().clear_requests();
    let transient = dispatch(&client, STUDENT, "account", &json!({}))
        .await
        .expect_err("transient");
    assert_eq!(transient.class(), "transient");
    assert_eq!(transient.status(), 502);
    assert_eq!(transient.reason(), "upstream_server_error");
    assert_eq!(transient.upstream_status(), Some(500));
    assert_eq!(
        transient.diagnostic(),
        "class=transient reason=upstream_server_error upstream=500"
    );
    assert_eq!(server.state().requests().len(), 3);
    assert!(!format!("{transient:?} {transient}").contains("MARKER_500"));
}
