import React, { useState, useEffect, useRef } from 'react';
import { streamChat } from '../services/aiService';
import { useLanguage } from '../context/LanguageContext';
import './AiChat.css';

const UI = {
  he: {
    title: 'עוזר התזונה החכם',
    placeholder: 'שאל שאלה על התפריט שלך...',
    send: 'שלח',
    error: 'אירעה שגיאה. נסה שוב.',
    rateLimitBusy: 'נוטרי עמוס כרגע. המתינו כמה שניות ונסו שוב.',
    rateLimitDaily: 'נוטרי הגיע למכסת השימוש היומית. אפשר לנסות שוב בעוד {min} דקות, או לפנות לתזונאי בצ\'אט החי.',
    disclaimer: 'נוטרי הוא עוזר מבוסס בינה מלאכותית ועלול לטעות. התשובות אינן ייעוץ רפואי; לשאלות אישיות פנו לתזונאי בצ\'אט החי.',
    suggestions: [
      'הסבר לי על הערכים התזונתיים של התפריט שלי',
      'האם יש חלבון מספק בתפריט הנוכחי?',
      'הצע לי תחליף בריא לאחת הארוחות',
    ],
  },
  en: {
    title: 'Smart Nutrition Assistant',
    placeholder: 'Ask a question about your menu...',
    send: 'Send',
    error: 'An error occurred. Please try again.',
    rateLimitBusy: 'Nutri is busy right now. Please wait a few seconds and try again.',
    rateLimitDaily: 'Nutri has reached its daily usage limit. Try again in {min} minutes, or contact the nutritionist in the live chat.',
    disclaimer: 'Nutri is an AI assistant and can make mistakes. Answers are not medical advice; for personal questions, contact the nutritionist in the live chat.',
    suggestions: [
      'Explain the nutritional values of my menu',
      'Is there enough protein in the current menu?',
      'Suggest a healthy alternative for one of the meals',
    ],
  },
};

// menu: displayed meals, or null when no menu was built (calorie target below the minimum).
// scaleFactor: the factor the dashboard displays. prefill: { text, id } — sent automatically when it changes.
export default function AiChat({ profile, menu, scaleFactor = 1, prefill = null }) {
  const { lang } = useLanguage();
  const ui = UI[lang] || UI.he;

  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);

  const messagesRef = useRef([]);
  const bottomRef = useRef(null);
  const profileRef = useRef(profile);
  const menuRef = useRef(menu);
  const scaleRef = useRef(scaleFactor);

  useEffect(() => { messagesRef.current = messages; }, [messages]);
  useEffect(() => { profileRef.current = profile; }, [profile]);
  useEffect(() => { menuRef.current = menu; }, [menu]);
  useEffect(() => { scaleRef.current = scaleFactor; }, [scaleFactor]);

  // Send a pre-filled question (e.g. from the "Ask Nutri" buttons) whenever a new one arrives
  useEffect(() => {
    if (prefill?.text) sendMessage(prefill.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill]);

  useEffect(() => {
    if (messages.length > 0) {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages]);

  // Only recipe ids are sent; the server reloads recipes and calories from the DB
  function mealRefs(currentMenu) {
    if (!currentMenu) return null;
    const ref = (recipe) => (recipe?.recipeId ? { recipeId: recipe.recipeId } : null);
    return { breakfast: ref(currentMenu.breakfast), lunch: ref(currentMenu.lunch), dinner: ref(currentMenu.dinner) };
  }

  async function sendMessage(text, currentProfile = profileRef.current, currentMenu = menuRef.current) {
    if (isStreaming) return;

    const history = [...messagesRef.current, { role: 'user', content: text }];
    setMessages([...history, { role: 'assistant', content: '' }]);
    setInput('');
    setIsStreaming(true);

    await streamChat(
      { profile: currentProfile, meals: mealRefs(currentMenu), scaleFactor: scaleRef.current, messages: history, lang },
      (chunk) => {
        setMessages((prev) => {
          const updated = [...prev];
          const last = updated.length - 1;
          updated[last] = { ...updated[last], content: updated[last].content + chunk };
          return updated;
        });
      },
      () => setIsStreaming(false),
      (errMsg, errObj) => {
        setIsStreaming(false);
        const isRateLimit = errObj?.code === 'RATE_LIMIT_EXCEEDED' || (typeof errMsg === 'string' && (
          errMsg.includes('RATE_LIMIT') ||
          errMsg.includes('rate limit') ||
          errMsg.includes('quota')
        ));
        // Token-per-minute limit clears in seconds; the daily request limit needs minutes
        const daily = errObj?.details?.limit === 'requests';
        const displayMsg = !isRateLimit
          ? ui.error
          : daily
          ? ui.rateLimitDaily.replace('{min}', Math.max(1, Math.ceil((errObj.details.retryAfterSeconds || 900) / 60)))
          : ui.rateLimitBusy;
        setMessages((prev) => {
          const updated = [...prev];
          const last = updated.length - 1;
          if (!updated[last].content) {
            updated[last] = { ...updated[last], content: displayMsg };
          }
          return updated;
        });
      }
    );
  }

  function handleSubmit(e) {
    e.preventDefault();
    if (!input.trim() || isStreaming) return;
    sendMessage(input.trim(), profile, menu);
  }

  const isEmpty = messages.length === 0;

  return (
    <section className="ai-chat-section">
      <div className="ai-chat-header-bar">
        <span className="ai-icon">🤖</span>
        <span className="ai-title">{ui.title}</span>
      </div>

      <div className="ai-chat-body">
        {messages.map((msg, i) => (
          <div key={i} className={`chat-bubble chat-bubble-${msg.role}`}>
            {msg.content
              ? msg.content
              : msg.role === 'assistant' && isStreaming && i === messages.length - 1
              ? <span className="typing-indicator"><span /><span /><span /></span>
              : null}
          </div>
        ))}
        <div ref={bottomRef} />
      </div>

      {isEmpty && !isStreaming && menu && (
        <div className="ai-suggestions">
          {ui.suggestions.map((s, i) => (
            <button key={i} className="suggestion-chip" onClick={() => sendMessage(s, profile, menu)}>
              {s}
            </button>
          ))}
        </div>
      )}

      <form onSubmit={handleSubmit} className="ai-input-row" dir={lang === 'he' ? 'rtl' : 'ltr'}>
        <input
          className="ai-input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={ui.placeholder}
          disabled={isStreaming}
        />
        <button type="submit" className="ai-send-btn" disabled={isStreaming || !input.trim()}>
          {isStreaming ? '⏳' : ui.send}
        </button>
      </form>
      <p className="ai-disclaimer" dir={lang === 'he' ? 'rtl' : 'ltr'}>{ui.disclaimer}</p>
    </section>
  );
}
