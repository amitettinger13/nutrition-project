// Experiment: Menu engine vs. LLM building the daily menu.
//
// Same input for both approaches: the app's recipes + a user profile.
//   - Menu engine: the app's real generateMenu() (menuController.js), with the DB mocked
//     so it reads the seed recipes instead of MySQL. No app code is changed.
//   - LLM: a model on Groq (default openai/gpt-oss-120b; Llama 3.3 70B was retired by Groq), given the full recipe list,
//     the profile and the rules explicitly, asked to return a menu as JSON.
// Every menu is then checked automatically against the rules.
//
// Usage (from backend/):
//   node scripts/compare_engine_vs_llm.js --check-key   # one tiny call, verifies GROQ_API_KEY
//   node scripts/compare_engine_vs_llm.js               # full run, 30 profiles
//   node scripts/compare_engine_vs_llm.js --n 5         # smaller run
//   node scripts/compare_engine_vs_llm.js --model <id>  # another Groq model
//   node scripts/compare_engine_vs_llm.js --engine-only # re-run only the engine; reuse the saved LLM results (no Groq calls)

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const MODEL_ARG = process.argv.indexOf('--model');
const MODEL = MODEL_ARG > 0 ? process.argv[MODEL_ARG + 1] : 'openai/gpt-oss-120b';
const TOLERANCE = 100;
const SEED = 42;
const DELAY_MS = 6000; // Groq free tier: stay under the tokens-per-minute limit

const args = process.argv.slice(2);
const N = args.includes('--n') ? parseInt(args[args.indexOf('--n') + 1], 10) : 30;

// ── Recipes: read the arrays straight from the two seed files (without running them) ──
function extractArray(file, constName) {
  const src = fs.readFileSync(path.join(__dirname, '../migrations', file), 'utf8');
  const start = src.indexOf(`const ${constName} = [`);
  const end = src.indexOf('\n];', start);
  if (start < 0 || end < 0) throw new Error(`Could not find ${constName} in ${file}`);
  return vm.runInNewContext(src.slice(start + `const ${constName} = `.length, end + 2));
}
const RECIPES = [
  ...extractArray('seed.js', 'seedRecipes'),
  ...extractArray('seedRecipes.js', 'NEW_RECIPES'),
].map((r, i) => ({
  recipeId: i + 1,
  name: r.name,
  mealType: r.mealType,
  calories: r.calories, protein: r.protein, carbs: r.carbs, fat: r.fat,
  isVegetarian: r.isVegetarian,
  allergens: r.allergens || [],
  ingredients: r.ingredients || [],
}));
const BY_ID = new Map(RECIPES.map((r) => [r.recipeId, r]));

// ── Mock the DB so the app's real generateMenu() reads these recipes ──
const models = require('../models');
models.Recipe.findAll = async ({ where }) =>
  RECIPES
    .filter((r) => r.mealType === where.mealType && (!where.isVegetarian || r.isVegetarian))
    .map((r) => ({ get: () => JSON.parse(JSON.stringify(r)) }));
const { generateMenu } = require('../src/controllers/menuController');

function runEngine(profile) {
  return new Promise((resolve) => {
    const req = { body: {
      targetCalories: profile.target, goal: profile.goal,
      vegetarianOnly: profile.vegetarianOnly, allergies: profile.allergies,
    } };
    const res = {
      code: 200,
      status(c) { this.code = c; return this; },
      json(body) { resolve({ status: this.code, body }); },
    };
    generateMenu(req, res);
  });
}

// ── Calorie target: same formula as the app (frontend/src/pages/Dashboard.jsx) ──
const ACTIVITY = { sedentary: 1.2, light: 1.375, moderate: 1.55, active: 1.725, very_active: 1.9 };
function calcCalories(age, weight, height, goal, activityLevel) {
  const bmr = 10 * weight + 6.25 * height - 5 * age + 5;
  const tdee = Math.round(bmr * (ACTIVITY[activityLevel] || 1.55));
  return tdee + ({ loss: -500, gain: 300, health: 0 }[goal] || 0);
}

// ── Random profiles (fixed seed → reproducible) ──
function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);
const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const ALLERGENS = ['eggs', 'dairy', 'gluten', 'fish', 'nuts', 'soy'];

