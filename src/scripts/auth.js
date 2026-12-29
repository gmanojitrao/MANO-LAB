/**
 * MANO-LAB Unified Authentication & Multi-Tenant Access Control System
 * Subtle Google Sign-In with strict view isolation and fine-grained section permissions.
 * What each account may use is decided on the server (functions/_lib/access.js).
 */

(function () {
  'use strict';

  const GOOGLE_CLIENT_ID = '641612906961-0udfabvsrp1g8vto9uq9qvntd6jaa3er.apps.googleusercontent.com';
  const STORAGE_KEY_USER = 'mano_auth_user';
  const STORAGE_KEY_CLIENT_ID = 'mano_google_client_id';
  const STORAGE_KEY_AI_PROXY = 'mano_ai_proxy';

  // --- SERVER-SIDE AI KEYS (Cloudflare Pages Function /api/gemini) ---
  // The real Gemini keys live in a Cloudflare secret. Pages put this placeholder in their key
  // pool; any Gemini request made with it is rerouted to /api/gemini, which adds the real key
  // on the server after checking the signed-in session. The browser never sees a key.
  const PROXY_KEY = 'MANO_PROXY';
  const GEMINI_HOST = 'https://generativelanguage.googleapis.com/';
  const builtinGeminiKeys = window.MANO_BUILTIN_GEMINI_KEYS || [];
  window.MANO_BUILTIN_GEMINI_KEYS = builtinGeminiKeys;
  window.MANO_PROXY_KEY = PROXY_KEY;

  function setAiProxyEnabled(enabled) {
    builtinGeminiKeys.length = 0;
    if (enabled) builtinGeminiKeys.push(PROXY_KEY);
    try {
      if (enabled) localStorage.setItem(STORAGE_KEY_AI_PROXY, '1');
      else localStorage.removeItem(STORAGE_KEY_AI_PROXY);
    } catch (e) {}
    window.dispatchEvent(new CustomEvent('mano-ai-keys-changed', { detail: { enabled: !!enabled } }));
  }
  try {
    if (localStorage.getItem(STORAGE_KEY_AI_PROXY) === '1' && builtinGeminiKeys.length === 0) {
      builtinGeminiKeys.push(PROXY_KEY);
    }
  } catch (e) {}

  if (window.fetch && !window.fetch.__manoProxy) {
    const nativeFetch = window.fetch.bind(window);
    const proxiedFetch = function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.startsWith(GEMINI_HOST) && url.includes('key=' + PROXY_KEY)) {
        const u = new URL(url);
        u.searchParams.delete('key');
        const opts = Object.assign({}, init || {}, { credentials: 'same-origin' });
        return nativeFetch('/api/gemini' + u.pathname + u.search, opts);
      }
      return nativeFetch(input, init);
    };
    proxiedFetch.__manoProxy = true;
    window.fetch = proxiedFetch;
  }

  // Server-side session state ({ signedIn, email, owner, ai }) or null when no server is available
  let serverSession = null;

  // Keep the remembered user's owner flag in step with the server's answer
  function adoptServerSession(data) {
    serverSession = data;
    setAiProxyEnabled(!!data.ai);
    try {
      const u = JSON.parse(localStorage.getItem(STORAGE_KEY_USER) || 'null');
      if (u && data.signedIn && data.email === u.email && !!u.owner !== !!data.owner) {
        u.owner = !!data.owner;
        localStorage.setItem(STORAGE_KEY_USER, JSON.stringify(u));
      }
    } catch (e) {}
  }

  async function refreshServerSession() {
    try {
      const res = await fetch('/api/session', { credentials: 'same-origin', headers: { accept: 'application/json' } });
      const type = res.headers.get('content-type') || '';
      if (!res.ok || !type.includes('application/json')) return null; // e.g. local Python server
      adoptServerSession(await res.json());
      return serverSession;
    } catch (e) {
      return null;
    }
  }

  async function startServerSession(credential) {
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ credential })
      });
      const type = res.headers.get('content-type') || '';
      if (!type.includes('application/json')) return null;
      const data = await res.json();
      if (!res.ok) {
        const why = (data && data.error && data.error.message) || ('error ' + res.status);
        console.warn('Server sign-in failed:', why);
        alert('Sign-in did not finish: ' + why + '\n\nPlease try signing in again.');
        return null;
      }
      adoptServerSession(data);
      return data;
    } catch (e) {
      return null;
    }
  }

  function safeNextPath() {
    try {
      const next = new URLSearchParams(window.location.search).get('next') || '';
      return next.startsWith('/') && !next.startsWith('//') ? next : '';
    } catch (e) {
      return '';
    }
  }

  // Owner = what the server said (remembered with the signed-in user until the server replies again)
  function isAdmin(user) {
    const u = user || getUser();
    if (!u || !u.email) return false;
    if (serverSession && serverSession.signedIn) return !!serverSession.owner && serverSession.email === u.email;
    return !!u.owner;
  }

  function getUser() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY_USER) || 'null');
    } catch (e) {
      return null;
    }
  }

  function setUser(u) {
    if (u) {
      localStorage.setItem(STORAGE_KEY_USER, JSON.stringify(u));
    } else {
      localStorage.removeItem(STORAGE_KEY_USER);
    }
  }

  // Private app keys the server says this account may open ('doclens', 'slides', 'story')
  function serverApps() {
    return (serverSession && serverSession.signedIn && serverSession.apps) || [];
  }

  // The hidden door: an ordinary-looking element (data-mano-door) that opens the corner only for
  // accounts the owner approved. For everyone else it stays a plain badge and does nothing.
  function wireDoors() {
    document.querySelectorAll('[data-mano-door]').forEach((el) => {
      if (el.__manoDoor) return;
      el.__manoDoor = true;
      el.addEventListener('click', async (e) => {
        // Always handle the click ourselves: the session may still be loading when someone clicks
        e.preventDefault();
        e.stopPropagation();
        let s = serverSession;
        if (!s || !s.signedIn) s = (await refreshServerSession()) || s;
        const door = s && s.signedIn && s.door;
        if (door && door.startsWith('/') && !door.startsWith('//')) {
          window.location.assign(door);
        } else {
          const link = el.closest('a[href]');
          if (link) window.location.assign(link.href); // behave like the normal logo link
        }
      });
    });
  }

  // --- STYLES INJECTION ---
  function injectStyles() {
    if (document.getElementById('mano-auth-styles')) return;
    const style = document.createElement('style');
    style.id = 'mano-auth-styles';
    style.textContent = `
      .mano-auth-wrap {
        position: relative;
        display: inline-flex;
        align-items: center;
        font-family: 'Plus Jakarta Sans', -apple-system, sans-serif;
      }
      .mano-btn-signin {
        display: inline-flex;
        align-items: center;
        gap: 0.5rem;
        background: #ffffff;
        color: #1c1917;
        border: 1px solid #e7e2d9;
        padding: 0.45rem 0.85rem;
        border-radius: 9999px;
        font-size: 0.82rem;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.2s ease;
        box-shadow: 0 1px 3px rgba(0,0,0,0.05);
      }
      .mano-btn-signin:hover {
        background: #f5f2ea;
        border-color: #d8d0c2;
      }
      .mano-user-pill {
        display: inline-flex;
        align-items: center;
        gap: 0.5rem;
        background: #ffffff;
        border: 1px solid #e7e2d9;
        padding: 0.3rem 0.65rem 0.3rem 0.35rem;
        border-radius: 9999px;
        cursor: pointer;
        transition: all 0.2s ease;
        user-select: none;
        box-shadow: 0 1px 3px rgba(0,0,0,0.05);
      }
      .mano-user-pill:hover {
        background: #f5f2ea;
        border-color: #d8d0c2;
      }
      .mano-user-avatar {
        width: 1.65rem;
        height: 1.65rem;
        border-radius: 9999px;
        object-fit: cover;
      }
      .mano-user-name {
        font-size: 0.82rem;
        font-weight: 600;
        color: #1c1917;
        max-width: 110px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .mano-dropdown-menu {
        position: absolute;
        top: calc(100% + 0.6rem);
        right: 0;
        width: 270px;
        background: #ffffff;
        border: 1px solid #e7e2d9;
        border-radius: 0.85rem;
        box-shadow: 0 12px 32px rgba(60, 50, 40, 0.12);
        padding: 0.5rem;
        display: none;
        flex-direction: column;
        gap: 0.25rem;
        z-index: 1000;
        backdrop-filter: blur(16px);
      }
      .mano-dropdown-menu.show {
        display: flex;
        animation: manoFadeIn 0.15s ease-out;
      }
      @keyframes manoFadeIn {
        from { opacity: 0; transform: translateY(-6px); }
        to { opacity: 1; transform: translateY(0); }
      }
      .mano-dropdown-header {
        padding: 0.65rem 0.75rem 0.5rem;
        border-bottom: 1px solid #ede8df;
        margin-bottom: 0.25rem;
      }
      .mano-dropdown-user-name {
        font-size: 0.85rem;
        font-weight: 700;
        color: #1c1917;
        line-height: 1.2;
      }
      .mano-dropdown-user-email {
        font-size: 0.72rem;
        color: #78716c;
        font-family: 'JetBrains Mono', monospace;
        margin-top: 0.15rem;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .mano-dropdown-role-badge {
        display: inline-block;
        font-size: 0.65rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.5px;
        padding: 0.15rem 0.45rem;
        border-radius: 9999px;
        margin-top: 0.35rem;
      }
      .mano-dropdown-role-badge.admin {
        background: rgba(180, 83, 9, 0.12);
        color: #b45309;
        border: 1px solid rgba(180, 83, 9, 0.25);
      }
      .mano-dropdown-role-badge.member {
        background: rgba(46, 125, 91, 0.12);
        color: #2e7d5b;
        border: 1px solid rgba(46, 125, 91, 0.25);
      }
      .mano-dropdown-role-badge.visitor {
        background: rgba(120, 113, 108, 0.12);
        color: #78716c;
        border: 1px solid rgba(120, 113, 108, 0.25);
      }
      .mano-dropdown-section-title {
        font-size: 0.68rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: #78716c;
        padding: 0.35rem 0.75rem 0.15rem;
      }
      .mano-menu-item {
        display: flex;
        align-items: center;
        gap: 0.65rem;
        padding: 0.55rem 0.75rem;
        border-radius: 0.5rem;
        color: #44403c;
        font-size: 0.82rem;
        font-weight: 500;
        text-decoration: none;
        background: transparent;
        border: none;
        width: 100%;
        text-align: left;
        cursor: pointer;
        transition: all 0.15s ease;
      }
      .mano-menu-item:hover {
        background: #f5f2ea;
        color: #1c1917;
      }
      .mano-menu-item.logout {
        color: #c25e38;
        border-top: 1px solid #ede8df;
        margin-top: 0.25rem;
        padding-top: 0.6rem;
      }
      .mano-menu-item.logout:hover {
        background: rgba(194, 94, 56, 0.1);
        color: #c25e38;
      }

      /* Modal Styling */
      .mano-modal-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(28, 25, 23, 0.6);
        backdrop-filter: blur(6px);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 9999;
        padding: 1rem;
      }
      .mano-modal-backdrop.hidden {
        display: none;
      }
      .mano-modal-card {
        background: #ffffff;
        border: 1px solid #e7e2d9;
        color: #1c1917;
        border-radius: 1.25rem;
        width: 100%;
        max-width: 540px;
        box-shadow: 0 20px 48px rgba(60, 50, 40, 0.16);
        overflow: hidden;
        animation: manoScaleIn 0.2s ease-out;
      }
      @keyframes manoScaleIn {
        from { opacity: 0; transform: scale(0.96); }
        to { opacity: 1; transform: scale(1); }
      }
      .mano-modal-header {
        padding: 1.25rem 1.5rem;
        border-bottom: 1px solid #ede8df;
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
      .mano-modal-title {
        font-size: 1.05rem;
        font-weight: 700;
        color: #1c1917;
      }
      .mano-modal-close {
        background: transparent;
        border: none;
        color: #78716c;
        font-size: 1.3rem;
        cursor: pointer;
        padding: 0.25rem 0.5rem;
        border-radius: 0.35rem;
      }
      .mano-modal-close:hover {
        color: #1c1917;
        background: #f5f2ea;
      }
      .mano-modal-body {
        padding: 1.5rem;
        max-height: 75vh;
        overflow-y: auto;
      }
      .mano-form-group {
        margin-bottom: 1.15rem;
      }
      .mano-label {
        display: block;
        font-size: 0.8rem;
        font-weight: 600;
        color: #44403c;
        margin-bottom: 0.4rem;
      }
      .mano-input {
        width: 100%;
        padding: 0.65rem 0.85rem;
        background: #faf8f5;
        border: 1px solid #e7e2d9;
        border-radius: 0.6rem;
        color: #1c1917;
        font-size: 0.85rem;
        font-family: inherit;
        outline: none;
        transition: border-color 0.15s;
        box-sizing: border-box;
      }
      .mano-input:focus {
        border-color: #c25e38;
      }
      .mano-checkbox-group {
        display: grid;
        grid-template-columns: 1fr;
        gap: 0.65rem;
        margin-top: 0.5rem;
      }
      .mano-checkbox-card {
        display: flex;
        align-items: flex-start;
        gap: 0.65rem;
        background: #faf8f5;
        border: 1px solid #e7e2d9;
        padding: 0.65rem 0.85rem;
        border-radius: 0.65rem;
        cursor: pointer;
        transition: all 0.15s ease;
      }
      .mano-checkbox-card:hover {
        background: #f5f2ea;
        border-color: #c25e38;
      }
      .mano-checkbox-title {
        font-size: 0.82rem;
        font-weight: 700;
        color: #1c1917;
      }
      .mano-checkbox-desc {
        font-size: 0.72rem;
        color: #78716c;
        line-height: 1.3;
        margin-top: 0.15rem;
      }
      .mano-btn-primary {
        background: #1c1917;
        color: #fff;
        border: none;
        padding: 0.7rem 1.25rem;
        border-radius: 0.6rem;
        font-size: 0.85rem;
        font-weight: 700;
        cursor: pointer;
        transition: background 0.15s;
      }
      .mano-btn-primary:hover {
        background: #c25e38;
      }
      .mano-user-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0.75rem 0.85rem;
        background: #faf8f5;
        border: 1px solid #e7e2d9;
        border-radius: 0.65rem;
        margin-bottom: 0.5rem;
      }
      .mano-user-info-text {
        font-size: 0.82rem;
        color: #f1f5f9;
        font-weight: 700;
      }
      .mano-user-badges {
        display: flex;
        flex-wrap: wrap;
        gap: 0.35rem;
        margin-top: 0.3rem;
      }
      .mano-badge {
        font-size: 0.65rem;
        font-family: 'JetBrains Mono', monospace;
        padding: 0.15rem 0.45rem;
        border-radius: 9999px;
        background: rgba(59, 130, 246, 0.15);
        color: #60a5fa;
        border: 1px solid rgba(59, 130, 246, 0.3);
      }
      .mano-badge.admin {
        background: rgba(250, 204, 21, 0.15);
        color: #facc15;
        border-color: rgba(250, 204, 21, 0.3);
      }
      .mano-btn-revoke {
        background: transparent;
        border: 1px solid rgba(239, 68, 68, 0.35);
        color: #f87171;
        font-size: 0.72rem;
        padding: 0.3rem 0.6rem;
        border-radius: 0.4rem;
        cursor: pointer;
      }
      .mano-btn-revoke:hover {
        background: rgba(239, 68, 68, 0.15);
      }

    `;
    document.head.appendChild(style);
  }

  // --- GOOGLE IDENTITY SERVICES LOADER ---
  function loadGoogleGIS() {
    if (document.getElementById('google-gis-script')) return;
    const script = document.createElement('script');
    script.id = 'google-gis-script';
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () => {
      initGoogleGIS();
    };
    document.head.appendChild(script);
  }

  function initGoogleGIS() {
    if (!window.google || !google.accounts || !google.accounts.id) return;
    const clientId = localStorage.getItem(STORAGE_KEY_CLIENT_ID) || GOOGLE_CLIENT_ID;
    try {
      google.accounts.id.initialize({
        client_id: clientId,
        callback: handleGoogleCredentialResponse,
        auto_select: false
      });
    } catch (e) {
      console.warn('Google GIS Init:', e);
    }
  }

  function handleGoogleCredentialResponse(response) {
    try {
      const base64Url = response.credential.split('.')[1];
      const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
      const jsonPayload = decodeURIComponent(atob(base64).split('').map(c => {
        return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
      }).join(''));
      const data = JSON.parse(jsonPayload);

      const userObj = {
        email: data.email.toLowerCase(),
        name: data.name,
        picture: data.picture,
        sub: data.sub,
        authTime: Date.now()
      };
      setUser(userObj);
      renderAuthSlot();
      closeSignInModal();

      if (window.onManoAuthChanged) {
        window.onManoAuthChanged(userObj);
      }

      // Let the server verify the Google token and open a real session (private apps, AI keys)
      startServerSession(response.credential).then((s) => {
        if (!s && serverSession === null) {
          // server reachable but refused (alert already shown): don't pretend to be signed in
          fetch('/api/session', { credentials: 'same-origin' }).then((r) => r.ok && (r.headers.get('content-type') || '').includes('json') ? r.json() : null).then((now) => {
            if (now && !now.signedIn) { setUser(null); renderAuthSlot(); }
          }).catch(() => {});
          return;
        }
        renderAuthSlot();
        if (s && window.onManoAuthChanged) window.onManoAuthChanged(getUser());
        const next = safeNextPath();
        if (next) window.location.assign(next);
      });
    } catch (e) {
      alert('Sign-in error: ' + e.message);
    }
  }

  function renderGoogleButton(target) {
    const el = typeof target === 'string' ? document.getElementById(target) : target;
    if (!el) return;

    const tryMount = () => {
      if (window.google && google.accounts && google.accounts.id) {
        initGoogleGIS();
        el.innerHTML = '';
        try {
          google.accounts.id.renderButton(el, {
            theme: 'filled_black',
            size: 'large',
            shape: 'pill',
            text: 'continue_with',
            logo_alignment: 'left',
            width: 280
          });
        } catch (e) {}
      } else {
        setTimeout(tryMount, 200);
      }
    };
    tryMount();
  }

  // --- RENDER HEADER AUTH SLOT ---
  function escapeText(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function renderAuthSlot() {
    const user = getUser();
    const userIsAdmin = isAdmin(user);

    // Owner-only elements on a page (hidden for everyone else)
    document.querySelectorAll('[data-owner-only="true"]').forEach(el => {
      el.style.display = userIsAdmin ? '' : 'none';
    });
    wireDoors();

    const slot = document.getElementById('mano-auth-btn-slot');
    if (!slot) return;

    if (!user) {
      slot.innerHTML = `
        <div class="mano-auth-wrap">
          <button onclick="ManoAuth.openSignInModal()" class="mano-btn-signin">
            <svg width="14" height="14" viewBox="0 0 24 24">
              <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
              <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
              <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/>
              <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/>
            </svg>
            <span>Sign In</span>
          </button>
        </div>
      `;
    } else {
      const apps = (serverSession && serverSession.signedIn && serverSession.appLinks) || [];
      const roleBadge = userIsAdmin
        ? '<span class="mano-dropdown-role-badge admin">OWNER</span>'
        : '';

      slot.innerHTML = `
        <div class="mano-auth-wrap">
          <div class="mano-user-pill" onclick="ManoAuth.toggleUserDropdown(event)">
            <img src="${escapeText(user.picture || 'https://www.gravatar.com/avatar?d=mp')}" class="mano-user-avatar" alt="" referrerpolicy="no-referrer">
            <span class="mano-user-name">${escapeText(user.name ? user.name.split(' ')[0] : 'User')}</span>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: #94a3b8;"><polyline points="6 9 12 15 18 9"/></svg>
          </div>

          <div class="mano-dropdown-menu" id="mano-user-dropdown">
            <div class="mano-dropdown-header">
              <div class="mano-dropdown-user-name">${escapeText(user.name || 'User')}</div>
              <div class="mano-dropdown-user-email">${escapeText(user.email)}</div>
              ${roleBadge}
            </div>

            ${apps.length ? `
              <div class="mano-dropdown-section-title">Your apps</div>
              ${apps.map(s => `
                <a href="${escapeText(s.url)}" class="mano-menu-item">
                  <span>${escapeText(s.icon)}</span>
                  <span>${escapeText(s.label)}</span>
                </a>
              `).join('')}
            ` : ''}

            ${serverSession && serverSession.signedIn && serverSession.door ? `
              <div class="mano-dropdown-section-title">Private</div>
              <a href="${escapeText(serverSession.door)}" class="mano-menu-item" style="font-weight: 700;">
                <span>🌙</span>
                <span>The Corner</span>
              </a>
            ` : ''}

            ${userIsAdmin ? `
              <div class="mano-dropdown-section-title">Owner</div>
              <a href="/console/" class="mano-menu-item">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                <span>Access control</span>
              </a>
            ` : ''}

            <button onclick="ManoAuth.signOut()" class="mano-menu-item logout">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      `;
    }

    if (window.lucide) lucide.createIcons();
  }

  function toggleUserDropdown(e) {
    if (e) e.stopPropagation();
    const menu = document.getElementById('mano-user-dropdown');
    if (menu) {
      menu.classList.toggle('show');
    }
  }

  // Close dropdown on outside click
  document.addEventListener('click', (e) => {
    const menu = document.getElementById('mano-user-dropdown');
    if (menu && menu.classList.contains('show')) {
      if (!e.target.closest('.mano-auth-wrap')) {
        menu.classList.remove('show');
      }
    }
  });

  // --- SIGN IN MODAL ---
  function openSignInModal() {
    let modal = document.getElementById('mano-signin-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'mano-signin-modal';
      modal.className = 'mano-modal-backdrop';
      modal.innerHTML = `
        <div class="mano-modal-card">
          <div class="mano-modal-header">
            <div class="mano-modal-title">Sign In with Google</div>
            <button onclick="ManoAuth.closeSignInModal()" class="mano-modal-close">&times;</button>
          </div>
          <div class="mano-modal-body" style="text-align: center; padding: 1.5rem;">
            <p style="font-size: 0.88rem; color: #78716c; margin-bottom: 1.5rem; line-height: 1.5;">
              Sign in securely with your Google account to access your workspace preferences and authorized sessions.
            </p>

            <div id="mano-gis-button-mount" style="display: flex; justify-content: center; margin: 1rem 0;"></div>
          </div>
        </div>
      `;
      document.body.appendChild(modal);
    }

    modal.classList.remove('hidden');

    const mountGISButton = () => {
      if (window.google && google.accounts && google.accounts.id) {
        initGoogleGIS();
        const btnMount = document.getElementById('mano-gis-button-mount');
        if (btnMount && btnMount.children.length === 0) {
          try {
            google.accounts.id.renderButton(btnMount, {
              theme: 'filled_black',
              size: 'large',
              shape: 'pill',
              text: 'signin_with',
              width: 260
            });
          } catch (e) {}
        }
      } else {
        setTimeout(mountGISButton, 200);
      }
    };
    mountGISButton();
  }

  function closeSignInModal() {
    const modal = document.getElementById('mano-signin-modal');
    if (modal) modal.classList.add('hidden');
  }

  function signOut() {
    setUser(null);
    serverSession = null;
    setAiProxyEnabled(false);
    fetch('/api/session', { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
    renderAuthSlot();
    const menu = document.getElementById('mano-user-dropdown');
    if (menu) menu.classList.remove('show');

    if (window.onManoAuthChanged) {
      window.onManoAuthChanged(null);
    }
  }

  // --- INIT ---
  async function syncWithServer() {
    const s = await refreshServerSession();
    if (!s) return; // no server (local Python engine or offline): keep local behaviour
    const local = getUser();
    // A sign-in from before server sessions existed (or an expired one): ask to sign in again
    if (local && !s.signedIn) {
      setUser(null);
      if (window.onManoAuthChanged) window.onManoAuthChanged(null);
    }
    renderAuthSlot();
    if (local && s.signedIn && window.onManoAuthChanged) window.onManoAuthChanged(getUser());
    const params = new URLSearchParams(window.location.search);
    if (params.get('signin') === '1') {
      if (!s.signedIn) openSignInModal();
      history.replaceState(null, '', window.location.pathname);
    }
  }

  function initAuth() {
    injectStyles();
    loadGoogleGIS();
    renderAuthSlot();
    syncWithServer();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAuth);
  } else {
    initAuth();
  }

  // Export to window
  window.ManoAuth = {
    getUser,
    isAdmin,
    openSignInModal,
    closeSignInModal,
    signOut,
    toggleUserDropdown,
    renderAuthSlot,
    renderGoogleButton,
    refreshServerSession,
    getServerSession: () => serverSession,
    // true when the server says this account may open the private app ('doclens', 'slides', 'story')
    canOpen: (key) => isAdmin() || serverApps().includes(key)
  };

})();
