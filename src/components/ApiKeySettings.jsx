import React, { useState, useRef, useEffect } from 'react';
import { COLORS, FONTS } from '../constants.js';

/**
 * Header gear button + popover for pasting a personal OpenAlex API key.
 * Key stays in this browser (localStorage) and is sent only to OpenAlex.
 */
export default function ApiKeySettings({
  userApiKey,
  setUserApiKey,
  keyStatus,       // null | 'checking' | 'valid' | 'invalid'
  keyCredits,      // number | null — credits_remaining if available
  keyRemainingUsd, // number | null — daily_remaining_usd if available
  onClear,
}) {
  const [open, setOpen]       = useState(false);
  const [showKey, setShowKey] = useState(false);
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    function onDocClick(e) {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    }
    function onEsc(e) {
      if (e.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onEsc);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onEsc);
    };
  }, [open]);

  const statusLine = (() => {
    if (!userApiKey) {
      return 'Running on the shared free tier. Add your own key for a higher personal usage limit.';
    }
    if (keyStatus === 'checking') return 'Checking key…';
    if (keyStatus === 'invalid') {
      return "This key doesn't look valid — double-check it at openalex.org/settings/api";
    }
    if (keyStatus === 'valid') {
      if (typeof keyCredits === 'number') {
        return `✓ Key active — ${keyCredits.toLocaleString()} credits remaining today`;
      }
      if (typeof keyRemainingUsd === 'number') {
        return `✓ Key active — $${keyRemainingUsd.toFixed(2)} remaining today`;
      }
      return '✓ Key active';
    }
    return 'Checking key…';
  })();

  const statusColor =
    keyStatus === 'valid'   ? COLORS.green :
    keyStatus === 'invalid' ? COLORS.red :
    COLORS.textMuted;

  const s = {
    wrap: { position: 'relative' },
    gearBtn: {
      display: 'flex',
      alignItems: 'center',
      gap: 6,
      padding: '4px 8px',
      backgroundColor: open ? `${COLORS.blue}18` : 'transparent',
      border: `1px solid ${open ? `${COLORS.blue}50` : COLORS.border2}`,
      borderRadius: 5,
      color: open ? COLORS.blueLight : COLORS.textMuted,
      fontFamily: FONTS.sans,
      fontSize: 11,
      cursor: 'pointer',
      transition: 'all 0.15s',
    },
    popover: {
      position: 'absolute',
      top: 'calc(100% + 8px)',
      right: 0,
      width: 320,
      padding: '14px 14px 12px',
      backgroundColor: COLORS.surface1,
      border: `1px solid ${COLORS.border2}`,
      borderRadius: 8,
      boxShadow: '0 8px 28px rgba(0,0,0,0.55)',
      zIndex: 500,
    },
    title: {
      fontSize: 12,
      fontWeight: 600,
      color: COLORS.textPrimary,
      fontFamily: FONTS.sans,
      marginBottom: 10,
    },
    inputRow: {
      display: 'flex',
      gap: 6,
      marginBottom: 8,
    },
    input: {
      flex: 1,
      padding: '7px 10px',
      backgroundColor: COLORS.surface2,
      border: `1px solid ${COLORS.border2}`,
      borderRadius: 5,
      color: COLORS.textPrimary,
      fontFamily: FONTS.mono,
      fontSize: 11,
      outline: 'none',
      minWidth: 0,
    },
    toggleBtn: {
      padding: '0 10px',
      backgroundColor: COLORS.surface2,
      border: `1px solid ${COLORS.border2}`,
      borderRadius: 5,
      color: COLORS.textMuted,
      fontFamily: FONTS.sans,
      fontSize: 10,
      cursor: 'pointer',
      whiteSpace: 'nowrap',
    },
    link: {
      display: 'inline-block',
      fontSize: 11,
      color: COLORS.blue,
      fontFamily: FONTS.sans,
      textDecoration: 'none',
      marginBottom: 10,
    },
    status: {
      fontSize: 11,
      color: statusColor,
      fontFamily: FONTS.sans,
      lineHeight: 1.45,
      marginBottom: 10,
    },
    privacy: {
      fontSize: 10,
      color: COLORS.textMuted,
      fontFamily: FONTS.sans,
      lineHeight: 1.45,
      marginBottom: 12,
    },
    clearBtn: {
      width: '100%',
      padding: '6px 0',
      backgroundColor: 'transparent',
      border: `1px solid ${COLORS.border2}`,
      borderRadius: 5,
      color: COLORS.textSecondary,
      fontFamily: FONTS.sans,
      fontSize: 11,
      cursor: userApiKey ? 'pointer' : 'not-allowed',
      opacity: userApiKey ? 1 : 0.4,
    },
  };

  return (
    <div ref={wrapRef} style={s.wrap}>
      <button
        type="button"
        style={s.gearBtn}
        onClick={() => setOpen(v => !v)}
        aria-label="OpenAlex API key settings"
        aria-expanded={open}
      >
        <span aria-hidden="true">⚙</span>
        API key
      </button>

      {open && (
        <div style={s.popover} role="dialog" aria-label="OpenAlex API key">
          <div style={s.title}>Your OpenAlex API key</div>

          <div style={s.inputRow}>
            <input
              type={showKey ? 'text' : 'password'}
              value={userApiKey}
              onChange={e => setUserApiKey(e.target.value)}
              placeholder="Paste your key…"
              autoComplete="off"
              spellCheck={false}
              style={s.input}
            />
            <button
              type="button"
              style={s.toggleBtn}
              onClick={() => setShowKey(v => !v)}
            >
              {showKey ? 'Hide' : 'Show'}
            </button>
          </div>

          <a
            href="https://openalex.org/settings/api"
            target="_blank"
            rel="noreferrer"
            style={s.link}
          >
            Get a free key → openalex.org/settings/api
          </a>

          <div style={s.status}>{statusLine}</div>

          <p style={s.privacy}>
            Your key stays in this browser and is sent only to OpenAlex — there is no
            server here to send it to.
          </p>

          <button
            type="button"
            style={s.clearBtn}
            disabled={!userApiKey}
            onClick={() => {
              onClear();
              setShowKey(false);
            }}
          >
            Clear key
          </button>
        </div>
      )}
    </div>
  );
}
