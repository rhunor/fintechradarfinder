/**
 * health.ts — the warnings that tell you the agent is in trouble.
 *
 * WHY THIS IS NOT OPTIONAL: the failure mode of a monitoring agent is silence.
 * If a feed starts returning 403, or the scheduler stops calling us, nothing
 * visibly breaks — you simply stop getting alerts, and you have no way to tell
 * that apart from a quiet news day. These checks turn silence into a message.
 *
 * Every warning is rate limited, because a warning that arrives every minute
 * gets muted, and a muted warning is the same as no warning.
 */

import type { Db } from "mongodb";
import { ENABLED_SOURCES } from "@/config/sources";
import { log, errorInfo } from "@/lib/log";
import { escapeHtml, formatDuration } from "@/lib/alerter/format";
import { sendMessage } from "@/lib/alerter/telegram";
import { env, limits } from "@/lib/env";
import { claimStaleWarning, staleSources } from "@/lib/store/source-state";
import { currentProjection, HOBBY_LIMITS, WARN_THRESHOLD } from "@/lib/budget/meter";
import { COLLECTIONS, type SettingsDoc, type SourceStateDoc } from "@/lib/store/schema";

/** A source with no successful fetch in this long is considered unhealthy. */
export const STALE_SOURCE_THRESHOLD_MS = 15 * 60 * 1000;

/** The budget warning repeats at most this often. */
const BUDGET_WARNING_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Warn about sources that have stopped working.
 *
 * One message covers every newly-stale source rather than one message each: a
 * network outage makes all nineteen go stale at once, and nineteen
 * notifications is how you learn to ignore notifications.
 */
export async function warnStaleSources(
  db: Db,
  state: Map<string, SourceStateDoc>,
  now: Date = new Date(),
): Promise<string[]> {
  const stale = staleSources(ENABLED_SOURCES, state, STALE_SOURCE_THRESHOLD_MS, now);
  if (stale.length === 0) return [];

  // claimStaleWarning is atomic per source and enforces one warning per hour,
  // so a persistent failure does not notify every single cycle.
  const toWarn: typeof stale = [];
  for (const entry of stale) {
    if (await claimStaleWarning(db, entry.source.id, now)) toWarn.push(entry);
  }
  if (toWarn.length === 0) return [];

  const lines = [
    `⚠️ <b>${toWarn.length} source(s) unhealthy</b>`,
    `<i>no successful fetch in ${formatDuration(STALE_SOURCE_THRESHOLD_MS)}</i>`,
    "",
  ];
  for (const entry of toWarn) {
    lines.push(`• <b>${escapeHtml(entry.source.name)}</b>`);
    const last = entry.lastSuccessAt
      ? `last ok ${formatDuration(now.getTime() - entry.lastSuccessAt.getTime())} ago`
      : "never succeeded";
    lines.push(`  <i>${escapeHtml(last)}${entry.lastError ? ` — ${escapeHtml(entry.lastError.slice(0, 80))}` : ""}</i>`);
  }

  try {
    await sendMessage(env.telegramChatId, lines.join("\n"));
  } catch (err) {
    // A failed warning must never take down the cycle that produced it.
    log.error("health.stale_warning_failed", errorInfo(err));
  }

  return toWarn.map((e) => e.source.id);
}

/**
 * Warn when projected monthly Vercel usage crosses the threshold.
 *
 * Going over a Hobby limit pauses functions for the rest of the billing period,
 * so this exists to give you days of notice rather than none.
 */
export async function warnBudget(db: Db, now: Date = new Date()): Promise<boolean> {
  const projection = await currentProjection(db);
  if (!projection.warn) return false;

  // Need a meaningful sample before extrapolating a month from it.
  if (projection.cycles < 30) return false;

  const settings = db.collection<SettingsDoc>(COLLECTIONS.settings);
  const cutoff = new Date(now.getTime() - BUDGET_WARNING_INTERVAL_MS);
  const claimed = await settings.updateOne(
    {
      _id: "global",
      $or: [{ lastBudgetWarningAt: { $lte: cutoff } }, { lastBudgetWarningAt: { $exists: false } }],
    },
    { $set: { lastBudgetWarningAt: now } },
  );
  if (claimed.modifiedCount !== 1) return false;

  const pct = (n: number) => `${n.toFixed(0)}%`;
  const lines = [
    `⚠️ <b>Vercel usage projection is high</b>`,
    `<i>over ${pct(WARN_THRESHOLD * 100)} of a Hobby limit</i>`,
    "",
    `Measured over ${projection.cycles} cycles today:`,
    `avg ${projection.avgWallMs}ms wall · ${projection.avgCpuMs}ms cpu`,
    "",
    `Active CPU: ${projection.projectedCpuHours.toFixed(2)}h of ${HOBBY_LIMITS.activeCpuHours}h (${pct(projection.cpuPercent)})`,
    `Memory: ${projection.projectedGbHours.toFixed(0)} of ${HOBBY_LIMITS.provisionedMemoryGbHours} GB-h (${pct(projection.memoryPercent)})`,
    "",
    "<i>Consider slowing the scheduler to every 90 seconds. See the README.</i>",
  ];

  try {
    await sendMessage(env.telegramChatId, lines.join("\n"));
    log.warn("health.budget_warning_sent", {
      cpu_percent: projection.cpuPercent,
      memory_percent: projection.memoryPercent,
    });
    return true;
  } catch (err) {
    log.error("health.budget_warning_failed", errorInfo(err));
    return false;
  }
}

