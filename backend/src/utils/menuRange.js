// Shared rule for "is the displayed menu within the calorie target?".
// Kept identical to frontend/src/utils/menuRange.js so the dashboard banner and Nutri's server-side
// status always agree: total = sum of the per-meal calories as displayed (already rounded),
// in range when |total - target| <= 100.
const CALORIE_TOLERANCE = 100;

function menuTotal(meals) {
  return meals.reduce((sum, meal) => sum + (Number(meal?.calories) || 0), 0);
}

function isWithinTarget(total, target) {
  return Math.abs(total - target) <= CALORIE_TOLERANCE;
}

module.exports = { CALORIE_TOLERANCE, menuTotal, isWithinTarget };
