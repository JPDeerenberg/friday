use super::bronnen::Bron;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Studiewijzer {
    #[serde(rename = "Id")]
    pub id: i64,
    #[serde(rename = "Van", default)]
    pub van: String,
    #[serde(rename = "TotEnMet", default)]
    pub tot_en_met: String,
    #[serde(rename = "Titel")]
    pub titel: String,
    // List items have no IsZichtbaar (only detail endpoints do); default so
    // a missing field doesn't fail parsing of the whole list.
    #[serde(rename = "IsZichtbaar", default)]
    pub is_zichtbaar: bool,
    #[serde(rename = "InLeerlingArchief", default)]
    pub in_leerling_archief: bool,
    #[serde(rename = "Links", default)]
    pub links: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StudiewijzerOnderdeel {
    #[serde(rename = "Id")]
    pub id: i64,
    #[serde(rename = "Titel")]
    pub titel: String,
    #[serde(rename = "Omschrijving")]
    pub omschrijving: Option<String>,
    #[serde(rename = "Van")]
    pub van: Option<String>,
    #[serde(rename = "TotEnMet")]
    pub tot_en_met: Option<String>,
    #[serde(rename = "IsZichtbaar", default)]
    pub is_zichtbaar: bool,
    #[serde(rename = "Kleur", default)]
    pub kleur: i32,
    #[serde(rename = "Volgnummer", default)]
    pub volgnummer: i32,
    #[serde(rename = "Links", default)]
    pub links: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StudiewijzerDetail {
    #[serde(rename = "Id")]
    pub id: i64,
    #[serde(rename = "Titel")]
    pub titel: String,
    #[serde(rename = "Omschrijving")]
    pub omschrijving: Option<String>,
    #[serde(rename = "Onderdelen")]
    pub onderdelen: StudiewijzerOnderdelenResponse,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StudiewijzerOnderdeelDetail {
    #[serde(rename = "Id")]
    pub id: i64,
    #[serde(rename = "Titel")]
    pub titel: String,
    #[serde(rename = "Omschrijving")]
    pub omschrijving: Option<String>,
    #[serde(rename = "Bronnen")]
    pub bronnen: Vec<Bron>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StudiewijzersResponse {
    #[serde(rename = "Items", alias = "items")]
    pub items: Vec<Studiewijzer>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StudiewijzerOnderdelenResponse {
    #[serde(rename = "Items", alias = "items")]
    pub items: Vec<StudiewijzerOnderdeel>,
}

#[cfg(test)]
mod tests {
    use super::*;

    // Real list payload shape (captured from Magister): items carry Id, Links,
    // Van, TotEnMet, VakCodes, Titel, InLeerlingArchief — notably NO
    // IsZichtbaar (that field only exists on the detail endpoints).
    #[test]
    fn parses_list_payload_without_is_zichtbaar() {
        let json = r#"{
            "Items": [{
                "Id": 20639,
                "Links": [{"Rel": "Self", "Href": "/api/leerlingen/1/studiewijzers/20639"}],
                "Van": "2026-08-20T22:00:00.0000000Z",
                "TotEnMet": "2027-07-30T22:00:00.0000000Z",
                "VakCodes": ["eco"],
                "Titel": "Economie",
                "InLeerlingArchief": false
            }],
            "TotalCount": 1,
            "Links": []
        }"#;
        let parsed: StudiewijzersResponse = serde_json::from_str(json).unwrap();
        assert_eq!(parsed.items.len(), 1);
        assert_eq!(parsed.items[0].titel, "Economie");
        assert_eq!(parsed.items[0].id, 20639);
    }
}