/** The AI must be failing this long before we warn about it. */
export const AI_DOWN_WARNING_AFTER_MS = 15 * 60 * 1000;

/** A continuing outage is re-announced at most this often. */
const AI_DOWN_REPEAT_MS = 3 * 60 * 60 * 1000;

/** One line telling you what to do about the error, when we recognise it. */
function aiErrorHint(error: string): string | null {
  if (/\b402\b|billing|prepayment|credits/i.test(error)) {
    return "Billing problem: top up prepaid credit in AI Studio, and check that the key on Vercel belongs to the project linked to that billing account.";
  }
  if (/\b429\b|rate limited|quota/i.test(error)) {
    return "Quota or rate limit reached. It clears on its own; a paid tier raises the limit.";
  }
  if (/\b50[0-4]\b|high demand|overloaded|unavailable/i.test(error)) {
    return "Google's servers are overloaded. Nothing to fix on our side; it usually clears within hours.";
  }
  if (/\b40[13]\b|API key|permission/i.test(error)) {
    return "The API key was rejected. Check GEMINI_API_KEY on Vercel, then redeploy.";
  }
  return null;
}

/**
 * Warn when the AI has been failing for a while, and say when it recovers.
 *
 * Without this, an AI outage is silent: stories queue up, expire after six
 * hours, and nothing reaches the channel. A billing error once went unnoticed
 * for 22 hours this way. Unverified alerts still go to the private chat during
 * an outage, but on a quiet news day there may be none, so they are no signal.
 */
export async function warnAiDown(
  db: Db,
  pending: number,
  now: Date = new Date(),
): Promise<"warned" | "recovered" | null> {
  const settings = db.collection<SettingsDoc>(COLLECTIONS.settings);
  const current = await settings.findOne({ _id: "global" });
  if (!current) return null;

  // ---- Recovered: announce once, then clear the warning state.
  if (!current.aiFailingSince) {
    if (!current.aiDownWarnedAt) return null;
    const cleared = await settings.findOneAndUpdate(
      { _id: "global", aiDownWarnedAt: { $ne: null }, aiFailingSince: null },
      { $set: { aiDownWarnedAt: null, aiOutageStartedAt: null } },
    );
    if (!cleared) return null; // another cycle already announced it
    const started = cleared.aiOutageStartedAt;
    const lines = [
      "✅ <b>AI classifier is back online</b>",
      ...(started ? [`<i>down for ${formatDuration(now.getTime() - started.getTime())}</i>`] : []),
      "",
      `${pending} stor${pending === 1 ? "y" : "ies"} waiting to be classified.`,
    ];
    await sendMessage(env.telegramChatId, lines.join("\n")).catch((err: unknown) =>
      log.error("health.ai_recovered_message_failed", errorInfo(err)),
    );
    return "recovered";
  }

  // ---- Failing: warn after the threshold, then every few hours.
  const since = current.aiFailingSince;
  const downFor = now.getTime() - since.getTime();
  if (downFor < AI_DOWN_WARNING_AFTER_MS) return null;

  const repeatCutoff = new Date(now.getTime() - AI_DOWN_REPEAT_MS);
  const claimed = await settings.updateOne(
    {
      _id: "global",
      aiFailingSince: since,
      $or: [
        { aiDownWarnedAt: null },
        { aiDownWarnedAt: { $exists: false } },
        { aiDownWarnedAt: { $lte: repeatCutoff } },
      ],
    },
    { $set: { aiDownWarnedAt: now, aiOutageStartedAt: since } },
  );
  if (claimed.modifiedCount !== 1) return null;

  const error = current.aiLastError ?? "unknown error";
  const hint = aiErrorHint(error);
  const lines = [
    "🚨 <b>AI classifier is down</b>",
    `<i>failing for ${formatDuration(downFor)}</i>`,
    "",
    `${pending} stor${pending === 1 ? "y is" : "ies are"} queued. Nothing reaches the channel until it recovers, and stories older than ${limits.maxAlertAgeHours}h are dropped.`,
    "",
    ...(hint ? [`👉 ${escapeHtml(hint)}`, ""] : []),
    `<code>${escapeHtml(error.slice(0, 200))}</code>`,
  ];
  try {
    await sendMessage(env.telegramChatId, lines.join("\n"));
    log.warn("health.ai_down_warning_sent", { down_ms: downFor, pending });
    return "warned";
  } catch (err) {
    log.error("health.ai_down_warning_failed", errorInfo(err));
    return null;
  }
}
