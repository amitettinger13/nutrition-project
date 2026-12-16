const https = require('https');
const { Recipe, Ingredient } = require('../../models');

async function uploadToCloudinary(recipeId, pollinationsUrl) {
  try {
    const { v2: cloudinary } = require('cloudinary');
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key:    process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
    });
    await cloudinary.uploader.upload(pollinationsUrl, {
      folder:    'nutrition-recipes',
      public_id: `recipe-${recipeId}`,
      overwrite: true,
      timeout:   120000,
    });
    const optimizedUrl = `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/image/upload/f_auto,q_auto,w_400,h_280,c_fill/nutrition-recipes/recipe-${recipeId}`;
    await Recipe.update({ imageUrl: optimizedUrl }, { where: { recipeId } });
    console.log(`[Cloudinary] recipe ${recipeId} uploaded: ${result.secure_url}`);
  } catch (e) {
    console.error(`[Cloudinary] upload failed for recipe ${recipeId}:`, e.message);
  }
}

const VALID_MEAL_TYPES = ['breakfast', 'lunch', 'dinner'];

async function buildRecipeImagePrompt(name, ingredients, mealType, isVegetarian) {
  try {
    const Groq = require('groq-sdk');
    const client = new Groq({ apiKey: process.env.GROQ_API_KEY });
    const ingList = (ingredients || []).map(i => i.name || i).join(', ');
    const res = await client.chat.completions.create({
      model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
      messages: [{
        role: 'user',
        content: `You are a food photographer. Based on this recipe, write a SHORT English image prompt (max 12 words) describing what the dish looks like on a plate. Recipe name (Hebrew): "${name}". Main ingredients (Hebrew): ${ingList}. Meal type: ${mealType}.${isVegetarian ? ' Vegetarian dish.' : ''} Reply with ONLY the image prompt, no explanation.`,
      }],
      // gpt-oss is a reasoning model: reasoning tokens count toward max_tokens
      max_tokens: 300,
      reasoning_effort: 'low',
    });
    return res.choices[0].message.content.trim();
  } catch {
    const fallback = { breakfast: 'breakfast meal plate', lunch: 'healthy lunch dish', dinner: 'dinner entree plate' };
    return fallback[mealType] || 'food dish plate';
  }
}

function buildImageUrl(englishPrompt, isVegetarian, recipeId) {
  const vegTag = isVegetarian ? 'vegetarian, ' : '';
  const prompt = encodeURIComponent(
    `${englishPrompt}, ${vegTag}food photography, appetizing, warm natural lighting, restaurant quality, close-up`
  );
  return `https://image.pollinations.ai/prompt/${prompt}?width=400&height=280&nologo=true&seed=${recipeId}`;
}

function validateBody(body) {
  const { name, mealType, calories, protein, carbs, fat } = body;
  if (!name || typeof name !== 'string' || !name.trim())
    return { field: 'name', message: 'Missing required field: name' };
  if (!mealType || !VALID_MEAL_TYPES.includes(mealType))
    return { field: 'mealType', message: `mealType must be one of: ${VALID_MEAL_TYPES.join(', ')}` };
  if (calories === undefined || typeof calories !== 'number' || calories <= 0)
    return { field: 'calories', message: 'calories must be a positive number' };
  if (protein === undefined || typeof protein !== 'number' || protein < 0)
    return { field: 'protein', message: 'protein must be a non-negative number' };
  if (carbs === undefined || typeof carbs !== 'number' || carbs < 0)
    return { field: 'carbs', message: 'carbs must be a non-negative number' };
  if (fat === undefined || typeof fat !== 'number' || fat < 0)
    return { field: 'fat', message: 'fat must be a non-negative number' };
  return null;
}

function ok(res, data, status = 200) {
  return res.status(status).json({ success: true, data, error: null });
}

function fail(res, code, message, details = {}, status = 400) {
  return res.status(status).json({ success: false, data: null, error: { code, message, details } });
}

function toResponse(recipe) {
  const plain = recipe.get ? recipe.get({ plain: true }) : recipe;
  return {
    recipeId: plain.recipeId,
    name: plain.name,
    description: plain.description,
    mealType: plain.mealType,
    calories: plain.calories,
    protein: plain.protein,
    carbs: plain.carbs,
    fat: plain.fat,
    isVegetarian: plain.isVegetarian,
    allergens: plain.allergens || [],
    prepTime: plain.prepTime,
    instructions: plain.instructions || [],
    ingredients: (plain.ingredients || []).map(i => ({ name: i.name, amount: i.amount })),
    imageUrl: plain.imageUrl || null,
    createDate: plain.createDate,
    updateDate: plain.updateDate,
  };
}

