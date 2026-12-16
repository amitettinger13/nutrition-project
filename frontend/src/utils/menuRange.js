// Shared rule for "is the displayed menu within the calorie target?".
// Kept identical to backend/src/utils/menuRange.js so the dashboard banner and Nutri's server-side
// status always agree: total = sum of the per-meal calories as displayed (already rounded),
// in range when |total - target| <= 100.
export const CALORIE_TOLERANCE = 100;

export function menuTotal(meals) {
  return meals.reduce((sum, meal) => sum + (Number(meal?.calories) || 0), 0);
}

export function isWithinTarget(total, target) {
  return Math.abs(total - target) <= CALORIE_TOLERANCE;
}