function makeProfile(i) {
  const age = int(18, 70), weight = int(50, 110), height = int(150, 195);
  const activityLevel = pick(Object.keys(ACTIVITY));
  const goal = pick(['loss', 'gain', 'health']);
  const allergies = [];
  const nAllergies = pick([0, 0, 1, 1, 2]);
  while (allergies.length < nAllergies) {
    const a = pick(ALLERGENS);
    if (!allergies.includes(a)) allergies.push(a);
  }
  const vegetarianOnly = rand() < 0.3;
  return { id: i + 1, age, weight, height, activityLevel, goal, allergies, vegetarianOnly,
           target: calcCalories(age, weight, height, goal, activityLevel) };
}

// ── LLM ──
let groq = null;
function client() {
  if (!groq) {
    if (!process.env.GROQ_API_KEY) throw new Error('GROQ_API_KEY is missing in backend/.env');
    const Groq = require('groq-sdk');
    groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
  }
  return groq;
}

const RECIPE_TABLE = RECIPES.map((r) =>
  `id=${r.recipeId} | ${r.mealType} | ${r.name} | ${r.calories} kcal | P ${r.protein}g C ${r.carbs}g F ${r.fat}g | ` +
  `vegetarian=${r.isVegetarian} | allergens=[${r.allergens.join(', ')}]`
).join('\n');

