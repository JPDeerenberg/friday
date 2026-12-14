use serde::{Deserialize, Deserializer, Serialize};

/// Flexible numeric-id deserializer: accepts a JSON number or a numeric
/// string, and maps null/missing/other shapes to 0. The `cijfers/laatste`
/// endpoint omits `CijferId` on some items (live: "missing field CijferId"
/// killed the whole recent-grades call, including grade notifications);
/// a 0 id degrades to "unknown identity" instead of failing the batch.
fn de_id_or_default<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(match value {
        Some(serde_json::Value::Number(n)) => n.as_i64().unwrap_or(0),
        Some(serde_json::Value::String(s)) => s.trim().parse::<i64>().unwrap_or(0),
        _ => 0,
    })
}

/// Grade from the Magister API.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Grade {
    #[serde(
        rename = "CijferId",
        alias = "cijferId",
        default,
        deserialize_with = "de_id_or_default"
    )]
    pub id: i64,
    #[serde(rename = "CijferStr")]
    pub cijfer_str: Option<String>,
    #[serde(rename = "IsVoldoende", default)]
    pub is_voldoende: bool,
    #[serde(rename = "IngevoerdDoor")]
    pub ingevoerd_door: Option<String>,
    #[serde(rename = "DatumIngevoerd")]
    pub datum_ingevoerd: Option<String>,
    #[serde(rename = "Weging")]
    pub weging: Option<f64>,
    #[serde(rename = "Inhalen", default)]
    pub inhalen: bool,
    #[serde(rename = "Vrijstelling", default)]
    pub vrijstelling: bool,
    #[serde(rename = "TeltMee", default)]
    pub telt_mee: bool,
    #[serde(rename = "CijferKolom", default)]
    pub cijfer_kolom: CijferKolom,
    #[serde(rename = "CijferKolomIdEloOpdracht")]
    pub cijfer_kolom_id_elo_opdracht: Option<i64>,
    #[serde(rename = "Docent")]
    pub docent: Option<String>,
    #[serde(rename = "VakOntheffing", default)]
    pub vak_ontheffing: bool,
    #[serde(rename = "VakVrijstelling", default)]
    pub vak_vrijstelling: bool,
    #[serde(rename = "CijferPeriode")]
    pub cijfer_periode: Option<GradePeriod>,
    #[serde(rename = "Vak")]
    pub vak: Option<GradeSubject>,

    // Extra info filled later (from extracijferkolominfo endpoint)
    #[serde(skip_deserializing, default)]
    pub description: Option<String>,
    #[serde(skip_deserializing, default)]
    pub test_date: Option<String>,
    #[serde(skip_deserializing, default)]
    pub extra_weight: Option<f64>,
}

impl Grade {
    #[allow(dead_code)]
    /// Parse the grade string to a numeric value.
    pub fn numeric_grade(&self) -> Option<f64> {
        self.cijfer_str
            .as_ref()
            .and_then(|s| s.replace(',', ".").parse::<f64>().ok())
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct CijferKolom {
    #[serde(rename = "Id")]
    pub id: i64,
    #[serde(rename = "KolomNaam")]
    pub kolom_naam: Option<String>,
    #[serde(rename = "KolomNummer")]
    pub kolom_nummer: Option<String>,
    #[serde(rename = "KolomVolgNummer")]
    pub kolom_volg_nummer: Option<String>,
    #[serde(rename = "KolomKop")]
    pub kolom_kop: Option<String>,
    #[serde(rename = "KolomOmschrijving")]
    pub kolom_omschrijving: Option<String>,
    #[serde(rename = "KolomSoort")]
    pub kolom_soort: i32, // 1 = grade, 2 = average
    #[serde(rename = "IsHerkansingKolom")]
    pub is_herkansing_kolom: bool,
    #[serde(rename = "IsDocentKolom")]
    pub is_docent_kolom: bool,
    #[serde(rename = "HeeftOnderliggendeKolommen")]
    pub heeft_onderliggende_kolommen: bool,
    #[serde(rename = "IsPTAKolom")]
    pub is_pta_kolom: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct GradePeriod {
    #[serde(rename = "Id")]
    pub id: i64,
    #[serde(rename = "Naam")]
    pub naam: String,
    #[serde(rename = "VolgNummer")]
    pub volg_nummer: i32,
    #[serde(rename = "Start")]
    pub start: Option<String>,
    #[serde(rename = "Einde")]
    pub einde: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct GradeSubject {
    #[serde(rename = "Id")]
    pub id: i64,
    #[serde(rename = "Afkorting")]
    pub afkorting: String,
    #[serde(rename = "Omschrijving")]
    pub omschrijving: String,
    #[serde(rename = "Volgnr")]
    pub volgnr: i32,
}

/// Wrapper for the grades response
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GradesResponse {
    #[serde(rename = "Items", alias = "items")]
    pub items: Vec<Grade>,
}

/// Extra grade column info response
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GradeExtraInfo {
    #[serde(rename = "Weging")]
    pub weging: Option<f64>,
    #[serde(rename = "WerkInformatieOmschrijving")]
    pub werk_informatie_omschrijving: Option<String>,
    #[serde(rename = "KolomOmschrijving")]
    pub kolom_omschrijving: Option<String>,
    #[serde(rename = "WerkinformatieDatumIngevoerd")]
    pub werk_informatie_datum_ingevoerd: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::Grade;

    fn parse(json: &str) -> Grade {
        serde_json::from_str(json).expect("grade payload must parse")
    }

    #[test]
    fn parses_full_payload_with_numeric_id() {
        let g = parse(
            r#"{"CijferId":123,"CijferStr":"7,5","IsVoldoende":true,"CijferKolom":{"Id":9,"KolomSoort":1}}"#,
        );
        assert_eq!(g.id, 123);
        assert_eq!(g.cijfer_str.as_deref(), Some("7,5"));
        assert!(g.is_voldoende);
        assert_eq!(g.cijfer_kolom.id, 9);
    }

    #[test]
    fn tolerates_missing_cijfer_id_and_sparse_latest_shape() {
        let g = parse(r#"{"CijferStr":"8,0","DatumIngevoerd":"2026-12-01"}"#);
        assert_eq!(g.id, 0);
        assert_eq!(g.cijfer_str.as_deref(), Some("8,0"));
        assert!(!g.is_voldoende);
        assert_eq!(g.cijfer_kolom.id, 0);
    }

    #[test]
    fn accepts_string_and_camelcase_ids() {
        let g = parse(r#"{"CijferId":"456","CijferStr":"6,0"}"#);
        assert_eq!(g.id, 456);
        let g = parse(r#"{"cijferId":789,"CijferStr":"6,0"}"#);
        assert_eq!(g.id, 789);
        let g = parse(r#"{"CijferId":null,"CijferStr":"6,0"}"#);
        assert_eq!(g.id, 0);
    }
}
