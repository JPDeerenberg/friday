//! Stage 5 synthetic-fixture mapper tests.
//!
//! Every fixture under `shared/somtoday-fixtures/` is invented (fictional
//! school/student/teacher values, `.example` e-mail addresses) and is mapped
//! through `somtoday_core::map`. Expected output lives in
//! `shared/somtoday-fixtures/expected/` and is checked for exact pretty-JSON
//! equality (deterministic key order, stable ids, fixed timestamps).
//!
//! To regenerate expected files after an intentional mapper change:
//!   SOMTODAY_UPDATE_FIXTURES=1 cargo test --test map_fixtures
//! Then review the diff and commit the expected JSON. `src/lib/somtoday-map-fixtures.ts`
//! imports those expected JSON files with `satisfies` the `types.ts` target
//! shapes so `pnpm check` fails on any target shape drift.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use somtoday_core::map::*;

fn fixtures_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../shared/somtoday-fixtures")
        .canonicalize()
        .expect("shared/somtoday-fixtures exists")
}

fn read_fixture(root: &Path, name: &str) -> Value {
    let path = root.join(name);
    let text = fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("read fixture {}: {e}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("parse fixture {}: {e}", path.display()))
}

fn check_expected(root: &Path, name: &str, value: &Value) {
    let actual = format!(
        "{}\n",
        serde_json::to_string_pretty(value).expect("pretty json")
    );
    let path = root.join("expected").join(name);
    let update = std::env::var("SOMTODAY_UPDATE_FIXTURES").as_deref() == Ok("1");
    if update {
        fs::create_dir_all(path.parent().unwrap()).expect("expected dir");
        fs::write(&path, &actual).expect("write expected fixture");
        return;
    }
    let expected = fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "missing expected fixture {}: {e}\nRun `SOMTODAY_UPDATE_FIXTURES=1 cargo test --test map_fixtures` from crates/somtoday-core",
            path.display()
        )
    });
    let expected_value: Value = serde_json::from_str(&expected)
        .unwrap_or_else(|e| panic!("parse expected fixture {}: {e}", path.display()));
    if *value != expected_value {
        let expected_actual = format!(
            "{}\n",
            serde_json::to_string_pretty(&expected_value).unwrap_or_default()
        );
        panic!(
            "fixture drift in {}\nRun `SOMTODAY_UPDATE_FIXTURES=1 cargo test --test map_fixtures` and review the diff.\n--- actual ---\n{}\n--- expected ---\n{}",
            path.display(),
            &actual[..actual.len().min(4000)],
            &expected_actual[..expected_actual.len().min(4000)]
        );
    }
}

