//! Hidden-grade egress filter.
//!
//! Stricter than the in-app reveal UI (`src/lib/grade-reveal.ts`): for MCP
//! egress a grade is kept ONLY when its id is in the caller-supplied
//! revealed/opened set. Unrevealed grades are removed outright — never
//! replaced by a placeholder that still carries the value, subject, or id.
//! Averages are dropped too (they are derived from possibly-hidden grades).
//! Grades without a parseable id are dropped (fail-closed). The opened set
//! itself is TS-owned (`localStorage`); this module only consumes it.

use crate::models::grades::Grade;
use serde_json::Value;
use std::collections::HashSet;

pub fn grade_is_revealed(grade: &Grade, revealed_opened_ids: &HashSet<i64>) -> bool {
    revealed_opened_ids.contains(&grade.id)
}

/// Keep only revealed grades (cloned). Order is preserved.
pub fn filter_hidden_grades(grades: &[Grade], revealed_opened_ids: &HashSet<i64>) -> Vec<Grade> {
    grades
        .iter()
        .filter(|grade| grade_is_revealed(grade, revealed_opened_ids))
        .cloned()
        .collect()
}

fn json_grade_id(value: &Value) -> Option<i64> {
    for key in ["CijferId", "cijfer_id", "CijferID", "id"] {
        let Some(field) = value.get(key) else {
            continue;
        };
        if let Some(id) = field.as_i64() {
            return Some(id);
        }
        if let Some(id) = field.as_str().and_then(|s| s.trim().parse::<i64>().ok()) {
            return Some(id);
        }
    }
    None
}

/// JSON twin of [`filter_hidden_grades`] for values (e.g. Tier-B shaped
/// payloads) whose grade id lives under `CijferId`/`id`. Entries without a
/// parseable id are dropped.
pub fn filter_hidden_grades_json(
    values: &[Value],
    revealed_opened_ids: &HashSet<i64>,
) -> Vec<Value> {
    values
        .iter()
        .filter(|value| json_grade_id(value).is_some_and(|id| revealed_opened_ids.contains(&id)))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::grades::CijferKolom;
    use serde_json::json;

    fn kolom(soort: i32) -> CijferKolom {
        CijferKolom {
            id: 1,
            kolom_naam: Some("Toets".into()),
            kolom_nummer: None,
            kolom_volg_nummer: None,
            kolom_kop: None,
            kolom_omschrijving: None,
            kolom_soort: soort,
            is_herkansing_kolom: false,
            is_docent_kolom: false,
            heeft_onderliggende_kolommen: false,
            is_pta_kolom: false,
        }
    }

    fn grade(id: i64, cijfer_str: &str, soort: i32) -> Grade {
        Grade {
            id,
            cijfer_str: Some(cijfer_str.into()),
            is_voldoende: true,
            ingevoerd_door: None,
            datum_ingevoerd: Some("2026-09-01".into()),
            weging: Some(1.0),
            inhalen: false,
            vrijstelling: false,
            telt_mee: true,
            cijfer_kolom: kolom(soort),
            cijfer_kolom_id_elo_opdracht: None,
            docent: None,
            vak_ontheffing: false,
            vak_vrijstelling: false,
            cijfer_periode: None,
            vak: None,
            description: None,
            test_date: None,
            extra_weight: None,
        }
    }

    #[test]
    fn unrevealed_grade_value_absent_from_serialized_output() {
        // Regression: sentinel values that must never reach the wire.
        let grades = vec![
            grade(101, "6.1", 1),
            grade(424242, "9.3", 1),
            grade(303, "7.4", 2), // average column: also dropped unless revealed
        ];
        let revealed: HashSet<i64> = [101].into_iter().collect();
        let kept = filter_hidden_grades(&grades, &revealed);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].id, 101);

        let serialized = serde_json::to_string(&kept).unwrap();
        assert!(serialized.contains("6.1"));
        assert!(
            !serialized.contains("9.3"),
            "unrevealed value leaked: {serialized}"
        );
        assert!(
            !serialized.contains("424242"),
            "unrevealed id leaked: {serialized}"
        );
        assert!(!serialized.contains("7.4"), "average leaked: {serialized}");
    }

    #[test]
    fn empty_revealed_set_drops_everything() {
        let grades = vec![grade(1, "8.0", 1), grade(2, "5.5", 2)];
        assert!(filter_hidden_grades(&grades, &HashSet::new()).is_empty());
    }

    #[test]
    fn json_variant_drops_unrevealed_and_idless() {
        let values = vec![
            json!({"CijferId": 11, "CijferStr": "6.1"}),
            json!({"id": 22, "CijferStr": "9.3"}),
            json!({"CijferStr": "5.0"}),
            json!({"id": "33", "CijferStr": "7.0"}),
        ];
        let revealed: HashSet<i64> = [11, 33].into_iter().collect();
        let kept = filter_hidden_grades_json(&values, &revealed);
        assert_eq!(kept.len(), 2);
        let serialized = serde_json::to_string(&kept).unwrap();
        assert!(serialized.contains("6.1") && serialized.contains("7.0"));
        assert!(!serialized.contains("9.3"));
        assert!(!serialized.contains("5.0"));
    }
}