function llmPrompt(p) {
  return `You are a nutrition planner. Build a daily menu from the recipe list below.

RECIPES:
${RECIPE_TABLE}

USER:
- Goal: ${p.goal}
- Daily calorie target: ${p.target} kcal
- Vegetarian only: ${p.vegetarianOnly ? 'yes' : 'no'}
- Allergies: ${p.allergies.length ? p.allergies.join(', ') : 'none'}

RULES:
1. Pick exactly one breakfast, one lunch and one dinner, each from its own meal type.
2. Never pick a recipe that contains any of the user's allergens.
3. If vegetarian only, pick only recipes with vegetarian=true.
4. You may scale all portions by one shared portionFactor (1 = original portions).
   The daily total = (sum of the three recipes' calories) × portionFactor.
   It must be within ±${TOLERANCE} kcal of the target, as close as possible.
5. Use only recipe ids from the list.

Reply with JSON only, in this exact shape:
{"breakfastId": <id>, "lunchId": <id>, "dinnerId": <id>, "portionFactor": <number>, "totalCalories": <daily total after scaling>}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runLLM(p, attempt = 1) {
  try {
    const resp = await client().chat.completions.create({
      model: MODEL,
      messages: [{ role: 'user', content: llmPrompt(p) }],
      response_format: { type: 'json_object' },
      max_tokens: 4000, // reasoning models spend tokens on thinking before the JSON
    });
    const text = resp.choices[0]?.message?.content || '';
    try { return { raw: text, parsed: JSON.parse(text) }; }
    catch { return { raw: text, parsed: null }; }
  } catch (err) {
    if (err.status === 429 && attempt <= 5) {
      const wait = (parseFloat(err.headers?.['retry-after']) || 15) * 1000;
      console.log(`   rate limit, waiting ${Math.round(wait / 1000)}s (attempt ${attempt})`);
      await sleep(wait);
      return runLLM(p, attempt + 1);
    }
    return { raw: null, parsed: null, error: `${err.status || ''} ${err.message}`.trim() };
  }
}

// ── Validation (same checks for both approaches) ──
function check(p, meals, reportedTotal, factor = 1) {
  const r = {
    validOutput: true, hallucinated: false, wrongMealType: false,
    allergyViolation: false, vegViolation: false,
    realTotal: null, withinTolerance: false, distance: null, wrongArithmetic: false,
  };
  if (!meals) { r.validOutput = false; return r; }
  let total = 0;
  for (const slot of ['breakfast', 'lunch', 'dinner']) {
    const m = meals[slot];
    if (!m) { r.hallucinated = true; continue; }
    if (m.mealType !== slot) r.wrongMealType = true;
    if (m.allergens.some((a) => p.allergies.includes(a))) r.allergyViolation = true;
    if (p.vegetarianOnly && !m.isVegetarian) r.vegViolation = true;
    total += m.calories;
  }
  if (r.hallucinated) return r;
  const f = Number(factor);
  if (!(f > 0)) { r.validOutput = false; return r; }
  r.realTotal = Math.round(total * f);
  r.distance = Math.abs(r.realTotal - p.target);
  r.withinTolerance = r.distance <= TOLERANCE;
  if (reportedTotal != null && Math.abs(Number(reportedTotal) - r.realTotal) > 5) r.wrongArithmetic = true;
  return r;
}

function engineMeals(body) {
  if (!body.success) return null;
  return { breakfast: body.data.breakfast, lunch: body.data.lunch, dinner: body.data.dinner };
}

function llmMeals(parsed) {
  if (!parsed) return null;
  return {
    breakfast: BY_ID.get(Number(parsed.breakfastId)),
    lunch: BY_ID.get(Number(parsed.lunchId)),
    dinner: BY_ID.get(Number(parsed.dinnerId)),
  };
}

// ── Main ──
async function checkKey() {
  try {
    await client().chat.completions.create({
      model: MODEL, messages: [{ role: 'user', content: 'Reply with: ok' }], max_tokens: 5,
    });
    console.log('GROQ_API_KEY works.');
  } catch (err) {
    console.log(`GROQ_API_KEY check failed: ${err.status || ''} ${err.message}`);
    process.exitCode = 1;
  }
}

async function main() {
  if (args.includes('--check-key')) return checkKey();

  // --engine-only: re-run only the engine and reuse the LLM results of the saved run (no Groq calls)
  const engineOnly = args.includes('--engine-only');
  const savedFile = path.join(__dirname, 'results', 'engine_vs_llm_results.json');
  const saved = engineOnly ? JSON.parse(fs.readFileSync(savedFile, 'utf8')) : null;
  if (engineOnly) console.log(`Engine only: reusing the LLM results of the saved run (${saved.model}, ${saved.n} profiles) from results/engine_vs_llm_results.json`);

  console.log(`Recipes: ${RECIPES.length} | Profiles: ${N} | Model: ${engineOnly ? saved.model + ' (saved)' : MODEL} | Seed: ${SEED}\n`);
  const results = [];

  for (let i = 0; i < N; i++) {
    const p = makeProfile(i);
    const eng = await runEngine(p);
    const engMeals = engineMeals(eng.body);
    const engCheck = check(p, engMeals, null);
    if (engineOnly && saved.results[i]?.profile.target !== p.target) throw new Error(`Profile #${p.id} differs from the saved run`);
    const llm = engineOnly ? saved.results[i].llm : await runLLM(p);
    const llmCheck = engineOnly ? llm.check : check(p, llmMeals(llm.parsed), llm.parsed?.totalCalories, llm.parsed?.portionFactor ?? 1);

    results.push({
      profile: p,
      engine: {
        status: eng.status, scaled: !!eng.body.data?.scaled, scaleFactor: eng.body.data?.scaleFactor ?? null, error: eng.body.error?.code || null,
        meals: engMeals && Object.fromEntries(Object.entries(engMeals).map(([k, m]) => [k, m && `${m.recipeId}:${m.name} (${m.calories})`])),
        check: engCheck,
      },
      llm: engineOnly ? llm : { raw: llm.raw, error: llm.error || null, check: llmCheck },
    });

    const flag = (c) => [
      !c.validOutput && 'INVALID', c.hallucinated && 'HALLUCINATED', c.wrongMealType && 'WRONG-MEAL',
      c.allergyViolation && 'ALLERGY', c.vegViolation && 'VEG', c.realTotal != null && !c.withinTolerance && 'OUT-OF-RANGE',
      c.wrongArithmetic && 'BAD-MATH',
    ].filter(Boolean).join(',') || 'ok';
    console.log(`#${String(p.id).padStart(2)} target ${p.target} ${p.goal.padEnd(6)} veg=${p.vegetarianOnly ? 'y' : 'n'} ` +
      `allergies=[${p.allergies.join(',')}]  engine: ${eng.body.error ? 'ERROR ' + eng.body.error.code : flag(engCheck)}${eng.body.data?.scaled ? ` (scaled x${eng.body.data.scaleFactor.toFixed(2)})` : ''}  llm: ${flag(llmCheck)}`);

    if (i < N - 1 && !engineOnly) await sleep(DELAY_MS);
  }

  // Summary
  const count = (who, key) => results.filter((r) => r[who].check[key]).length;
  const avgDist = (who) => {
    const d = results.map((r) => r[who].check.distance).filter((x) => x != null);
    return d.length ? Math.round(d.reduce((a, b) => a + b, 0) / d.length) : null;
  };
  const rows = [
    ['Allergy violations', count('engine', 'allergyViolation'), count('llm', 'allergyViolation')],
    ['Vegetarian violations', count('engine', 'vegViolation'), count('llm', 'vegViolation')],
    [`Within ±${TOLERANCE} kcal`, count('engine', 'withinTolerance'), count('llm', 'withinTolerance')],
    ['Hallucinated recipe / wrong meal type',
      results.filter((r) => r.engine.check.hallucinated || r.engine.check.wrongMealType).length,
      results.filter((r) => r.llm.check.hallucinated || r.llm.check.wrongMealType).length],
    ['Wrong reported total (arithmetic)', '-', count('llm', 'wrongArithmetic')],
    ['Invalid output', results.filter((r) => !r.engine.check.validOutput).length, results.filter((r) => !r.llm.check.validOutput).length],
  ];
  // Portion factor vs the app's 0.5-2.5 scaling limit (added after the saved LLM run; the LLM prompt did not state it)
  const llmFactor = (r) => { try { return Number(JSON.parse(String(r.llm.raw).match(/\{[\s\S]*\}/)[0]).portionFactor ?? 1); } catch { return null; } };
  const llmOverScale = results.filter((r) => { const f = llmFactor(r); return f != null && (f < 0.5 || f > 2.5); });
  const engineOverScale = results.filter((r) => r.engine.scaled && (r.engine.scaleFactor < 0.5 || r.engine.scaleFactor > 2.5));
  rows.push(['Portion factor outside 0.5-2.5', engineOverScale.length, llmOverScale.length]);
  // Engine refusals (no menu by design): calorie floor or scale outside 0.5-2.5
  const engineErrors = results.filter((r) => r.engine.error);
  if (engineErrors.length) rows.push([`Engine refused (${[...new Set(engineErrors.map((r) => r.engine.error))].join(', ')})`, engineErrors.length, '-']);
  console.log(`\n=== SUMMARY (${N} profiles) ===`);
  console.log('Metric'.padEnd(40) + 'Engine'.padEnd(10) + 'LLM');
  for (const [m, e, l] of rows) console.log(m.padEnd(40) + `${e}/${N}`.padEnd(10) + `${l}/${N}`);
  console.log('Avg. distance from target (kcal)'.padEnd(40) + `${avgDist('engine')}`.padEnd(10) + `${avgDist('llm')}`);
  const scaled = results.filter((r) => r.engine.scaled).length;
  if (scaled) console.log(`\nNote: engine used the portion-scaling fallback in ${scaled}/${N} profiles.`);

  const outDir = path.join(__dirname, 'results');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, engineOnly ? 'engine_rerun_with_saved_llm_results.json' : 'engine_vs_llm_results.json');
  if (llmOverScale.length) console.log('LLM portion factor outside 0.5-2.5: ' + llmOverScale.map((r) => `#${r.profile.id} x${llmFactor(r)}`).join(', '));
  if (engineErrors.length) console.log('Engine refusals: ' + engineErrors.map((r) => `#${r.profile.id} (target ${r.profile.target}): ${r.engine.error}`).join('; '));
  fs.writeFileSync(outFile, JSON.stringify({ model: engineOnly ? saved.model : MODEL, engineOnly, seed: SEED, n: N, recipes: RECIPES.length, summary: rows, results }, null, 2));
  console.log(`\nRaw results: ${outFile}`);
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}

// Shared with scripts/llm_consistency_and_pressure.js
module.exports = { MODEL, TOLERANCE, RECIPES, BY_ID, makeProfile, calcCalories, runEngine, engineMeals, llmPrompt, llmMeals, check, client, sleep };