async function getRecipes(req, res) {
  try {
    const { mealType, isVegetarian } = req.query;
    const where = {};
    if (mealType) {
      if (!VALID_MEAL_TYPES.includes(mealType))
        return fail(res, 'VALIDATION_ERROR', `mealType must be one of: ${VALID_MEAL_TYPES.join(', ')}`, { field: 'mealType' });
      where.mealType = mealType;
    }
    if (isVegetarian !== undefined) where.isVegetarian = isVegetarian === 'true';
    const recipes = await Recipe.findAll({ where, include: [{ model: Ingredient, as: 'ingredients' }] });
    ok(res, recipes.map(toResponse));
  } catch (err) {
    fail(res, 'INTERNAL_ERROR', err.message, {}, 500);
  }
}

async function getRecipeById(req, res) {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return fail(res, 'VALIDATION_ERROR', 'Invalid recipe ID', { field: 'id' });
    const recipe = await Recipe.findByPk(id, { include: [{ model: Ingredient, as: 'ingredients' }] });
    if (!recipe) return fail(res, 'NOT_FOUND', `Recipe with id ${id} not found`, {}, 404);
    ok(res, toResponse(recipe));
  } catch (err) {
    fail(res, 'INTERNAL_ERROR', err.message, {}, 500);
  }
}

async function createRecipe(req, res) {
  try {
    const err = validateBody(req.body);
    if (err) return fail(res, 'VALIDATION_ERROR', err.message, { field: err.field });
    const { name, description, mealType, calories, protein, carbs, fat, isVegetarian, allergens, prepTime, ingredients, instructions } = req.body;
    const now = new Date();
    const recipe = await Recipe.create({
      name: name.trim(), description: description || '', mealType,
      calories, protein, carbs, fat,
      isVegetarian: !!isVegetarian,
      allergens: allergens || [],
      instructions: instructions || [],
      prepTime: prepTime || 0,
      createDate: now, updateDate: now,
    });
    const imagePrompt = await buildRecipeImagePrompt(recipe.name, ingredients, recipe.mealType, recipe.isVegetarian);
    const imageUrl = buildImageUrl(imagePrompt, recipe.isVegetarian, recipe.recipeId);
    await recipe.update({ imageUrl });
    uploadToCloudinary(recipe.recipeId, imageUrl);
    if (Array.isArray(ingredients) && ingredients.length) {
      await Ingredient.bulkCreate(ingredients.map(i => ({ name: i.name, amount: i.amount, recipeId: recipe.recipeId })));
    }
    ok(res, { recipeId: recipe.recipeId }, 201);
  } catch (err) {
    fail(res, 'INTERNAL_ERROR', err.message, {}, 500);
  }
}

async function updateRecipe(req, res) {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return fail(res, 'VALIDATION_ERROR', 'Invalid recipe ID', { field: 'id' });
    const err = validateBody(req.body);
    if (err) return fail(res, 'VALIDATION_ERROR', err.message, { field: err.field });
    const recipe = await Recipe.findByPk(id);
    if (!recipe) return fail(res, 'NOT_FOUND', `Recipe with id ${id} not found`, {}, 404);
    const { name, description, mealType, calories, protein, carbs, fat, isVegetarian, allergens, prepTime, ingredients, instructions } = req.body;
    await recipe.update({
      name: name.trim(), description: description || '', mealType,
      calories, protein, carbs, fat,
      isVegetarian: !!isVegetarian,
      allergens: allergens || [],
      instructions: instructions || [],
      prepTime: prepTime || 0,
      updateDate: new Date(),
    });
    if (Array.isArray(ingredients)) {
      await Ingredient.destroy({ where: { recipeId: id } });
      if (ingredients.length) {
        await Ingredient.bulkCreate(ingredients.map(i => ({ name: i.name, amount: i.amount, recipeId: id })));
      }
    }
    ok(res, { recipeId: recipe.recipeId });
  } catch (err) {
    fail(res, 'INTERNAL_ERROR', err.message, {}, 500);
  }
}

async function deleteRecipe(req, res) {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return fail(res, 'VALIDATION_ERROR', 'Invalid recipe ID', { field: 'id' });
    const recipe = await Recipe.findByPk(id);
    if (!recipe) return fail(res, 'NOT_FOUND', `Recipe with id ${id} not found`, {}, 404);
    await recipe.destroy();
    ok(res, { recipeId: id });
  } catch (err) {
    fail(res, 'INTERNAL_ERROR', err.message, {}, 500);
  }
}

module.exports = { getRecipes, getRecipeById, createRecipe, updateRecipe, deleteRecipe };
