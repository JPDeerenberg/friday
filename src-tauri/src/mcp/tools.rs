//! Tool table mirroring `shared/ai-spec/tools.json` (names + packs).
//!
//! Hand-mirrored for this core step: the table lists tool names per pack with
//! their MCP scope(s) and read/write classification. `tools.json` itself is
//! NOT parsed here (unlike `ai/spec.rs`, which renders the AI spec) — a
//! parity check against `tools.json` is a NEXT step before dispatch wiring,
//! so the per-pack counts are pinned by unit test below.

use super::auth::{DenyReason, McpConfig, Scope};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ToolDef {
    pub name: &'static str,
    pub pack: &'static str,
    /// Every scope must be granted (usually one; `get_today_summary` spans
    /// agenda + homework + grades + messages).
    pub scopes: &'static [Scope],
    pub write: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToolDeny {
    UnknownTool,
    MissingScope(Scope),
    WriteNotAllowed,
}

impl From<DenyReason> for ToolDeny {
    fn from(reason: DenyReason) -> Self {
        match reason {
            DenyReason::MissingScope(scope) => ToolDeny::MissingScope(scope),
            DenyReason::WriteNotAllowed => ToolDeny::WriteNotAllowed,
        }
    }
}

const AGENDA: &[Scope] = &[Scope::Agenda];
const HUISWERK: &[Scope] = &[Scope::Huiswerk];
const CIJFERS: &[Scope] = &[Scope::Cijfers];
const BERICHTEN: &[Scope] = &[Scope::Berichten];
const PLAN: &[Scope] = &[Scope::Plan];
const NOTITIES: &[Scope] = &[Scope::Notities];
const TODAY: &[Scope] = &[
    Scope::Agenda,
    Scope::Huiswerk,
    Scope::Cijfers,
    Scope::Berichten,
];

/// All 39 tools from `shared/ai-spec/tools.json`, grouped by pack.
/// The `info` pack has no dedicated scope in the closed scope list, so its
/// read-only tools map to `agenda` for now (see docs/MCP.md limitation);
/// `get_profile_info` being agenda-gated is a known mismatch to revisit
/// before dispatch is wired. `todos`/`xp` scopes have no tools yet.
pub const TOOL_DEFS: &[ToolDef] = &[
    // pack: calendar (agenda)
    ToolDef {
        name: "get_calendar_events",
        pack: "calendar",
        scopes: AGENDA,
        write: false,
    },
    ToolDef {
        name: "get_calendar_event_detail",
        pack: "calendar",
        scopes: AGENDA,
        write: false,
    },
    ToolDef {
        name: "create_calendar_event",
        pack: "calendar",
        scopes: AGENDA,
        write: true,
    },
    // pack: core (multi-scope summary)
    ToolDef {
        name: "get_today_summary",
        pack: "core",
        scopes: TODAY,
        write: false,
    },
    // pack: grades (cijfers)
    ToolDef {
        name: "get_grades",
        pack: "grades",
        scopes: CIJFERS,
        write: false,
    },
    ToolDef {
        name: "get_full_grade_overview",
        pack: "grades",
        scopes: CIJFERS,
        write: false,
    },
    ToolDef {
        name: "get_schoolyears",
        pack: "grades",
        scopes: CIJFERS,
        write: false,
    },
    ToolDef {
        name: "calculate_grade_scenario",
        pack: "grades",
        scopes: CIJFERS,
        write: false,
    },
    // pack: homework (huiswerk)
    ToolDef {
        name: "get_assignments",
        pack: "homework",
        scopes: HUISWERK,
        write: false,
    },
    ToolDef {
        name: "get_assignment_detail",
        pack: "homework",
        scopes: HUISWERK,
        write: false,
    },
    ToolDef {
        name: "list_files",
        pack: "homework",
        scopes: HUISWERK,
        write: false,
    },
    ToolDef {
        name: "read_attachment_text",
        pack: "homework",
        scopes: HUISWERK,
        write: false,
    },
    ToolDef {
        name: "download_file",
        pack: "homework",
        scopes: HUISWERK,
        write: false,
    },
    ToolDef {
        name: "set_homework_duration",
        pack: "homework",
        scopes: HUISWERK,
        write: true,
    },
    // pack: messages (berichten)
    ToolDef {
        name: "get_messages",
        pack: "messages",
        scopes: BERICHTEN,
        write: false,
    },
    ToolDef {
        name: "get_message_content",
        pack: "messages",
        scopes: BERICHTEN,
        write: false,
    },
    ToolDef {
        name: "send_message",
        pack: "messages",
        scopes: BERICHTEN,
        write: true,
    },
    ToolDef {
        name: "mark_messages_read",
        pack: "messages",
        scopes: BERICHTEN,
        write: true,
    },
    // pack: info (mapped to agenda; see table docs)
    ToolDef {
        name: "get_absences",
        pack: "info",
        scopes: AGENDA,
        write: false,
    },
    ToolDef {
        name: "get_studiewijzers",
        pack: "info",
        scopes: AGENDA,
        write: false,
    },
    ToolDef {
        name: "get_activities",
        pack: "info",
        scopes: AGENDA,
        write: false,
    },
    ToolDef {
        name: "get_bronnen",
        pack: "info",
        scopes: AGENDA,
        write: false,
    },
    ToolDef {
        name: "get_leermiddelen",
        pack: "info",
        scopes: AGENDA,
        write: false,
    },
    ToolDef {
        name: "get_profile_info",
        pack: "info",
        scopes: AGENDA,
        write: false,
    },
    // pack: notes (notities)
    ToolDef {
        name: "read_notes",
        pack: "notes",
        scopes: NOTITIES,
        write: false,
    },
    ToolDef {
        name: "append_note",
        pack: "notes",
        scopes: NOTITIES,
        write: true,
    },
    ToolDef {
        name: "edit_note",
        pack: "notes",
        scopes: NOTITIES,
        write: true,
    },
    ToolDef {
        name: "replace_notes",
        pack: "notes",
        scopes: NOTITIES,
        write: true,
    },
    // pack: plan
    ToolDef {
        name: "get_ai_schedule",
        pack: "plan",
        scopes: PLAN,
        write: false,
    },
    ToolDef {
        name: "create_ai_schedule_item",
        pack: "plan",
        scopes: PLAN,
        write: true,
    },
    ToolDef {
        name: "update_ai_schedule_item",
        pack: "plan",
        scopes: PLAN,
        write: true,
    },
    ToolDef {
        name: "complete_ai_schedule_item",
        pack: "plan",
        scopes: PLAN,
        write: true,
    },
    ToolDef {
        name: "dismiss_ai_schedule_item",
        pack: "plan",
        scopes: PLAN,
        write: true,
    },
    ToolDef {
        name: "run_update_ai_schedule",
        pack: "plan",
        scopes: PLAN,
        write: true,
    },
    ToolDef {
        name: "delete_ai_schedule_item",
        pack: "plan",
        scopes: PLAN,
        write: true,
    },
    ToolDef {
        name: "move_ai_schedule_item",
        pack: "plan",
        scopes: PLAN,
        write: true,
    },
    ToolDef {
        name: "get_plan_settings",
        pack: "plan",
        scopes: PLAN,
        write: false,
    },
    ToolDef {
        name: "get_free_slots",
        pack: "plan",
        scopes: PLAN,
        write: false,
    },
    ToolDef {
        name: "undo_last_ai_plan_change",
        pack: "plan",
        scopes: PLAN,
        write: true,
    },
];

pub fn tool_def(name: &str) -> Option<&'static ToolDef> {
    TOOL_DEFS.iter().find(|def| def.name == name)
}

