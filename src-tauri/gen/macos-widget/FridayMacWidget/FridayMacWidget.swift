// Friday desktop widget for macOS (WidgetKit).
//
// Embedded into the Tauri-built Friday.app at build time by
// scripts/build-mac.sh (copied to Contents/PlugIns/FridayMacWidget.appex
// after `pnpm tauri build`, before the final ad-hoc codesign).
//
// Data source: `snapshot.json` in the shared App Group container
// (group.com.joris.friday), written by the app through the Rust
// `write_widget_snapshot` command (see
// src-tauri/src/commands/widget_snapshot.rs, cfg(target_os = "macos")).
// The privacy invariant lives in the TS snapshot builder: unrevealed grades
// are absent from the file, so this extension simply renders what is there.
// This is the macOS twin of src-tauri/gen/apple/FridayWidget/FridayWidget.swift
// — keep the snapshot model and rendering in sync with the iOS widget.
//
// Refresh: the snapshot file changes under the extension, but WidgetKit only
// reloads timelines on its own policy — entries below schedule the next
// reload ~15 minutes out, and macOS may throttle further. That is the honest
// ad-hoc-account behavior; there is no background tail to wake us sooner.

import Foundation
import SwiftUI
import WidgetKit

// MARK: - Snapshot model (mirrors src/lib/widget-snapshot.ts output)

struct Lesson: Decodable {
    var subject: String?
    var start: String?
    var room: String?
}

struct NamedItem: Decodable {
    var title: String?
    var subject: String?
}

struct PlanBlock: Decodable {
    var title: String?
    var start: String?
}

struct Grade: Decodable {
    var subject: String?
    var value: String?
}

struct Snapshot: Decodable {
    var level: Int?
    var xp: Int?
    var nextLessons: [Lesson]?
    var todayTests: [NamedItem]?
    var homeworkDue: [NamedItem]?
    var todosDue: [NamedItem]?
    var nextPlanBlock: PlanBlock?
    var grades: [Grade]?
}

func loadSnapshot() -> Snapshot? {
    guard
        let container = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: "group.com.joris.friday"
        )
    else { return nil }
    let url = container.appendingPathComponent("snapshot.json")
    guard let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(Snapshot.self, from: data)
}

func timeOf(_ iso: String?) -> String {
    guard let iso = iso else { return "" }
    if let tIndex = iso.firstIndex(of: "T") {
        let after = iso[iso.index(after: tIndex)...]
        return String(after.prefix(5))
    }
    return iso
}

// MARK: - Timeline

struct FridayEntry: TimelineEntry {
    var date: Date
    var snapshot: Snapshot?
}

struct FridayProvider: TimelineProvider {
    func placeholder(in context: Context) -> FridayEntry {
        FridayEntry(date: Date(), snapshot: nil)
    }

    func getSnapshot(in context: Context, completion: @escaping (FridayEntry) -> Void) {
        completion(FridayEntry(date: Date(), snapshot: loadSnapshot()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<FridayEntry>) -> Void) {
        let entry = FridayEntry(date: Date(), snapshot: loadSnapshot())
        let next = Calendar.current.date(byAdding: .minute, value: 15, to: Date()) ?? Date()
        completion(Timeline(entries: [entry], policy: .after(next)))
    }
}

// MARK: - Views

struct FridayWidgetView: View {
    var entry: FridayEntry
    @Environment(\.widgetFamily) var family

    private var lines: [String] {
        guard let snap = entry.snapshot else { return ["Open Friday voor je rooster"] }
        var out: [String] = []
        for lesson in (snap.nextLessons ?? []).prefix(2) {
            let parts = [lesson.subject, timeOf(lesson.start), lesson.room]
                .compactMap { $0 }
                .filter { !$0.isEmpty }
            if !parts.isEmpty { out.append(parts.joined(separator: " · ")) }
        }
        if let test = (snap.todayTests ?? []).first, let s = test.subject, !s.isEmpty {
            out.append("Toets: \(s)")
        }
        for item in (snap.homeworkDue ?? []).prefix(2) {
            if let t = item.title, !t.isEmpty { out.append("Huiswerk: \(t)") }
        }
        for item in (snap.todosDue ?? []).prefix(2) {
            if let t = item.title, !t.isEmpty { out.append("Taken: \(t)") }
        }
        if let block = snap.nextPlanBlock, let t = block.title, !t.isEmpty {
            out.append("Plan: \(t) · \(timeOf(block.start))")
        }
        for grade in (snap.grades ?? []).prefix(2) {
            if let s = grade.subject, let v = grade.value, !s.isEmpty, !v.isEmpty {
                out.append("\(s): \(v)")
            }
        }
        return out.isEmpty ? ["Open Friday voor je rooster"] : out
    }

    private var title: String {
        guard let snap = entry.snapshot, let level = snap.level else { return "Friday" }
        if let xp = snap.xp, xp > 0 {
            return "Friday · Level \(level) · \(xp) XP"
        }
        return "Friday · Level \(level)"
    }

    private var maxLines: Int {
        switch family {
        case .systemLarge: return 9
        case .systemSmall: return 2
        default: return 4
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.headline)
                .lineLimit(1)
            ForEach(Array(lines.prefix(maxLines).enumerated()), id: \.offset) { _, line in
                Text(line)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .widgetURL(URL(string: "friday://"))
    }
}

struct FridayMacWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "FridayMacWidget", provider: FridayProvider()) { entry in
            FridayWidgetView(entry: entry)
        }
        .configurationDisplayName("Friday")
        .description("Volgende les, toetsen, huiswerk en taken")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

@main
struct FridayMacWidgetBundle: WidgetBundle {
    var body: some Widget {
        FridayMacWidget()
    }
}
