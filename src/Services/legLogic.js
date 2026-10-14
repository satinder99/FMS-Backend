// [BACKEND · Express] src/Services/legLogic.js
// Pure rules for the three stages shown on the "Active rides" page: P (Pick-up), B (Border), D (Delivered).
// Organizations choose their own steps, so the stages are worked out from the step LIST, not from fixed names:
//   B = the 'immigration' step (only when it sits between other steps, i.e. not first and not last)
//   P = every step before the border step      D = every step after it
//   No border step (domestic leg): P = all steps except the last, B is disabled, D = the last step.
// A stage is 'completed' when all its steps are completed, 'pending' otherwise, 'disabled' when it has no steps.

const BORDER_STEP_KEY = 'immigration';

const stageState = (steps) =>
  steps.length === 0 ? 'disabled' : steps.every((c) => c.status === 'completed') ? 'completed' : 'pending';

/** `checkpoints`: ordered [{ key, status: 'pending'|'in_progress'|'completed' }]. */
function computeStages(checkpoints) {
  const cps = Array.isArray(checkpoints) ? checkpoints : [];
  const n = cps.length;
  const bi = cps.findIndex((c, i) => c.key === BORDER_STEP_KEY && i > 0 && i < n - 1);

  const groups =
    bi === -1
      ? { P: cps.slice(0, Math.max(0, n - 1)), B: [], D: cps.slice(Math.max(0, n - 1)) }
      : { P: cps.slice(0, bi), B: [cps[bi]], D: cps.slice(bi + 1) };

  const stages = { P: stageState(groups.P), B: stageState(groups.B), D: stageState(groups.D) };
  // The stage the driver is working on now: the first one that is not finished (null when everything is done).
  const current = ['P', 'B', 'D'].find((k) => stages[k] === 'pending') || null;
  return { ...stages, current };
}

module.exports = { computeStages, BORDER_STEP_KEY };