pub fn tools_for_pack(pack: &str) -> Vec<&'static ToolDef> {
    TOOL_DEFS.iter().filter(|def| def.pack == pack).collect()
}

pub fn tool_names_for_pack(pack: &str) -> Vec<&'static str> {
    tools_for_pack(pack).iter().map(|def| def.name).collect()
}

/// Authorize one tool call against scopes + the write flag. Unknown tools
/// are denied (fail-closed).
pub fn authorize_tool(config: &McpConfig, name: &str) -> Result<&'static ToolDef, ToolDeny> {
    let def = tool_def(name).ok_or(ToolDeny::UnknownTool)?;
    config.allows(def.scopes, def.write)?;
    Ok(def)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn pack_count(pack: &str) -> usize {
        tools_for_pack(pack).len()
    }

    #[test]
    fn mirrors_tools_json_pack_counts() {
        // Counts read from shared/ai-spec/tools.json at implementation time.
        assert_eq!(TOOL_DEFS.len(), 39);
        assert_eq!(pack_count("calendar"), 3);
        assert_eq!(pack_count("core"), 1);
        assert_eq!(pack_count("grades"), 4);
        assert_eq!(pack_count("homework"), 6);
        assert_eq!(pack_count("info"), 6);
        assert_eq!(pack_count("messages"), 4);
        assert_eq!(pack_count("notes"), 4);
        assert_eq!(pack_count("plan"), 11);

        let mut seen = HashSet::new();
        for def in TOOL_DEFS {
            assert!(seen.insert(def.name), "duplicate tool {}", def.name);
        }
    }

    #[test]
    fn write_classification() {
        let writes: Vec<&str> = TOOL_DEFS
            .iter()
            .filter(|def| def.write)
            .map(|def| def.name)
            .collect();
        assert!(writes.contains(&"send_message"));
        assert!(writes.contains(&"create_calendar_event"));
        assert!(writes.contains(&"append_note"));
        assert!(writes.contains(&"set_homework_duration"));
        assert!(writes.contains(&"create_ai_schedule_item"));
        assert!(!writes.contains(&"get_grades"));
        assert!(!writes.contains(&"get_today_summary"));
        assert!(!writes.contains(&"download_file"));
    }

    #[test]
    fn authorize_tool_scopes_and_write_default() {
        let read_agenda = McpConfig::read_only("t", &[Scope::Agenda]);
        assert!(authorize_tool(&read_agenda, "get_calendar_events").is_ok());
        assert_eq!(
            authorize_tool(&read_agenda, "create_calendar_event"),
            Err(ToolDeny::WriteNotAllowed)
        );
        assert_eq!(
            authorize_tool(&read_agenda, "get_grades"),
            Err(ToolDeny::MissingScope(Scope::Cijfers))
        );
        // Today summary needs every component scope.
        assert_eq!(
            authorize_tool(&read_agenda, "get_today_summary"),
            Err(ToolDeny::MissingScope(Scope::Huiswerk))
        );
        assert_eq!(
            authorize_tool(&read_agenda, "no_such_tool"),
            Err(ToolDeny::UnknownTool)
        );

        let write_agenda = McpConfig::with_write("t", &[Scope::Agenda]);
        assert!(authorize_tool(&write_agenda, "create_calendar_event").is_ok());
    }
}
