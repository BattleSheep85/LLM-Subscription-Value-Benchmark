// Run flags: the one list.
//
// A flag is a short id that a run carries when something about it needs a note. The
// runner, the desktop bracket, the adapters and the analysis set flags. The site and the
// documents take the label and the sentence of each flag from this file, so the three
// cannot drift apart. tests/flags.test.mjs fails when the code sets a flag that has no
// entry here, and when an entry here is set nowhere.
//
// A flag with a suffix after a colon is listed by its prefix. The suffix names what the
// flag is about: a window id (window_reset_midrun:weekly) or a token class
// (missing_price:cache_read).
//
// Levels:
//   info      a fact about the run. The figures use the run as it is.
//   caution   a reason to read the figures of the run with care.
//   excludes  no pooled figure uses the run. Either usable() in shared/analyze.mjs refuses
//             a run with this flag, or the runner stores such a run with the status "error".
//
// The texts name no vendor. Each text is one sentence.

/** @typedef {{id: string, label: string, text: string, level: 'info'|'caution'|'excludes'}} FlagEntry */

export const FLAG_LEVELS = ['info', 'caution', 'excludes']

/** @type {readonly FlagEntry[]} */
export const FLAGS = Object.freeze(
  [
    {
      id: 'ai_credit_setting_unverified',
      label: 'Paid credit setting not read',
      text: 'The harness did not show whether paid credits are switched on for this login.',
      level: 'caution',
    },
    {
      id: 'billing_assumed',
      label: 'Billing assumed',
      text: 'The configuration of the account states that the login bills to the subscription, and the harness did not check it.',
      level: 'caution',
    },
    {
      id: 'billing_unchecked',
      label: 'Billing not checked',
      text: 'The configuration of the account names no billing check, so nothing confirms that the run drew on the subscription.',
      level: 'caution',
    },
    {
      id: 'billing_unconfirmed',
      label: 'Billing not confirmed',
      text: 'The harness could not confirm that the login bills to the subscription, and the owner of the account let the run go ahead.',
      level: 'caution',
    },
    {
      id: 'budget_below_two_steps',
      label: 'Budget below two display steps',
      text: 'A budget of the run is smaller than two steps of the meter display, so the run can end before the display has moved twice.',
      level: 'info',
    },
    {
      id: 'coarser_step_seen',
      label: 'Coarser display step',
      text: 'Every value this window displayed sits on a coarser grid than the step the harness declared, so the analysis uses the coarser step.',
      level: 'info',
    },
    {
      id: 'cost_incomplete',
      label: 'List price incomplete',
      text: 'Some work of the run has no API list price, because a unit reported no tokens or a model or a token class has no price row.',
      level: 'info',
    },
    {
      id: 'env_not_scrubbed',
      label: 'Environment not cleaned',
      text: 'The harness ran with environment variables left in place that can point it at an API key or at another service.',
      level: 'caution',
    },
    {
      id: 'idle_check_skipped',
      label: 'Idle check skipped',
      text: 'The run started with no idle check, by a manual override.',
      level: 'caution',
    },
    {
      id: 'idle_gate_saw_movement',
      label: 'Activity before the start',
      text: 'During the idle check the meter moved or another local session was active, so the run waited for two quiet periods in a row before it started.',
      level: 'info',
    },
    {
      id: 'inconsistent',
      label: 'Readings fit no rate',
      text: 'No single rate fits the readings of one model on this window, so the pooled figure for that model and window leaves the run out.',
      level: 'caution',
    },
    {
      id: 'late_meter_step',
      label: 'Meter trails the work',
      text: 'This window rose between two readings with no task between them, so the analysis allows for a display that trails the work.',
      level: 'info',
    },
    {
      id: 'local_activity_seen',
      label: 'Other local use seen',
      text: 'During the idle check another session on the same machine had used the same login a short time before.',
      level: 'info',
    },
    {
      id: 'long_prompt_tier_whole_unit',
      label: 'Long-prompt price tier applied',
      text: 'One request of a unit passed the limit of a price tier, so the whole unit gets the higher price, which can overstate it.',
      level: 'info',
    },
    {
      id: 'meter_manual',
      label: 'Meter typed by hand',
      text: 'The owner of the account typed the meter values by hand.',
      level: 'info',
    },
    {
      id: 'meter_requests_over_5pct_of_work',
      label: 'Meter requests above 5% of the work',
      text: 'Requests that the harness made only to read the meter are more than 5 percent of the work of one model in this run.',
      level: 'info',
    },
    {
      id: 'meter_stale',
      label: 'Meter stopped following the work',
      text: 'The run stopped because the display showed far less movement than earlier runs of the account put on the same work.',
      level: 'caution',
    },
    {
      id: 'meter_window_length_unknown',
      label: 'Window length unknown',
      text: 'The harness reported a window whose length the adapter does not know, so the window is recorded with the kind "other".',
      level: 'info',
    },
    {
      id: 'missing_price',
      label: 'Token class without a price',
      text: 'The price row of a model has no price for this class of tokens, so those tokens have no dollar figure.',
      level: 'info',
    },
    {
      id: 'mixed_sources',
      label: 'More than one meter source',
      text: 'The run read this window from more than one meter source, and each source keeps its own series of readings.',
      level: 'info',
    },
    {
      id: 'model_id_cleaned',
      label: 'Model id cleaned',
      text: 'The harness printed a model id with characters the result format does not allow, and the tokens are stored under a cleaned id.',
      level: 'info',
    },
    {
      id: 'no_meter_movement',
      label: 'Display never moved',
      text: 'No window moved at all after the number of tasks the account sets for that case, so the run ended and gives an upper bound.',
      level: 'info',
    },
    {
      id: 'no_percent_window',
      label: 'No percent window',
      text: 'The meter showed no window in percent, so no points budget applied and only the task count and the clock limited the run.',
      level: 'info',
    },
    {
      id: 'no_token_report',
      label: 'No token report',
      text: 'At least one unit reported no token counts, so its size and its list price are unknown.',
      level: 'info',
    },
    {
      id: 'not_subscription_billing',
      label: 'Not billed to the plan',
      text: 'A unit was billed to something other than the subscription, so no pooled figure uses the run.',
      level: 'excludes',
    },
    {
      id: 'overage_enabled',
      label: 'Paid overage switched on',
      text: 'Paid overage was switched on for the account at the start or during the run, and the run went on only where the owner of the account allows that.',
      level: 'caution',
    },
    {
      id: 'overage_in_use',
      label: 'Paid overage in use',
      text: 'The harness reported paid usage beyond the plan, so no pooled figure uses the run.',
      level: 'excludes',
    },
    {
      id: 'price_tier_assumed',
      label: 'Price tier assumed',
      text: 'The harness reported no request sizes for a model whose price depends on prompt length, so the base price tier is assumed.',
      level: 'info',
    },
    {
      id: 'reported_model_unreadable',
      label: 'Reported model not readable',
      text: 'The output of a unit named no model the adapter can read, so its tokens count for the requested model and a swap of models would not show.',
      level: 'caution',
    },
    {
      id: 'result_sanitized',
      label: 'Record cut down',
      text: 'Part of the record of the run failed the format check and was left out, and the run is stored as an error that no figure uses.',
      level: 'excludes',
    },
    {
      id: 'rolling_window',
      label: 'Rolling window',
      text: 'The reset time of this window moves along with the clock, so the window drops old usage all the time and has no fixed start.',
      level: 'info',
    },
    {
      id: 'task_not_completed',
      label: 'A task failed its check',
      text: 'The check that the benchmark runs on the result of a task failed for at least one task.',
      level: 'info',
    },
    {
      id: 'token_arithmetic_ambiguous',
      label: 'Token counts ambiguous',
      text: 'More than one reading of the token counts of a unit fits the reported total, and the adapter took the first in a fixed order.',
      level: 'info',
    },
    {
      id: 'token_arithmetic_mismatch',
      label: 'Token counts do not add up',
      text: 'The token counts of a unit do not add up to the total the harness reported, under any reading the adapter knows.',
      level: 'caution',
    },
    {
      id: 'token_arithmetic_unchecked',
      label: 'Token counts not checked',
      text: 'The harness reported no token total for a unit, so the adapter could not check how the counts fit together.',
      level: 'info',
    },
    {
      id: 'unit_failed',
      label: 'A unit failed',
      text: 'At least one task unit ended with an error.',
      level: 'info',
    },
    {
      id: 'unpriced_model',
      label: 'Model without a price row',
      text: 'A model of the run has no row in the price table of this benchmark, so its work has no dollar figure.',
      level: 'info',
    },
    {
      id: 'usage_not_reported',
      label: 'Harness reports no tokens',
      text: 'The configuration of the account states that the harness reports no token counts.',
      level: 'info',
    },
    {
      id: 'user_config_used',
      label: 'User configuration in force',
      text: 'The tasks ran with the user\'s own configuration of the harness in force.',
      level: 'caution',
    },
    {
      id: 'user_permission_rules_present',
      label: 'User permission rules present',
      text: 'The user\'s own settings of the harness hold permission rules, and they apply next to the rules the benchmark sets.',
      level: 'info',
    },
    {
      id: 'user_rules_present',
      label: 'User instruction files present',
      text: 'User rules, plugins, hooks or tool configs exist where the harness reads them, and the harness has no switch to skip them.',
      level: 'caution',
    },
    {
      id: 'window_reset_midrun',
      label: 'Window reset during the run',
      text: 'This window started again during the run, so its readings are split at the reset.',
      level: 'info',
    },
    {
      id: 'work_counted_in_suites',
      label: 'Work counted in whole suites',
      text: 'A model has units with no token report, so its work is counted in whole suites and its range is wider.',
      level: 'info',
    },
  ].map(Object.freeze),
)

const BY_ID = new Map(FLAGS.map(f => [f.id, f]))

/** The part of a flag before the first colon: the id it is listed under. */
export function flagPrefix(flag) {
  const s = String(flag)
  const i = s.indexOf(':')
  return i < 0 ? s : s.slice(0, i)
}

/**
 * The entry for a flag as a run carries it, with the suffix after the colon.
 * A flag with no entry gets its own id as the label, so the page never hides one.
 * @returns {FlagEntry & {suffix: string|null, known: boolean}}
 */
export function flagInfo(flag) {
  const s = String(flag)
  const id = flagPrefix(s)
  const suffix = s.length > id.length ? s.slice(id.length + 1) : null
  const entry = BY_ID.get(id)
  if (entry) return { ...entry, suffix, known: true }
  return { id, label: id, text: 'This flag has no entry in the flag list.', level: 'caution', suffix, known: false }
}
