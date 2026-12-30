package com.joris.friday

/** One calendar event relevant to DND scheduling. Pure data, JVM-testable. */
data class DndEvent(
    val startMs: Long,
    val endMs: Long,
    val cancelled: Boolean = false,
    val hasLessonHour: Boolean = false,
    val allDay: Boolean = false,
    val fridaySync: Boolean = false,
)

data class DndBlock(val startMs: Long, val endMs: Long)

/**
 * Pure DND schedule maths (Phase 3.1). No Android or JSON types so it can be
 * unit-tested on the JVM.
 *
 * Lead time shifts the start of a block earlier. Gaps of max(5, lead) minutes
 * or less between lessons stay one block so DND doesn't flap between classes.
 */
object DndSchedule {
    const val MIN_GAP_MINUTES = 5
    const val MINUTE_MS = 60_000L

    fun computeSchedule(
        events: List<DndEvent>,
        nowMs: Long,
        leadMinutes: Int,
        includeOtherEvents: Boolean = false,
    ): List<DndBlock> {
        val lead = leadMinutes.coerceIn(0, 60)
        val gapMs = maxOf(MIN_GAP_MINUTES, lead).toLong() * MINUTE_MS
        val intervals = events
            .filter { e ->
                !e.cancelled &&
                    !e.fridaySync &&
                    !e.allDay &&
                    e.endMs > e.startMs &&
                    (e.hasLessonHour || includeOtherEvents)
            }
            .map { it.startMs to it.endMs }
            .sortedBy { it.first }
        if (intervals.isEmpty()) return emptyList()

        val merged = mutableListOf<DndBlock>()
        var curStart = intervals[0].first
        var curEnd = intervals[0].second
        for (i in 1 until intervals.size) {
            val (nextStart, nextEnd) = intervals[i]
            if (nextStart <= curEnd + gapMs) {
                curEnd = maxOf(curEnd, nextEnd)
            } else {
                merged.add(DndBlock(curStart, curEnd))
                curStart = nextStart
                curEnd = nextEnd
            }
        }
        merged.add(DndBlock(curStart, curEnd))

        val shift = lead.toLong() * MINUTE_MS
        // Merge from all events first (so a sync in a short gap keeps the
        // combined block active), then drop blocks that already ended.
        return merged
            .map { DndBlock(it.startMs - shift, it.endMs) }
            .filter { it.endMs > nowMs }
    }

    /** True when `nowMs` is inside a block (start inclusive, end exclusive). */
    fun isActive(blocks: List<DndBlock>, nowMs: Long): Boolean =
        blocks.any { nowMs >= it.startMs && nowMs < it.endMs }

    /** Active block containing `nowMs`, or null. */
    fun activeBlock(blocks: List<DndBlock>, nowMs: Long): DndBlock? =
        blocks.firstOrNull { nowMs >= it.startMs && nowMs < it.endMs }

    /** Next moment the desired state changes after `nowMs`, or null. */
    fun nextChangeAt(blocks: List<DndBlock>, nowMs: Long): Long? {
        val current = activeBlock(blocks, nowMs)
        if (current != null) return current.endMs
        return blocks.filter { it.startMs > nowMs }.minOfOrNull { it.startMs }
    }

    /** First future block start (used for "Volgende: aan om HH:mm"). */
    fun nextOnAt(blocks: List<DndBlock>, nowMs: Long): Long? =
        blocks.filter { it.startMs > nowMs }.minOfOrNull { it.startMs }
}
