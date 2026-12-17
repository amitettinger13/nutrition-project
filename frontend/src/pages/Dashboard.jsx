import React, { useState, useEffect, useMemo, useRef } from 'react';
import { getRecipes, generateMenu } from '../services/recipesService';
import { getProfile, updateProfile, saveDailyMenu } from '../services/settingsService';
import { getFavorites, addFavorite, removeFavorite } from '../services/usersService';
import { useLanguage } from '../context/LanguageContext';
import Navbar from '../components/Navbar';
import Footer from '../components/Footer';
import Card from '../components/Card';
import Table from '../components/Table';
import RecipeModal from '../components/RecipeModal';
import AiChat from '../components/AiChat';
import { menuTotal, isWithinTarget } from '../utils/menuRange';
import './Dashboard.css';

// Allowed goal keys used in the questionnaire goal dropdown
const GOAL_VALUES = ['loss', 'gain', 'health'];
// Allergen keys that map to translated labels in LanguageContext
const ALLERGEN_KEYS = ['eggs', 'dairy', 'gluten', 'fish', 'nuts', 'soy'];

const SEX_VALUES = ['male', 'female'];
const ACTIVITY_LEVELS = ['sedentary', 'light', 'moderate', 'active', 'very_active'];
// Safety floor for the daily calorie target (same value as the server's MIN_CALORIES)
const MIN_CALORIES = 1200;

const ACTIVITY_MULTIPLIERS = {
  sedentary: 1.2, light: 1.375, moderate: 1.55, active: 1.725, very_active: 1.9,
};

// Calculate daily calorie target using Mifflin-St Jeor BMR with user-supplied activity factor.
// Sex constant: +5 male, -161 female; unknown (older profiles) keeps +5.
function calcCalories(age, weight, height, goal, activityLevel, sex) {
  const bmr = 10 * weight + 6.25 * height - 5 * age + (sex === 'female' ? -161 : 5);
  const tdee = Math.round(bmr * (ACTIVITY_MULTIPLIERS[activityLevel] || 1.55));
  const adjustments = { loss: -500, gain: 300, health: 0 };
  return tdee + (adjustments[goal] || 0);
}

// Filter out recipes that conflict with the user's allergens or vegetarian preference
function applyPreferences(recipes, profile) {
  const allergies = profile.allergies || [];
  return recipes.filter((r) => {
    if (profile.vegetarianOnly && !r.isVegetarian) return false;
    if (r.allergens && r.allergens.some((a) => allergies.includes(a))) return false;
    return true;
  });
}