#[test]
fn synthetic_fixtures_match_expected_mapper_outputs() {
    let root = fixtures_dir();
    let calendar = read_fixture(&root, "calendar.json");
    let absences = read_fixture(&root, "absences.json");
    let grades = read_fixture(&root, "grades.json");
    let grades_exam = read_fixture(&root, "grades_exam.json");
    let averages = read_fixture(&root, "averages.json");
    let homework = read_fixture(&root, "homework.json");
    let messages = read_fixture(&root, "messages.json");
    let placements = read_fixture(&root, "placements.json");
    let schoolyear_current = read_fixture(&root, "schoolyear_current.json");
    let account_me = read_fixture(&root, "account_me.json");
    let student = read_fixture(&root, "student.json");
    let schoolgegevens = read_fixture(&root, "schoolgegevens.json");
    let holidays = read_fixture(&root, "holidays.json");

    let calendar_out = map_calendar_events_with_health(&calendar);
    assert_eq!(calendar_out.health.received, 7);
    assert_eq!(calendar_out.health.mapped, 7);
    assert_eq!(calendar_out.health.dropped, 0);
    assert_eq!(calendar_out.value.as_array().unwrap().len(), 7);
    check_expected(&root, "calendar.json", &calendar_out.value);

    let absences_out = map_absences_with_health(&absences);
    assert_eq!(absences_out.health.received, 9);
    assert_eq!(absences_out.health.mapped, 9);
    assert_eq!(absences_out.health.dropped, 0);
    assert_eq!(absences_out.value.as_array().unwrap().len(), 9);
    check_expected(&root, "absences.json", &absences_out.value);

    let merged_absences = map_calendar_with_absences(&calendar, &absences);
    check_expected(&root, "calendar_with_absences.json", &merged_absences);

    let grades_out = map_grades_with_health(&grades);
    assert_eq!(grades_out.health.received, 7);
    assert_eq!(grades_out.health.mapped, 7);
    assert_eq!(grades_out.health.dropped, 0);
    check_expected(&root, "grades.json", &grades_out.value);

    let recent_out = map_recent_grades(&grades);
    check_expected(&root, "recent_grades.json", &recent_out);

    let exam_out = map_grades_exam_with_health(&grades_exam);
    assert_eq!(exam_out.health.mapped, 2);
    check_expected(&root, "grades_exam.json", &exam_out.value);

    let columns_out = map_grade_columns(&grades);
    check_expected(&root, "grade_columns.json", &columns_out);

    let columns_averages_out = map_grade_columns(&averages);
    check_expected(&root, "grade_columns_averages.json", &columns_averages_out);

    let averages_out = map_averages_with_health(&averages);
    assert_eq!(averages_out.health.received, 3);
    assert_eq!(averages_out.health.mapped, 3);
    check_expected(&root, "averages.json", &averages_out.value);

    let combined = map_grades_with_averages(&grades, &averages);
    assert_eq!(combined.as_array().unwrap().len(), 10);

    let assignments_out = map_assignments_with_health(&homework);
    assert_eq!(assignments_out.health.received, 6);
    assert_eq!(assignments_out.health.mapped, 6);
    assert_eq!(assignments_out.health.dropped, 0);
    check_expected(&root, "assignments.json", &assignments_out.value);

    let homework_calendar_out = map_calendar_with_homework_with_health(&calendar, &homework);
    assert_eq!(homework_calendar_out.value.as_array().unwrap().len(), 12);
    check_expected(
        &root,
        "calendar_with_homework.json",
        &homework_calendar_out.value,
    );

    let messages_out = map_messages_with_health(&messages);
    assert_eq!(messages_out.health.received, 4);
    assert_eq!(messages_out.health.mapped, 3);
    assert_eq!(messages_out.health.dropped, 1);
    check_expected(&root, "messages.json", &messages_out.value);

    let folders_out = map_message_folders_with_health(&messages);
    assert_eq!(folders_out.value.as_array().unwrap().len(), 2);
    check_expected(&root, "message_folders.json", &folders_out.value);

    let first_conversation = &messages["items"][0];
    let detail_out = map_message_detail_with_health(first_conversation);
    assert_eq!(detail_out.health.mapped, 1);
    check_expected(&root, "message_detail.json", &detail_out.value);

    let placements_out = map_placements_with_health(&placements);
    assert_eq!(placements_out.health.received, 2);
    assert_eq!(placements_out.health.mapped, 2);
    check_expected(&root, "placements.json", &placements_out.value);

    let schoolyears_out = map_schoolyears_with_health(&placements, Some(&schoolyear_current));
    assert_eq!(schoolyears_out.value.as_array().unwrap().len(), 2);
    check_expected(&root, "schoolyears.json", &schoolyears_out.value);

    let student_out = map_student_with_health(&student);
    check_expected(&root, "student.json", &student_out.value);

    let school_out = map_school_with_health(&schoolgegevens);
    check_expected(&root, "school.json", &school_out.value);

    let account_out = map_account_with_health(&account_me, Some(&student), Some(&schoolgegevens));
    check_expected(&root, "account.json", &account_out.value);

    let holidays_out = map_holidays_with_health(&holidays);
    check_expected(&root, "holidays.json", &holidays_out.value);

    let health_summary = json!({
        "calendar_events": calendar_out.health,
        "absences": absences_out.health,
        "grades": grades_out.health,
        "grades_exam": exam_out.health,
        "averages": averages_out.health,
        "assignments": assignments_out.health,
        "calendar_with_homework": homework_calendar_out.health,
        "messages": messages_out.health,
        "message_folders": folders_out.health,
        "message_detail": detail_out.health,
        "placements": placements_out.health,
        "schoolyears": schoolyears_out.health,
        "student": student_out.health,
        "account": account_out.health,
    });
    check_expected(&root, "health.json", &health_summary);
}

#[test]
fn malformed_inputs_never_panic() {
    let junk = json!([null, 42, "text", {"unexpected": [1, 2, 3]}]);
    for value in [
        map_calendar_event(&junk),
        map_calendar_events(&junk),
        map_absences(&junk),
        map_grade(&junk),
        map_grades(&junk),
        map_grades_exam(&junk),
        map_recent_grades(&junk),
        map_grade_column(&junk),
        map_grade_columns(&junk),
        map_averages(&junk),
        map_assignments(&junk),
        map_calendar_with_homework(&junk, &junk),
        map_message(&junk),
        map_messages(&junk),
        map_message_detail(&junk),
        map_message_folders(&junk),
        map_placements(&junk),
        map_schoolyears(&junk, Some(&junk)),
        map_student(&junk),
        map_account(&junk, Some(&junk), Some(&junk)),
        map_school(&junk),
        map_holidays(&junk),
    ] {
        assert!(value.is_null() || value.is_array());
    }
}
