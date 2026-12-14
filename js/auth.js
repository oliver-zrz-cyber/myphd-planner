/**
 * Dropbox OAuth（PKCE + refresh token），纯浏览器端，无需 client secret。
 *
 * 流程：
 *   begin()  → 跳转 Dropbox 授权页
 *   回到页面 → complete() 用 code + verifier 换 refresh token
 *   getToken() → 过期前自动用 refresh token 换 4 小时 access token
 */
import { AuthError } from './store.js?v=20261214';

const AUTHORIZE_URL = 'https://www.dropbox.com/oauth2/authorize';
const TOKEN_URL = 'https://api.dropboxapi.com/oauth2/token';

const APP_KEY = 'myphd.dropbox.appkey';
const REFRESH_KEY = 'myphd.dropbox.refresh';
const ACCESS_KEY = 'myphd.dropbox.access';
const EXPIRES_KEY = 'myphd.dropbox.expires';
const VERIFIER_KEY = 'myphd.oauth.verifier';
const STATE_KEY = 'myphd.oauth.state';

export function currentRedirectUri() {
  return location.origin + location.pathname;
}

export function getAppKey(storage = globalThis.localStorage) {
  try {
    return storage?.getItem(APP_KEY) || '';
  } catch {
    return '';
  }
}

export function setAppKey(value, storage = globalThis.localStorage) {
  storage?.setItem(APP_KEY, value);
}

function base64url(bytes) {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomString(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return base64url(bytes).slice(0, length);
}

async function s256(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

function cleanCallbackUrl() {
  const url = new URL(location.href);
  url.searchParams.delete('code');
  url.searchParams.delete('state');
  url.searchParams.delete('error');
  url.searchParams.delete('error_description');
  history.replaceState({}, '', url.pathname + (url.search || '') + url.hash);
}

export class DropboxAuth {
  constructor({
    clientId = getAppKey(),
    storage = globalThis.localStorage,
    session = globalThis.sessionStorage,
    fetchImpl = globalThis.fetch,
    redirectUri = currentRedirectUri(),
  } = {}) {
    this.clientId = clientId;
    this.storage = storage;
    this.session = session;
    // 同上：不能把 window.fetch 存成实例方法直接调用。
    this.fetch = fetchImpl.bind(globalThis);
    this.redirectUri = redirectUri;
    this._refreshing = null;
  }

  hasSession() {
    return Boolean(this.storage?.getItem(REFRESH_KEY));
  }

  async begin() {
    if (!this.clientId) throw new Error('请先填写 App key');
    if (!crypto?.subtle) throw new Error('当前环境不支持安全授权，请改用 HTTPS 访问或粘贴令牌');
    const verifier = randomString(64);
    const challenge = await s256(verifier);
    const state = randomString(16);
    this.session?.setItem(VERIFIER_KEY, verifier);
    this.session?.setItem(STATE_KEY, state);

    const params = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'code',
      token_access_type: 'offline',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      redirect_uri: this.redirectUri,
      state,
    });
    location.assign(AUTHORIZE_URL + '?' + params.toString());
  }

  /** 处理回调地址里的 ?code=；成功返回 true。 */
  async complete() {
    const params = new URLSearchParams(location.search);
    if (params.get('error')) {
      const message = params.get('error_description') || params.get('error');
      cleanCallbackUrl();
      throw new Error('授权未完成：' + message);
    }
    const code = params.get('code');
    if (!code) return false;

    const expected = this.session?.getItem(STATE_KEY);
    const verifier = this.session?.getItem(VERIFIER_KEY);
    if (!verifier || !expected || params.get('state') !== expected) {
      cleanCallbackUrl();
      throw new Error('授权校验失败，请重新点击“连接 Dropbox”');
    }

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      code_verifier: verifier,
    });
    const response = await this.fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const data = await response.json().catch(() => ({}));
    this.session?.removeItem(VERIFIER_KEY);
    this.session?.removeItem(STATE_KEY);
    if (!response.ok || !data.access_token) {
      cleanCallbackUrl();
      throw new Error(data.error_description || data.error || '换取令牌失败');
    }
    this.storage?.setItem(REFRESH_KEY, data.refresh_token || '');
    this.storeAccess(data.access_token, data.expires_in);
    cleanCallbackUrl();
    return true;
  }

  storeAccess(token, expiresIn) {
    const seconds = Number(expiresIn) || 14400;
    this.storage?.setItem(ACCESS_KEY, token);
    this.storage?.setItem(EXPIRES_KEY, String(Date.now() + seconds * 1000));
  }

  async getToken() {
    if (!this.hasSession()) throw new AuthError('尚未连接 Dropbox');
    const access = this.storage?.getItem(ACCESS_KEY);
    const expires = Number(this.storage?.getItem(EXPIRES_KEY) || 0);
    if (access && Date.now() < expires - 60000) return access;
    return this.refresh();
  }

  refresh() {
    if (this._refreshing) return this._refreshing;
    this._refreshing = (async () => {
      const refreshToken = this.storage?.getItem(REFRESH_KEY);
      if (!refreshToken) throw new AuthError('尚未连接 Dropbox');
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: this.clientId,
      });
      const response = await this.fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.access_token) {
        if (data.error === 'invalid_grant' || response.status === 400) {
          this.forget();
          throw new AuthError('Dropbox 授权已失效，请重新连接');
        }
        throw new Error(data.error_description || data.error || '刷新令牌失败');
      }
      this.storeAccess(data.access_token, data.expires_in);
      return data.access_token;
    })().finally(() => {
      this._refreshing = null;
    });
    return this._refreshing;
  }

  forget() {
    for (const key of [REFRESH_KEY, ACCESS_KEY, EXPIRES_KEY]) this.storage?.removeItem(key);
  }
}