export default function Dashboard() {
  const { t } = useLanguage();
  // Key the stored profile by userId so each user has their own independent profile
  const currentUser = JSON.parse(localStorage.getItem('user') || '{}');
  const profileKey = `nutritionProfile_${currentUser.userId ?? 'guest'}`;
  // Restore a previously saved profile so the user does not need to refill the questionnaire
  const savedProfile = JSON.parse(localStorage.getItem(profileKey) || 'null');
  const [profile, setProfile] = useState(savedProfile);
  const [form, setForm] = useState({
    age: '', weight: '', height: '', sex: '', goal: 'health',
    activityLevel: 'moderate',
    allergies: [], vegetarianOnly: false,
  });
  const [formErrors, setFormErrors] = useState({});
  const [generatedMenu, setGeneratedMenu] = useState(null);
  const [recipes, setRecipes] = useState([]);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState('');
  const [fetchErrorCode, setFetchErrorCode] = useState('');
  // "Ask Nutri": question to send to the menu chat, and the no-menu chat for a target below the minimum
  const [chatPrefill, setChatPrefill] = useState(null);
  const [floorChat, setFloorChat] = useState(null);
  const chatRef = useRef(null);
  const [selectedRecipe, setSelectedRecipe] = useState(null);
  // Stores user-chosen meal overrides; takes priority over the auto-picked default recipes
  const [overrides, setOverrides] = useState({});
  const [menuSaved, setMenuSaved] = useState(false);
  const [favoriteIds, setFavoriteIds] = useState(new Set());
  const [showOnlyFavorites, setShowOnlyFavorites] = useState(false);
  // Holds the savedMenu from DB so the generate effect can use it instead of calling the API
  const savedMenuRef = useRef(null);

  // On mount: load profile from DB; if found, skip questionnaire. Capture savedMenu for use in generate effect.
  useEffect(() => {
    const user = JSON.parse(localStorage.getItem('user') || '{}');
    if (user.userRole !== 'user') return;
    getProfile()
      .then(({ data }) => {
        if (data) {
          const calories = calcCalories(Number(data.age), Number(data.weight), Number(data.height), data.goal, data.activityLevel, data.sex);
          if (data.savedMenu) savedMenuRef.current = data.savedMenu;
          setProfile({ ...data, calories });
        }
      })
      .catch(() => {});
  }, []);

  // Scroll to top whenever the dashboard switches from questionnaire to menu view
  useEffect(() => {
    if (profile) window.scrollTo(0, 0);
  }, [profile]);

  // Generate the primary menu via the backend whenever a profile is set or updated
  useEffect(() => {
    if (!profile) return;
    if (savedMenuRef.current) {
      setGeneratedMenu(savedMenuRef.current);
      setOverrides({});
      savedMenuRef.current = null;
      return;
    }
    setLoading(true);
    setFetchError('');
    setFetchErrorCode('');
    setFloorChat(null);
    setGeneratedMenu(null);
    setOverrides({});
    generateMenu(profile)
      .then((res) => {
        if (res.success) setGeneratedMenu(res.data);
        else { setFetchError(menuErrorMessage(res.error)); setFetchErrorCode(res.error?.code || ''); }
      })
      .catch(() => setFetchError(t.dashboard.menuError))
      .finally(() => setLoading(false));
  }, [profile]);

  // Fetch all recipes for the swap table (runs in parallel; silent failure is acceptable)
  useEffect(() => {
    if (!profile) return;
    getRecipes().then((res) => setRecipes(res.data || [])).catch(() => {});
  }, [profile]);

  // Load favorites for the current user (only relevant for 'user' role)
  useEffect(() => {
    if (!profile || currentUser.userRole !== 'user') return;
    getFavorites().then((res) => {
      setFavoriteIds(new Set((res.data || []).map(r => r.recipeId)));
    }).catch(() => {});
  }, [profile]);

  async function toggleFavorite(recipeId) {
    const isFav = favoriteIds.has(recipeId);
    setFavoriteIds(prev => {
      const next = new Set(prev);
      isFav ? next.delete(recipeId) : next.add(recipeId);
      return next;
    });
    try {
      isFav ? await removeFavorite(recipeId) : await addFavorite(recipeId);
    } catch {
      setFavoriteIds(prev => {
        const next = new Set(prev);
        isFav ? next.add(recipeId) : next.delete(recipeId);
        return next;
      });
    }
  }

  // Validate age, weight, and height ranges before calculating the calorie target
  function validateForm() {
    const errs = {};
    if (!form.age || isNaN(form.age) || form.age < 10 || form.age > 120) errs.age = t.dashboard.errAge;
    if (!form.weight || isNaN(form.weight) || form.weight < 20 || form.weight > 300) errs.weight = t.dashboard.errWeight;
    if (!form.height || isNaN(form.height) || form.height < 100 || form.height > 250) errs.height = t.dashboard.errHeight;
    if (!SEX_VALUES.includes(form.sex)) errs.sex = t.dashboard.errSex;
    return errs;
  }

  // Map a menu API error code to a specific, friendly message (falls back to the generic one)
  function menuErrorMessage(error) {
    const d = error?.details || {};
    if (error?.code === 'CALORIE_TARGET_TOO_LOW')
      return t.dashboard.errCaloriesTooLow.replace('{cal}', d.targetCalories).replace('{min}', d.min);
    if (error?.code === 'SCALE_OUT_OF_RANGE')
      return d.direction === 'high'
        ? t.dashboard.errScaleTooHigh.replace('{cal}', d.targetCalories).replace('{max}', d.maxCalories)
        : t.dashboard.errScaleTooLow.replace('{cal}', d.targetCalories).replace('{min}', d.minCalories);
    return t.dashboard.menuError;
  }

  // Open Nutri with a pre-filled question about the out-of-range menu
  function askNutriAboutSwap() {
    setChatPrefill({ text: t.dashboard.askNutriSwapQuestion, id: Date.now() });
    chatRef.current?.scrollIntoView({ behavior: 'smooth' });
  }

  // Open a no-menu Nutri chat for a calorie target below the minimum
  function askNutriAboutFloor(floorProfile) {
    setFloorChat({ profile: floorProfile, prefill: { text: t.dashboard.askNutriFloorQuestion, id: Date.now() } });
  }

  // Update a single form field by its input name attribute
  function handleFormChange(e) {
    setForm((prev) => ({ ...prev, [e.target.name]: e.target.value }));
  }

  // Toggle an allergen key in the allergies array on or off
  function handleAllergyToggle(key) {
    setForm((prev) => ({
      ...prev,
      allergies: prev.allergies.includes(key)
        ? prev.allergies.filter((a) => a !== key)
        : [...prev.allergies, key],
    }));
  }

  // Sync the vegetarianOnly checkbox state with the form
  function handleVegetarianToggle(e) {
    setForm((prev) => ({ ...prev, vegetarianOnly: e.target.checked }));
  }

  // Calculate calorie target, persist the profile to localStorage, and trigger recipe loading
  function handleFormSubmit(e) {
    e.preventDefault();
    const errs = validateForm();
    if (Object.keys(errs).length > 0) { setFormErrors(errs); return; }
    const calories = calcCalories(Number(form.age), Number(form.weight), Number(form.height), form.goal, form.activityLevel, form.sex);
    if (calories < MIN_CALORIES) {
      setFormErrors({ calories: t.dashboard.errCaloriesTooLow.replace('{cal}', calories).replace('{min}', MIN_CALORIES) });
      setFloorChat((prev) => (prev ? { ...prev, profile: { ...form, calories } } : null));
      return;
    }
    setFloorChat(null);
    const newProfile = { ...form, calories };
    localStorage.setItem(profileKey, JSON.stringify(newProfile));
    setProfile(newProfile);
    updateProfile(form).catch(() => {});
  }

  // Derive compatible recipes for the swap table; meals come from backend-generated menu
  const compatibleRecipes = profile ? applyPreferences(recipes, profile) : [];

  // Map recipeId → fresh imageUrl so saved menus get the current Cloudinary URL
  const freshImageMap = useMemo(() => {
    const map = {};
    recipes.forEach(r => { map[r.recipeId] = r.imageUrl; });
    return map;
  }, [recipes]);

  const withFreshImage = (recipe) =>
    recipe ? { ...recipe, imageUrl: freshImageMap[recipe.recipeId] ?? recipe.imageUrl } : null;

  const breakfast = generatedMenu?.breakfast || null;
  const lunch     = generatedMenu?.lunch     || null;
  const dinner    = generatedMenu?.dinner    || null;

  // Apply any user-selected overrides on top of the auto-picked default meals
  const displayedBreakfast = overrides.breakfast || breakfast;
  const displayedLunch = overrides.lunch || lunch;
  const displayedDinner = overrides.dinner || dinner;

  // Stable object reference so AiChat's useEffect([menu]) doesn't fire on every render
  const menu = useMemo(() => ({
    breakfast: displayedBreakfast,
    lunch:     displayedLunch,
    dinner:    displayedDinner,
  }), [displayedBreakfast, displayedLunch, displayedDinner]);

  // Scale factor + label to apply when the backend returned a scaled (high-calorie) menu
  const scaleInfo = generatedMenu?.scaled
    ? { factor: generatedMenu.scaleFactor }
    : null;

  // Calorie total of the menu as displayed (after swaps); warn when it leaves target ±100
  const allMealsShown = !!(displayedBreakfast && displayedLunch && displayedDinner);
  const displayedTotal = menuTotal([displayedBreakfast, displayedLunch, displayedDinner]);
  const targetCalories = Number(profile?.calories) || 0;
  const outOfRange = allMealsShown && targetCalories > 0 && !isWithinTarget(displayedTotal, targetCalories);

  // Map of meal slot to the recipeId of the currently displayed recipe, used to mark table rows
  const currentIds = {
    breakfast: displayedBreakfast?.recipeId,
    lunch:     displayedLunch?.recipeId,
    dinner:    displayedDinner?.recipeId,
  };

  function handleSaveMenu() {
    const menuToSave = {
      breakfast: displayedBreakfast || null,
      lunch:     displayedLunch     || null,
      dinner:    displayedDinner    || null,
      // keep the scale so a restored menu shows (and sends Nutri) the same factor
      ...(scaleInfo ? { scaled: true, scaleFactor: scaleInfo.factor } : {}),
    };
    saveDailyMenu(menuToSave)
      .then(() => {
        setMenuSaved(true);
        setTimeout(() => setMenuSaved(false), 2000);
      })
      .catch(() => {});
  }

  // Replace the auto-selected recipe for a meal slot with the user's chosen recipe.
  // When in scaled mode, apply the same multiplier so the daily total stays correct.
  function handleSwap(recipe) {
    const final = scaleInfo ? {
      ...recipe,
      calories: Math.round(recipe.calories * scaleInfo.factor),
      protein:  Math.round(recipe.protein  * scaleInfo.factor * 10) / 10,
      carbs:    Math.round(recipe.carbs    * scaleInfo.factor * 10) / 10,
      fat:      Math.round(recipe.fat      * scaleInfo.factor * 10) / 10,
    } : recipe;
    setOverrides((prev) => ({ ...prev, [recipe.mealType]: final }));
  }

  const isUserRole = currentUser.userRole === 'user';
  const tableRows = showOnlyFavorites
    ? compatibleRecipes.filter(r => favoriteIds.has(r.recipeId))
    : compatibleRecipes;

  // Show nutrition values at the user's portion size (same rounding as handleSwap).
  // Rows keep their base values, so handleSwap applies the factor only once.
  const scaled = (key) => (v) => {
    if (!scaleInfo || v == null) return v;
    return key === 'calories'
      ? Math.round(v * scaleInfo.factor)
      : Math.round(v * scaleInfo.factor * 10) / 10;
  };

  // Column definitions for the compatible recipes table including the swap action column
  const tableColumns = [
    { key: 'name', label: t.table.name },
    { key: 'mealType', label: t.table.mealType, render: (v) => t.table.mealTypes[v] || v },
    { key: 'calories', label: t.table.calories, render: scaled('calories') },
    { key: 'protein', label: t.table.protein, render: scaled('protein') },
    { key: 'carbs', label: t.table.carbs, render: scaled('carbs') },
    { key: 'fat', label: t.table.fat, render: scaled('fat') },
    ...(isUserRole ? [{
      key: '_fav',
      label: '❤️',
      render: (_, row) => (
        <button
          className={`fav-row-btn ${favoriteIds.has(row.recipeId) ? 'favorited' : ''}`}
          onClick={() => toggleFavorite(row.recipeId)}
        >
          {favoriteIds.has(row.recipeId) ? '❤️' : '🤍'}
        </button>
      ),
    }] : []),
    {
      key: '_action',
      label: t.table.swapLabel,
      render: (_, row) => {
        const isCurrent = currentIds[row.mealType] === row.recipeId;
        return isCurrent
          ? <span className="current-meal-chip">{t.table.currentMeal}</span>
          : <button className="swap-row-btn" onClick={() => handleSwap(row)}>{t.table.swapTo[row.mealType]}</button>;
      },
    },
  ];

  return (
    <div className="page-layout">
      <Navbar />
      <RecipeModal
        recipe={selectedRecipe}
        onClose={() => setSelectedRecipe(null)}
        isFavorited={selectedRecipe ? favoriteIds.has(selectedRecipe.recipeId) : false}
        onToggleFavorite={toggleFavorite}
        scaleFactor={scaleInfo?.factor}
      />
      <main className="dashboard-main">
        {!profile ? (
          // Phase 1: show the questionnaire if no profile exists yet
          <section className="questionnaire">
            <h2>{t.dashboard.qTitle}</h2>
            <p className="q-subtitle">{t.dashboard.qSubtitle}</p>
            <form onSubmit={handleFormSubmit} className="q-form" noValidate>

              {/* Basic info */}
              <div className="q-section-title">📋 {t.dashboard.ageLabel} / {t.dashboard.weightLabel} / {t.dashboard.heightLabel}</div>
              <div className="q-row">
                <div className="field-group">
                  <label>{t.dashboard.ageLabel}</label>
                  <input name="age" type="number" value={form.age} onChange={handleFormChange} placeholder="25" />
                  {formErrors.age && <span className="error-msg">{formErrors.age}</span>}
                </div>
                <div className="field-group">
                  <label>{t.dashboard.weightLabel}</label>
                  <input name="weight" type="number" value={form.weight} onChange={handleFormChange} placeholder="70" />
                  {formErrors.weight && <span className="error-msg">{formErrors.weight}</span>}
                </div>
                <div className="field-group">
                  <label>{t.dashboard.heightLabel}</label>
                  <input name="height" type="number" value={form.height} onChange={handleFormChange} placeholder="170" />
                  {formErrors.height && <span className="error-msg">{formErrors.height}</span>}
                </div>
              </div>
              <div className="field-group">
                <label>{t.dashboard.sexLabel}</label>
                <select name="sex" value={form.sex} onChange={handleFormChange}>
                  <option value="" disabled>{t.dashboard.sexPlaceholder}</option>
                  {SEX_VALUES.map((s) => (
                    <option key={s} value={s}>{t.dashboard.sexes[s]}</option>
                  ))}
                </select>
                {formErrors.sex && <span className="error-msg">{formErrors.sex}</span>}
              </div>
              <div className="field-group">
                <label>{t.dashboard.goalLabel}</label>
                <select name="goal" value={form.goal} onChange={handleFormChange}>
                  {GOAL_VALUES.map((g) => (
                    <option key={g} value={g}>{t.dashboard.goals[g]}</option>
                  ))}
                </select>
              </div>
              <div className="field-group">
                <label>{t.dashboard.activityLabel}</label>
                <select name="activityLevel" value={form.activityLevel} onChange={handleFormChange}>
                  {ACTIVITY_LEVELS.map((level) => (
                    <option key={level} value={level}>{t.dashboard.activityLevels[level]}</option>
                  ))}
                </select>
              </div>

              {/* Allergies */}
              <div className="q-section-title">⚠️ {t.dashboard.allergiesTitle}</div>
              <p className="q-section-subtitle">{t.dashboard.allergiesSubtitle}</p>
              <div className="allergens-grid">
                {ALLERGEN_KEYS.map((key) => (
                  <label key={key} className={`allergen-chip ${form.allergies.includes(key) ? 'selected' : ''}`}>
                    <input
                      type="checkbox"
                      checked={form.allergies.includes(key)}
                      onChange={() => handleAllergyToggle(key)}
                    />
                    {t.dashboard.allergens[key]}
                  </label>
                ))}
              </div>

              {/* Dietary preferences */}
              <div className="q-section-title">🥗 {t.dashboard.preferencesTitle}</div>
              <label className="pref-toggle">
                <input type="checkbox" checked={form.vegetarianOnly} onChange={handleVegetarianToggle} />
                <span>{t.dashboard.vegetarianOnly}</span>
              </label>

              {formErrors.calories && (
                <p className="error-msg" role="alert">
                  {formErrors.calories}{' '}
                  <button type="button" className="ask-nutri-btn" onClick={() => askNutriAboutFloor({
                    ...form,
                    calories: calcCalories(Number(form.age), Number(form.weight), Number(form.height), form.goal, form.activityLevel, form.sex),
                  })}>{t.dashboard.askNutri}</button>
                </p>
              )}
              <button type="submit" className="submit-btn">{t.dashboard.submit}</button>
            </form>
            {floorChat && <AiChat profile={floorChat.profile} menu={null} prefill={floorChat.prefill} />}
          </section>
        ) : (
          // Phase 2: show the personalized menu once the profile is set
          <>
            <section className="menu-section">
              <div className="menu-header">
                <div>
                  <h2>{t.dashboard.menuTitle}</h2>
                  <p className="calories-info">
                    {t.dashboard.caloriesInfo}: <strong>{profile.calories}</strong> {t.dashboard.calories}
                    {' '}({t.dashboard.goals[profile.goal]})
                  </p>
                  {/* Summary chips showing active vegetarian and allergen filters */}
                  <div className="profile-chips">
                    {profile.vegetarianOnly && (
                      <span className="chip chip-green">🌱 {t.dashboard.vegetarianOnly}</span>
                    )}
                    {profile.allergies && profile.allergies.length > 0 && (
                      <span className="chip chip-orange">
                        ⚠️ {t.dashboard.profileAllergies}: {profile.allergies.map((a) => t.dashboard.allergens[a]).join(', ')}
                      </span>
                    )}
                  </div>
                </div>
                <div className="menu-actions">
                  {/* Save current displayed menu (including any swaps) to DB */}
                  {!loading && !fetchError && (displayedBreakfast || displayedLunch || displayedDinner) && (
                    <button className="save-menu-btn" onClick={handleSaveMenu}>
                      {menuSaved ? t.dashboard.menuSaved : t.dashboard.saveMenu}
                    </button>
                  )}
                  {/* Clear the profile and overrides so the user can fill the questionnaire again */}
                  <button className="recalc-btn" onClick={() => {
                    localStorage.removeItem(profileKey);
                    setProfile(null);
                    setRecipes([]);
                    setGeneratedMenu(null);
                    setOverrides({});
                    saveDailyMenu(null).catch(() => {});
                  }}>
                    {t.dashboard.recalc}
                  </button>
                </div>
              </div>

              {loading && <p className="loading-text">{t.dashboard.loading}</p>}
              {fetchError && (
                <p className="error-text">
                  {fetchError}
                  {fetchErrorCode === 'CALORIE_TARGET_TOO_LOW' && (
                    <>{' '}<button type="button" className="ask-nutri-btn" onClick={() => askNutriAboutFloor(profile)}>{t.dashboard.askNutri}</button></>
                  )}
                </p>
              )}
              {fetchErrorCode === 'CALORIE_TARGET_TOO_LOW' && floorChat && (
                <AiChat profile={floorChat.profile} menu={null} prefill={floorChat.prefill} />
              )}
              {/* Render one Card per meal slot, falling back to a placeholder if no recipe matches */}
              {scaleInfo && (
                <div className="scaled-info-banner">
                  ℹ️ התפריט מותאם לצרכיך — הקלוריות מחושבות לפי ×{scaleInfo.factor.toFixed(1)} מהמנה הסטנדרטית
                </div>
              )}
              {!loading && !fetchError && (
                <div className="cards-row">
                  {displayedBreakfast
                    ? <Card {...withFreshImage(displayedBreakfast)} onClick={() => setSelectedRecipe(displayedBreakfast)} />
                    : <NoMealCard label={t.table.mealTypes.breakfast} msg={t.dashboard.noRecipeForMeal} />}
                  {displayedLunch
                    ? <Card {...withFreshImage(displayedLunch)} onClick={() => setSelectedRecipe(displayedLunch)} />
                    : <NoMealCard label={t.table.mealTypes.lunch} msg={t.dashboard.noRecipeForMeal} />}
                  {displayedDinner
                    ? <Card {...withFreshImage(displayedDinner)} onClick={() => setSelectedRecipe(displayedDinner)} />
                    : <NoMealCard label={t.table.mealTypes.dinner} msg={t.dashboard.noRecipeForMeal} />}
                </div>
              )}
              {!loading && !fetchError && outOfRange && (
                <div className="swap-warning-banner" role="alert">
                  ⚠️ {(displayedTotal > targetCalories ? t.dashboard.swapWarningAbove : t.dashboard.swapWarningBelow)
                    .replace('{total}', displayedTotal)
                    .replace('{target}', targetCalories)
                    .replace('{diff}', Math.abs(displayedTotal - targetCalories))}{' '}
                  <button type="button" className="ask-nutri-btn" onClick={askNutriAboutSwap}>{t.dashboard.askNutri}</button>
                </div>
              )}
              <p className="menu-disclaimer">{t.dashboard.disclaimer}</p>
            </section>

            {/* Table listing all compatible recipes with nutritional data and swap controls */}
            <section className="table-section">
              <div className="table-section-header">
                <div>
                  <h3>{t.dashboard.tableTitle}</h3>
                  <p className="table-subtitle">
                    {scaleInfo
                      ? t.table.servingNoteScaled.replace('{factor}', scaleInfo.factor.toFixed(1))
                      : t.table.servingNoteStandard}
                  </p>
                </div>
                {isUserRole && (
                  <button
                    className={`filter-fav-btn ${showOnlyFavorites ? 'active' : ''}`}
                    onClick={() => setShowOnlyFavorites(v => !v)}
                  >
                    {showOnlyFavorites ? '❤️ מועדפים בלבד' : '🤍 הצג מועדפים'}
                  </button>
                )}
              </div>
              {loading
                ? <p className="loading-text">{t.dashboard.loading}</p>
                : tableRows.length === 0 && showOnlyFavorites
                ? <p className="loading-text">עוד לא סימנת מועדפים — לחצ/י ❤️ בטבלה כדי להוסיף</p>
                : <Table
                    columns={tableColumns}
                    rows={tableRows}
                    getRowClass={(row) => currentIds[row.mealType] === row.recipeId ? 'row-highlighted' : ''}
                  />}
            </section>

            {/* AI chat assistant — only shown after at least one meal card is available */}
            {!loading && !fetchError && (displayedBreakfast || displayedLunch || displayedDinner) && (
              <div ref={chatRef}>
                <AiChat
                  profile={profile}
                  menu={menu}
                  scaleFactor={scaleInfo?.factor ?? 1}
                  prefill={chatPrefill}
                />
              </div>
            )}
          </>
        )}
      </main>
      <Footer />
    </div>
  );
}

// Placeholder card displayed when no compatible recipe exists for a given meal slot
function NoMealCard({ label, msg }) {
  return (
    <div className="no-meal-card">
      <div className="no-meal-label">{label}</div>
      <p>{msg}</p>
    </div>
  );
}
